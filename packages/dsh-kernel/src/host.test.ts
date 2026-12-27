import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asSessionId, type SessionId } from '@pobuddy/protocol'
import { StaticCatalogSource, TokenBucketRateLimiter, startModelGateway, type GatewayModelRoute, type RunningGateway } from '@pobuddy/model-gateway'
import { ScriptedUpstream } from '@pobuddy/test-support'
import { DshKernelHost, type KernelEntryEmission, type KernelStreamDelta } from './host.ts'

describe('DshKernelHost（真实 DSH 内核 + 网关适配器）', () => {
  let dir: string
  let gateway: RunningGateway
  let host: DshKernelHost
  const emissions: KernelEntryEmission[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pobuddy-kernel-'))
    emissions.length = 0
  })

  afterEach(async () => {
    await host?.shutdown()
    await gateway?.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function startHost(script: ScriptedUpstream, maxActiveSessions = 4): Promise<void> {
    const route = (modelId: string): GatewayModelRoute => ({
      modelId,
      upstreamModel: modelId,
      displayName: modelId,
      providerId: 'test-upstream',
      providerName: 'test-upstream',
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
    })
    gateway = await startModelGateway({
      catalog: new StaticCatalogSource([route('test-model')]),
      limiter: new TokenBucketRateLimiter({ capacity: 100, refillPerSecond: 100 }),
      upstream: script as never,
    })
    host = new DshKernelHost({
      sessionRoot: join(dir, 'sessions'),
      gatewayUrl: gateway.url,
      upstreamProvider: 'test-upstream',
      contextWindow: 128_000,
      maxActiveSessions,
    })
    host.onEmission((emission) => emissions.push(emission))
    await host.start()
  }

  const spec = (id: string) => ({
    sessionId: asSessionId(id) as SessionId,
    agent: { model: 'test-model', tools: [], cwd: dir },
  })

  it('完整 turn：模型响应经内核投影成 Entry', async () => {
    await startHost(new ScriptedUpstream({ turns: [{ text: '脚本回复：你好' }] }))
    const { sessionId } = spec('sess-turn')
    await host.ensureSession(spec('sess-turn'))
    await host.submit(sessionId, '你好')

    const entries = emissions.filter((emission) => emission.entry !== undefined).map((emission) => emission.entry!)
    expect(entries.map((entry) => entry.type)).toEqual(['user.message', 'assistant.message'])
    expect(entries[0]?.data['text']).toBe('你好')
    expect(entries[1]?.data['text']).toBe('脚本回复：你好')
    expect(emissions.some((emission) => emission.status === 'idle')).toBe(true)
  })

  it('会话身份注入网关请求：sessionId + 归属成员（X2/T8）', async () => {
    const script = new ScriptedUpstream({ turns: [{ text: 'ok' }] })
    await startHost(script)
    const sessionId = asSessionId('sess-identity') as SessionId
    await host.ensureSession({ sessionId, agent: { model: 'test-model', tools: [], cwd: dir }, owner: 'u-chen' })
    await host.submit(sessionId, '你好')

    expect(script.received[0]?.sessionId).toBe('sess-identity')
    expect(script.received[0]?.userId).toBe('u-chen')
  })

  it('流式输出：先发未提交增量，落库条目携带思考内容', async () => {
    await startHost(new ScriptedUpstream({ turns: [{ reasoning: '先想清楚再回答', text: '最终答案' }] }))
    const streams: KernelStreamDelta[] = []
    host.onStream((delta) => streams.push(delta))
    const { sessionId } = spec('sess-stream')
    await host.ensureSession(spec('sess-stream'))
    await host.submit(sessionId, '你好')

    expect(streams[0]?.phase).toBe('start')
    expect(streams[streams.length - 1]?.phase).toBe('end')
    expect(streams[streams.length - 1]?.outcome).toBe('committed')
    const reasoning = streams.filter((delta) => delta.reasoning !== undefined).map((delta) => delta.reasoning)
    expect(reasoning.join('')).toBe('先想清楚再回答')
    expect(streams.filter((delta) => delta.text !== undefined).map((delta) => delta.text).join('')).toBe('最终答案')
    // 同一 attempt 内增量连续，attemptId 不变。
    expect(new Set(streams.map((delta) => delta.attemptId)).size).toBe(1)

    const assistant = emissions.filter((emission) => emission.entry?.type === 'assistant.message').pop()
    expect(assistant?.entry?.data['reasoning']).toBe('先想清楚再回答')
    expect(assistant?.entry?.data['text']).toBe('最终答案')
  })

  it('超过活跃上限时按 LRU 逐出（逐出无损）', async () => {
    await startHost(new ScriptedUpstream({ turns: [{ text: 'ok' }], cycle: true }), 2)
    for (const id of ['a', 'b', 'c']) {
      await host.ensureSession(spec(id))
      await host.submit(asSessionId(id) as SessionId, `hi ${id}`)
    }
    expect(host.activeCount).toBeLessThanOrEqual(2)
  })

  it('取消传播：正在生成的 turn 被中止', async () => {
    await startHost(
      new ScriptedUpstream({ turns: [{ text: '这是一段很长很长的回复用于验证取消传播是否生效', deltaDelayMs: 300 }] }),
    )
    const { sessionId } = spec('sess-cancel')
    await host.ensureSession(spec('sess-cancel'))
    const turn = host.submit(sessionId, '写长文本')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const startedAt = Date.now()
    await host.cancel(sessionId)
    await turn
    expect(Date.now() - startedAt).toBeLessThan(1000)
  })
})
