import { describe, expect, it } from 'vitest'
import { asSessionId } from '@pobuddy/protocol'
import { AttachClient, getJson, postJson, startTestPlatform, waitForEntries } from './helpers.ts'

/**
 * 任务 0.1：DSH kernel 服务端托管，跑通"输入 → 模型 → 回答"全链路，
 * 会话状态全部落库。断言点：attach 事件流、HTTP 视图、存储三者一致。
 */
describe('0.1 完整 turn 全链路', () => {
  it('提交输入后经模型网关取得回答，并全部落库', async () => {
    const test = await startTestPlatform({ turns: [{ text: '来自脚本模型的回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: [],
      })
      expect(created.status).toBe(201)
      const sessionId = asSessionId(created.json.sessionId)

      const client = await AttachClient.connect(test.platform, { type: 'hello', sessionId, role: 'editor' })
      await client.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))

      client.send({ type: 'submit', submissionId: 'sub-1' as never, input: { text: '你好' } })
      await client.waitFor(
        (frames) =>
          frames.some((frame) => frame.type === 'event' && frame.event.kind === 'entries' && frame.event.entries.some((entry) => entry.type === 'assistant.message')),
      )

      const entries = client.entries()
      expect(entries.map((entry) => entry.type)).toEqual(['user.message', 'assistant.message'])
      expect(entries[1]?.text).toBe('来自脚本模型的回答')

      // 存储侧与事件流一致：条目已提交，headSeq 前进。
      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      expect(page.json.entries).toHaveLength(2)
      expect(page.json.headSeq).toBeGreaterThanOrEqual(2)

      // 模型网关确实被调用过，且凭证只存在于网关进程。
      expect(test.script.received.length).toBe(1)
      expect(JSON.stringify(test.script.received[0])).not.toContain('sk-test')

      // 用量累计写入 Document。
      const summary = await getJson(test.platform.url, `/sessions/${sessionId}`)
      expect(summary.json.document.usage.requests).toBe(1)
      client.close()
    } finally {
      await test.close()
    }
  })

  it('HTTP 提交与 attach 观察同样落库（无 attach 也能完成 turn）', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'HTTP 路径回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = created.json.sessionId
      const accepted = await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '你好' })
      expect(accepted.status).toBe(202)

      await waitUntil(async () => {
        const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
        return page.json.entries.length >= 2
      })
      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      expect(page.json.entries.map((entry: { type: string }) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
      ])
    } finally {
      await test.close()
    }
  })

  it('命中单次输出上限时落一条截断提示，而不是静默结束', async () => {
    const test = await startTestPlatform({ turns: [{ text: '写到一半的 PPT 大纲', finishReason: 'max-tokens' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = created.json.sessionId
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '帮我做一份 20 页 PPT' })

      await waitForEntries(test.platform.url, sessionId, 3)
      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      const entries = page.json.entries as { type: string; data: Record<string, unknown> }[]
      expect(entries.map((entry) => entry.type)).toEqual(['user.message', 'assistant.message', 'system.notice'])
      // 截断的正文照常落库，提示跟在它后面。
      expect(entries[1]?.data['text']).toBe('写到一半的 PPT 大纲')
      expect(entries[2]?.data['code']).toBe('OUTPUT_TRUNCATED')
      expect(entries[2]?.data['level']).toBe('warning')
      expect(String(entries[2]?.data['text'])).toContain('继续')
    } finally {
      await test.close()
    }
  })

  it('上游超时给出超时提示，而不是内核异常', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '迟到的回答', startDelayMs: 300 }],
      routeTimeoutMs: 50,
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = created.json.sessionId
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '帮我做一份 20 页 PPT' })

      await waitForEntries(test.platform.url, sessionId, 2)
      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      const entries = page.json.entries as { type: string; data: Record<string, unknown> }[]
      expect(entries.map((entry) => entry.type)).toEqual(['user.message', 'system.notice'])
      expect(entries[1]?.data['code']).toBe('GATEWAY_TIMEOUT')
      expect(String(entries[1]?.data['text'])).toContain('超时')
    } finally {
      await test.close()
    }
  })
})

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('waitUntil timeout')
}
