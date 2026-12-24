import { describe, expect, it } from 'vitest'
import { GatewayLlmAdapter } from '@pobuddy/dsh-kernel'
import { MemoryCredentialStore } from '@pobuddy/model-gateway'
import { postJson, startTestPlatform } from './helpers.ts'

/**
 * 设计 §7 门槛：provider key 不出现在 kernel / worker 配置中。
 * 断言：内核适配器没有任何凭证字段；上游可见的只是网关解析后的内部密钥，
 * 控制面与内核的基础模型请求里不含 provider key 原文。
 */
describe('凭证隔离', () => {
  it('内核适配器不持有 provider 凭证', () => {
    const adapter = new GatewayLlmAdapter({ baseUrl: 'http://127.0.0.1:1', route: 'pobuddy-gateway' })
    const serialized = JSON.stringify(adapter as unknown as Record<string, unknown>)
    expect(serialized).not.toContain('apiKey')
    expect(serialized).not.toContain('sk-')
    expect(Object.keys(adapter as unknown as Record<string, unknown>)).not.toContain('apiKey')
  })

  it('凭证存储只在网关侧，且不进入模型请求体', async () => {
    const credentials = new MemoryCredentialStore({ 'test-upstream': 'sk-super-secret' })
    expect(await credentials.resolve('test-upstream')).toBe('sk-super-secret')
    // 未配置的 provider 解析为 undefined —— 由网关回 401，而不是回落到其他密钥。
    expect(await credentials.resolve('unknown-provider')).toBeUndefined()

    const test = await startTestPlatform({ turns: [{ text: '回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      await postJson(test.platform.url, `/sessions/${created.json.sessionId}/submit`, { text: '你好' })
      await waitUntil(() => test.script.received.length > 0)
      const payload = JSON.stringify(test.script.received)
      expect(payload).not.toContain('sk-test')
      expect(payload).not.toContain('apiKey')
      expect(payload).not.toContain('authorization')
    } finally {
      await test.close()
    }
  })
})

async function waitUntil(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('waitUntil timeout')
}
