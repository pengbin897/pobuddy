import { createServer, type Server } from 'node:http'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@pobuddy/control-plane'
import {
  HttpCatalogSource,
  TokenBucketRateLimiter,
  startModelGateway,
  type GatewayChunk,
  type RunningGateway,
  type UpstreamRequest,
} from '@pobuddy/model-gateway'
import { startTestPlatform, type TestPlatform } from './helpers.ts'

const OWNER = 'dev-owner-token'

interface AdminResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function adminFetch(
  platform: Platform,
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<AdminResponse> {
  const headers: Record<string, string> = {}
  headers['authorization'] = `Bearer ${init.token ?? OWNER}`
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

async function startFakeUpstream(expectedKey: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    if (req.url === '/models') {
      if (req.headers.authorization !== `Bearer ${expectedKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid key' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, server }
}

function firstFrame(text: string): GatewayChunk | undefined {
  const line = text.split('\n').find((item) => item.trim().length > 0)
  return line === undefined ? undefined : (JSON.parse(line) as GatewayChunk)
}

describe('Provider 与模型目录（管理端 §6）', () => {
  it('Provider 未配置密钥时未就绪；补录密钥后测试连接可区分无效/有效', async () => {
    const test: TestPlatform = await startTestPlatform({ turns: [{ text: 'ok' }] })
    const fake = await startFakeUpstream('sk-correct-1234')
    try {
      const created = await adminFetch(test.platform, '/admin/api/providers', {
        method: 'POST',
        body: { name: '本地推理', baseUrl: fake.url, timeoutMs: 30_000, maxRetries: 0 },
      })
      expect(created.status).toBe(201)
      expect(created.json.ready).toBe(false)
      expect(created.json.readyNote).toBe('未配置密钥')
      const providerId = created.json.id as string

      const checked = await adminFetch(test.platform, `/admin/api/providers/${providerId}/check`, { method: 'POST' })
      expect(checked.status).toBe(200)
      expect(checked.json.result.category).toBe('no-key')

      await adminFetch(test.platform, `/admin/api/providers/${providerId}/secret`, {
        method: 'PUT',
        body: { apiKey: 'sk-wrong-9999' },
      })
      const invalid = await adminFetch(test.platform, `/admin/api/providers/${providerId}/check`, { method: 'POST' })
      expect(invalid.json.result.category).toBe('unauthorized')

      await adminFetch(test.platform, `/admin/api/providers/${providerId}/secret`, {
        method: 'PUT',
        body: { apiKey: 'sk-correct-1234' },
      })
      const valid = await adminFetch(test.platform, `/admin/api/providers/${providerId}/check`, { method: 'POST' })
      expect(valid.json.result.ok).toBe(true)
      expect(valid.json.provider.apiKeyHint).toBe('••••1234')

      // 合并地址：只允许 https 或回环 http。
      const rejected = await adminFetch(test.platform, '/admin/api/providers', {
        method: 'POST',
        body: { name: '明文地址', baseUrl: 'http://llm.example.com/v1' },
      })
      expect(rejected.status).toBe(400)
    } finally {
      await test.close()
      await new Promise<void>((resolve) => fake.server.close(() => resolve()))
    }
  })

  it('模型默认未授权：预览、端侧目录与会话门禁一致', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    try {
      const model = await adminFetch(test.platform, '/admin/api/models', {
        method: 'POST',
        body: {
          id: 'private-model',
          providerId: 'prov-deepseek',
          displayName: 'Private',
          contextWindow: 8_192,
          maxOutputTokens: 2_048,
        },
      })
      expect(model.status).toBe(201)
      expect(model.json.visibility.allMembers).toBe(false)

      const preview = await adminFetch(test.platform, '/admin/api/models/preview', {
        method: 'POST',
        body: { memberId: 'u-chen' },
      })
      expect(preview.json.hidden.map((item: { id: string }) => item.id)).toContain('private-model')

      const denied = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'private-model', cwd: '/tmp', owner: 'u-chen' }),
      })
      expect(denied.status).toBe(403)
      const deniedBody = (await denied.json()) as { error: { code: string } }
      expect(deniedBody.error.code).toBe('MODEL_NOT_VISIBLE')

      await adminFetch(test.platform, '/admin/api/models/private-model/visibility', {
        method: 'PUT',
        body: { allMembers: false, memberIds: ['u-chen'] },
      })
      const catalogForChen = await fetch(`${test.platform.url}/models`, { headers: { 'x-pobuddy-user': 'u-chen' } })
      const chenModels = (await catalogForChen.json()) as { models: { id: string }[] }
      expect(chenModels.models.map((item) => item.id)).toContain('private-model')
      const catalogForHe = await fetch(`${test.platform.url}/models`, { headers: { 'x-pobuddy-user': 'u-he' } })
      const heModels = (await catalogForHe.json()) as { models: { id: string }[] }
      expect(heModels.models.map((item) => item.id)).not.toContain('private-model')

      const created = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'private-model', cwd: '/tmp', owner: 'u-chen' }),
      })
      expect(created.status).toBe(201)
      const sessionId = ((await created.json()) as { sessionId: string }).sessionId

      await adminFetch(test.platform, '/admin/api/models/private-model/visibility', {
        method: 'PUT',
        body: { allMembers: false, memberIds: [] },
      })
      const revoked = await fetch(`${test.platform.url}/sessions/${sessionId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '还能继续吗' }),
      })
      expect(revoked.status).toBe(403)
      const revokedBody = (await revoked.json()) as { error: { code: string } }
      expect(revokedBody.error.code).toBe('MODEL_NOT_VISIBLE')
    } finally {
      await test.close()
    }
  })

  it('停用模型/Provider 后已有会话下一次提交被拒，恢复后可用', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    try {
      const created = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', cwd: '/tmp' }),
      })
      const sessionId = ((await created.json()) as { sessionId: string }).sessionId

      await adminFetch(test.platform, '/admin/api/models/deepseek-chat/status', {
        method: 'PUT',
        body: { status: 'disabled' },
      })
      const denied = await fetch(`${test.platform.url}/sessions/${sessionId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      })
      expect(denied.status).toBe(409)

      await adminFetch(test.platform, '/admin/api/models/deepseek-chat/status', {
        method: 'PUT',
        body: { status: 'enabled' },
      })
      const accepted = await fetch(`${test.platform.url}/sessions/${sessionId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      })
      expect(accepted.status).toBe(202)

      const disabledProvider = await adminFetch(test.platform, '/admin/api/providers/prov-deepseek/disable', { method: 'POST' })
      expect(disabledProvider.status).toBe(200)
      expect(disabledProvider.json.affectedSessions).toContain(sessionId)

      const blocked = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', cwd: '/tmp' }),
      })
      expect(blocked.status).toBe(409)

      await adminFetch(test.platform, '/admin/api/providers/prov-deepseek/enable', { method: 'POST' })
      const restored = await fetch(`${test.platform.url}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', cwd: '/tmp' }),
      })
      expect(restored.status).toBe(201)
    } finally {
      await test.close()
    }
  })

  it('密钥明文不出现在管理读接口与审计里', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    try {
      await adminFetch(test.platform, '/admin/api/providers/prov-deepseek/secret', {
        method: 'PUT',
        body: { apiKey: 'sk-rotate-7777' },
      })
      const gateway = await adminFetch(test.platform, '/admin/api/gateway')
      expect(gateway.text).not.toContain('sk-rotate-7777')
      expect(gateway.text).toContain('••••7777')

      const audit = await adminFetch(test.platform, '/admin/api/audit?action=provider.secret')
      expect(audit.text).not.toContain('sk-rotate-7777')
      expect(audit.json.total).toBeGreaterThanOrEqual(2)
    } finally {
      await test.close()
    }
  })
})

describe('模型网关按目录路由（管理端 §6.5 / §6.11）', () => {
  it('目录来自控制面；未知模型、上下文超限、停用都按约定拒绝', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }] })
    const calls: { model: string; upstreamModel: string; apiKey: string; baseUrl: string; maxTokens: number | undefined }[] = []
    const upstream = {
      id: 'capture',
      async *stream(request: UpstreamRequest): AsyncIterable<GatewayChunk> {
        calls.push({
          model: request.request.model,
          upstreamModel: request.route?.upstreamModel ?? '',
          apiKey: request.apiKey,
          baseUrl: request.route?.baseUrl ?? '',
          maxTokens: request.maxTokens,
        })
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'usage', inputTokens: 3, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    let gateway: RunningGateway | undefined
    try {
      gateway = await startModelGateway({
        catalog: new HttpCatalogSource({ baseUrl: test.platform.url, refreshSeconds: 0, maxStaleSeconds: 60 }),
        limiter: new TokenBucketRateLimiter({ capacity: 100, refillPerSecond: 100 }),
        upstream: upstream as never,
      })

      const post = async (body: unknown): Promise<Response> =>
        fetch(`${gateway?.url}/v1/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      const ok = await post({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: '你好' }],
        maxTokens: 999_999,
      })
      expect(ok.status).toBe(200)
      await ok.text()
      expect(calls).toHaveLength(1)
      expect(calls[0]?.apiKey).toBe('sk-e2e-catalog')
      expect(calls[0]?.baseUrl).toBe('https://api.deepseek.com/v1')
      // 目录模型 ID 与上游模型 ID 一致时按目录值转发。
      expect(calls[0]?.upstreamModel).toBe('deepseek-chat')
      // 输出上限被模型目录截断，不原样透传。
      expect(calls[0]?.maxTokens).toBe(8_192)

      // 新增模型 ID 字段：目录模型 ID 只做别名，上游只认登记的模型 ID。
      const aliased = await adminFetch(test.platform, '/admin/api/models', {
        method: 'POST',
        body: {
          id: 'team-chat',
          modelId: 'deepseek-chat-0715',
          providerId: 'prov-deepseek',
          displayName: 'Team Chat',
          contextWindow: 8_192,
          maxOutputTokens: 1_024,
        },
      })
      expect(aliased.status).toBe(201)
      expect(aliased.json.modelId).toBe('deepseek-chat-0715')
      const aliasedCall = await post({ model: 'team-chat', messages: [{ role: 'user', content: 'hi' }] })
      expect(aliasedCall.status).toBe(200)
      await aliasedCall.text()
      expect(calls[1]?.model).toBe('team-chat')
      expect(calls[1]?.upstreamModel).toBe('deepseek-chat-0715')

      const renamed = await adminFetch(test.platform, '/admin/api/models/team-chat', {
        method: 'PATCH',
        body: { modelId: 'deepseek-chat-0801' },
      })
      expect(renamed.status).toBe(200)
      expect(renamed.json.modelId).toBe('deepseek-chat-0801')

      const invalidModelId = await adminFetch(test.platform, '/admin/api/models', {
        method: 'POST',
        body: {
          id: 'bad-model-id',
          modelId: 'bad model',
          providerId: 'prov-deepseek',
          displayName: 'Bad',
          contextWindow: 8_192,
          maxOutputTokens: 1_024,
        },
      })
      expect(invalidModelId.status).toBe(400)

      const unknown = await post({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] })
      expect(unknown.status).toBe(404)
      expect(firstFrame(await unknown.text())?.type).toBe('error')

      const tiny = await adminFetch(test.platform, '/admin/api/models', {
        method: 'POST',
        body: {
          id: 'tiny-model',
          providerId: 'prov-deepseek',
          displayName: 'Tiny',
          contextWindow: 1_024,
          maxOutputTokens: 256,
        },
      })
      expect(tiny.status).toBe(201)

      const overflow = await post({
        model: 'tiny-model',
        messages: [{ role: 'user', content: 'x'.repeat(8_000) }],
      })
      expect(overflow.status).toBe(422)
      const overflowFrame = firstFrame(await overflow.text())
      expect(overflowFrame?.type).toBe('error')
      expect(overflowFrame !== undefined && overflowFrame.type === 'error' ? overflowFrame.code : '').toBe(
        'MODEL_CONTEXT_EXCEEDED',
      )

      await adminFetch(test.platform, '/admin/api/models/tiny-model/status', {
        method: 'PUT',
        body: { status: 'disabled' },
      })
      const disabled = await post({ model: 'tiny-model', messages: [{ role: 'user', content: 'hi' }] })
      expect(disabled.status).toBe(409)

      // 目录不可达且超过 maxStale：fail-closed 返回 503。
      const offline = await startModelGateway({
        catalog: new HttpCatalogSource({ baseUrl: 'http://127.0.0.1:1', refreshSeconds: 0, maxStaleSeconds: 0 }),
        limiter: new TokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 }),
        upstream: upstream as never,
      })
      try {
        const response = await fetch(`${offline.url}/v1/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
        })
        expect(response.status).toBe(503)
        const frame = firstFrame(await response.text())
        expect(frame !== undefined && frame.type === 'error' ? frame.code : '').toBe('GATEWAY_CONFIG_STALE')
      } finally {
        await offline.close()
      }
    } finally {
      await gateway?.close()
      await test.close()
    }
  })
})
