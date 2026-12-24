import { describe, expect, it } from 'vitest'
import { postJson, startTestPlatform } from './helpers.ts'

/** 任务 1.4：取消端到端传播 < 1s（客户端取消 → kernel → 模型请求 abort）。 */
describe('1.4 取消传播', () => {
  it('取消后在 1s 内停止生成', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '这是一段很长的输出用来验证取消是否立即生效以及流是否被中止', deltaDelayMs: 250 }],
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = created.json.sessionId as string

      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '写长文' })
      await new Promise((resolve) => setTimeout(resolve, 300))

      const startedAt = Date.now()
      const cancelled = await postJson(test.platform.url, `/sessions/${sessionId}/cancel`, {})
      expect(cancelled.status).toBe(202)
      expect(Date.now() - startedAt).toBeLessThan(1_000)

      // 取消后不再产生新的 assistant 条目（已流出的部分可能已落库）。
      await new Promise((resolve) => setTimeout(resolve, 600))
      const before = await (await fetch(`${test.platform.url}/sessions/${sessionId}/entries?since=0&limit=100`)).json() as {
        entries: unknown[]
      }
      await new Promise((resolve) => setTimeout(resolve, 600))
      const after = await (await fetch(`${test.platform.url}/sessions/${sessionId}/entries?since=0&limit=100`)).json() as {
        entries: unknown[]
      }
      expect(after.entries.length).toBe(before.entries.length)
    } finally {
      await test.close()
    }
  })
})
