import { describe, expect, it } from 'vitest'
import type { Platform } from '@pobuddy/control-plane'
import {
  HttpCatalogSource,
  StaticCatalogSource,
  TokenBucketRateLimiter,
  startModelGateway,
  type GatewayChunk,
  type GatewayModelRoute,
  type RunningGateway,
  type UpstreamRequest,
} from '@pobuddy/model-gateway'
import { startTestPlatform, waitForEntries } from './helpers.ts'

const OWNER = 'dev-owner-token'

async function adminFetch(
  platform: Platform,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { authorization: `Bearer ${OWNER}` }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

function firstFrame(text: string): GatewayChunk | undefined {
  const line = text.split('\n').find((item) => item.trim().length > 0)
  return line === undefined ? undefined : (JSON.parse(line) as GatewayChunk)
}

interface CapturedCall {
  model: string
  userId?: string
  sessionId?: string
}

/** 固定 usage 的上游：用于验证「预检 → 结算」而不是只看输入估算。 */
function usageUpstream(calls: CapturedCall[]) {
  return {
    id: 'usage-capture',
    async *stream(request: UpstreamRequest): AsyncIterable<GatewayChunk> {
      calls.push({
        model: request.request.model,
        ...(request.request.userId === undefined ? {} : { userId: String(request.request.userId) }),
        ...(request.request.sessionId === undefined ? {} : { sessionId: String(request.request.sessionId) }),
      })
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'usage', inputTokens: 90, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function modelRoute(): GatewayModelRoute {
  return {
    modelId: 'prov-deepseek/deepseek-flash',
    upstreamModel: 'deepseek-flash',
    displayName: 'DeepSeek Flash',
    providerId: 'prov-deepseek',
    providerName: 'DeepSeek',
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'sk-test',
    timeoutMs: 30_000,
    maxRetries: 0,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    defaultMaxTokens: 4_096,
    supportsTools: true,
    status: 'enabled',
    providerStatus: 'enabled',
  }
}

describe('四维配额在网关出口强制（X2 / T8）', () => {
  it('控制面提交时把会话身份带给网关（内核 → 网关）', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    try {
      const created = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'test-model', cwd: '/tmp', owner: 'u-chen' }),
      })
      expect(created.status).toBe(201)
      const sessionId = ((await created.json()) as { sessionId: string }).sessionId

      const accepted = await fetch(`${test.platform.url}/sessions/${sessionId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '你好' }),
      })
      expect(accepted.status).toBe(202)
      await waitForEntries(test.platform.url, sessionId, 2)

      expect(test.script.received[0]?.sessionId).toBe(sessionId)
      expect(test.script.received[0]?.userId).toBe('u-chen')
    } finally {
      await test.close()
    }
  })

  it('成员配额超限返回 429 + retry-after；实际用量按上游 usage 结算', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    const calls: CapturedCall[] = []
    let gateway: RunningGateway | undefined
    try {
      // 预检按估算（'hi' ≈ 19 tokens）占用，结算按上游 usage（91 tokens）修正：
      // 第 1 次允许（结算后 91），第 2 次 91+19>100 拒绝。
      const quota = await adminFetch(test.platform, '/admin/api/quotas', {
        method: 'POST',
        body: {
          scope: 'member',
          subject: 'u-chen',
          tokensPerMinute: 100,
          tokensPerDay: 100_000,
          concurrency: 8,
          requestsPerSecond: 10,
          onExceed: 'reject-429',
        },
      })
      expect(quota.status).toBe(200)

      gateway = await startModelGateway({
        catalog: new HttpCatalogSource({ baseUrl: test.platform.url, refreshSeconds: 0, maxStaleSeconds: 60 }),
        limiter: new TokenBucketRateLimiter({ capacity: 1_000, refillPerSecond: 1_000 }),
        upstream: usageUpstream(calls) as never,
      })

      const post = async (): Promise<Response> =>
        fetch(`${gateway?.url}/v1/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'prov-deepseek/deepseek-flash',
            messages: [{ role: 'user', content: 'hi' }],
            userId: 'u-chen',
            sessionId: 'sess-quota-member',
            maxTokens: 16,
          }),
        })

      const first = await post()
      expect(first.status).toBe(200)
      await first.text()
      expect(calls).toHaveLength(1)
      expect(calls[0]?.userId).toBe('u-chen')
      expect(calls[0]?.sessionId).toBe('sess-quota-member')

      const second = await post()
      expect(second.status).toBe(429)
      const retryAfter = Number(second.headers.get('retry-after'))
      expect(Number.isFinite(retryAfter)).toBe(true)
      expect(retryAfter).toBeGreaterThan(0)
      const frame = firstFrame(await second.text())
      expect(frame?.type).toBe('error')
      expect(frame !== undefined && frame.type === 'error' ? frame.code : '').toBe('QUOTA_EXCEEDED')
      expect(frame !== undefined && frame.type === 'error' ? frame.retryable : false).toBe(true)
      const message = frame !== undefined && frame.type === 'error' ? frame.message : ''
      expect(message).toContain('成员配额已用尽')
      expect(message).toContain('每分钟 token 配额不足（上限 100 tokens/分）')
      expect(message).toContain('可重试')
      // 被拒绝的请求不调用上游。
      expect(calls).toHaveLength(1)
    } finally {
      await gateway?.close()
      await test.close()
    }
  })

  it('删除配额后网关按次优先策略放行', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    const calls: CapturedCall[] = []
    let gateway: RunningGateway | undefined
    try {
      const quota = await adminFetch(test.platform, '/admin/api/quotas', {
        method: 'POST',
        body: {
          scope: 'member',
          subject: 'u-chen',
          tokensPerMinute: 100,
          tokensPerDay: 100_000,
          concurrency: 8,
          requestsPerSecond: 10,
          onExceed: 'reject-429',
        },
      })
      expect(quota.status).toBe(200)
      expect(quota.json.id).toBe('q-member-chen')

      gateway = await startModelGateway({
        catalog: new HttpCatalogSource({ baseUrl: test.platform.url, refreshSeconds: 0, maxStaleSeconds: 60 }),
        limiter: new TokenBucketRateLimiter({ capacity: 1_000, refillPerSecond: 1_000 }),
        upstream: usageUpstream(calls) as never,
      })
      const post = async (): Promise<Response> =>
        fetch(`${gateway?.url}/v1/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'prov-deepseek/deepseek-flash',
            messages: [{ role: 'user', content: 'hi' }],
            userId: 'u-chen',
            sessionId: 'sess-quota-delete',
            maxTokens: 16,
          }),
        })

      const first = await post()
      expect(first.status).toBe(200)
      await first.text()
      const second = await post()
      expect(second.status).toBe(429)
      await second.text()

      const removed = await adminFetch(test.platform, `/admin/api/quotas/${quota.json.id}`, { method: 'DELETE' })
      expect(removed.status).toBe(200)

      // 成员配额删除后回落 org 默认配额，下一请求放行。
      const third = await post()
      expect(third.status).toBe(200)
      await third.text()
      expect(calls).toHaveLength(2)
    } finally {
      await gateway?.close()
      await test.close()
    }
  })

  it('会话配额优先于成员配额：会话维度更严时按会话拒绝', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    const calls: CapturedCall[] = []
    let gateway: RunningGateway | undefined
    try {
      // 成员额度足够（1000），但会话额度只有 10：若优先级错误，请求会被放行。
      const memberQuota = await adminFetch(test.platform, '/admin/api/quotas', {
        method: 'POST',
        body: {
          scope: 'member',
          subject: 'u-chen',
          tokensPerMinute: 1_000,
          tokensPerDay: 100_000,
          concurrency: 8,
          requestsPerSecond: 10,
          onExceed: 'reject-429',
        },
      })
      expect(memberQuota.status).toBe(200)
      const sessionQuota = await adminFetch(test.platform, '/admin/api/quotas', {
        method: 'POST',
        body: {
          scope: 'session',
          subject: 'sess-quota-priority',
          tokensPerMinute: 10,
          tokensPerDay: 1_000,
          concurrency: 4,
          requestsPerSecond: 5,
          onExceed: 'reject-429',
        },
      })
      expect(sessionQuota.status).toBe(200)

      gateway = await startModelGateway({
        catalog: new HttpCatalogSource({ baseUrl: test.platform.url, refreshSeconds: 0, maxStaleSeconds: 60 }),
        limiter: new TokenBucketRateLimiter({ capacity: 1_000, refillPerSecond: 1_000 }),
        upstream: usageUpstream(calls) as never,
      })

      const rejected = await fetch(`${gateway.url}/v1/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'prov-deepseek/deepseek-flash',
          messages: [{ role: 'user', content: 'hi' }],
          userId: 'u-chen',
          sessionId: 'sess-quota-priority',
          maxTokens: 16,
        }),
      })
      expect(rejected.status).toBe(429)
      expect(Number(rejected.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(calls).toHaveLength(0)

      // 同一成员换到没有会话配额的会话：成员额度足够，应放行。
      const allowed = await fetch(`${gateway.url}/v1/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'prov-deepseek/deepseek-flash',
          messages: [{ role: 'user', content: 'hi' }],
          userId: 'u-chen',
          sessionId: 'sess-quota-other',
          maxTokens: 16,
        }),
      })
      expect(allowed.status).toBe(200)
      await allowed.text()
      expect(calls).toHaveLength(1)
    } finally {
      await gateway?.close()
      await test.close()
    }
  })

  it('并发维度 onExceed=queue 时第二个请求等待槽位而不是 429', async () => {
    const calls: string[] = []
    const gateway = await startModelGateway({
      catalog: new StaticCatalogSource([modelRoute()], {
        quotas: [
          {
            id: 'q-member-queue',
            scope: 'member',
            subject: 'u-chen',
            tokensPerMinute: 100_000,
            tokensPerDay: 1_000_000,
            concurrency: 1,
            requestsPerSecond: 10,
            onExceed: 'queue',
            updatedAt: new Date(0).toISOString(),
          },
        ],
      }),
      limiter: new TokenBucketRateLimiter({ capacity: 1_000, refillPerSecond: 1_000 }),
      upstream: {
        id: 'slow-usage',
        async *stream(request: UpstreamRequest): AsyncIterable<GatewayChunk> {
          calls.push(String(request.request.sessionId))
          await sleep(300)
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'usage', inputTokens: 10, outputTokens: 5 }
          yield { type: 'finish', reason: 'stop' }
        },
      } as never,
      quotaQueueTimeoutMs: 2_000,
    })
    try {
      const post = (): Promise<Response> =>
        fetch(`${gateway.url}/v1/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'prov-deepseek/deepseek-flash',
            messages: [{ role: 'user', content: 'hi' }],
            userId: 'u-chen',
            sessionId: 'sess-queue',
            maxTokens: 16,
          }),
        })

      const first = post()
      // 等第一个请求真正占用槽位后再发第二个，确保命中并发上限。
      const deadline = Date.now() + 2_000
      while (calls.length === 0 && Date.now() < deadline) await sleep(10)
      expect(calls).toHaveLength(1)
      const second = post()

      const [firstResponse, secondResponse] = await Promise.all([first, second])
      expect(firstResponse.status).toBe(200)
      expect(secondResponse.status).toBe(200)
      await Promise.all([firstResponse.text(), secondResponse.text()])
      expect(calls).toHaveLength(2)
    } finally {
      await gateway.close()
    }
  })
})
