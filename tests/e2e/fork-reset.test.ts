import { describe, expect, it } from 'vitest'
import { getJson, postJson, startTestPlatform } from './helpers.ts'

/** 任务 1.6：分叉与 reset —— 分支独立演进，原会话不受影响。 */
describe('1.6 会话分叉与 reset', () => {
  it('从任意条目分叉，分支独立演进，原会话不变', async () => {
    const test = await startTestPlatform({ turns: [{ text: '第一次回答' }, { text: '第二次回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const parentId = created.json.sessionId as string

      await postJson(test.platform.url, `/sessions/${parentId}/submit`, { text: '问题一' })
      await waitForEntries(test.platform.url, parentId, 2)

      const fork = await postJson(test.platform.url, `/sessions/${parentId}/fork`, { fromSeq: 2 })
      expect(fork.status).toBe(201)
      const childId = fork.json.sessionId as string
      expect(childId).not.toBe(parentId)

      // 分支继承前缀，但有自己的 Document 与 seq 空间。
      const childPage = await getJson(test.platform.url, `/sessions/${childId}/entries?since=0&limit=100`)
      expect(childPage.json.entries).toHaveLength(2)
      expect(childPage.json.entries.map((entry: { type: string }) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
      ])

      // 父会话继续演进，分支不受影响。
      await postJson(test.platform.url, `/sessions/${parentId}/submit`, { text: '问题二' })
      await waitForEntries(test.platform.url, parentId, 4)
      const childAfter = await getJson(test.platform.url, `/sessions/${childId}/entries?since=0&limit=100`)
      expect(childAfter.json.entries).toHaveLength(2)
      const parentAfter = await getJson(test.platform.url, `/sessions/${parentId}/entries?since=0&limit=100`)
      expect(parentAfter.json.entries).toHaveLength(4)
    } finally {
      await test.close()
    }
  })

  it('reset 写入标记，模型可见窗口从标记之后重新开始', async () => {
    const test = await startTestPlatform({ turns: [{ text: '回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = created.json.sessionId as string
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '你好' })
      await waitForEntries(test.platform.url, sessionId, 2)

      const reset = await postJson(test.platform.url, `/sessions/${sessionId}/reset`, { reason: '换个思路' })
      expect(reset.status).toBe(200)

      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      expect(page.json.entries.map((entry: { type: string }) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
        'session.reset',
      ])
      const resetEntry = page.json.entries[2]
      expect(resetEntry.data.reason).toBe('换个思路')
    } finally {
      await test.close()
    }
  })
})

async function waitForEntries(base: string, sessionId: string, count: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const page = await getJson(base, `/sessions/${sessionId}/entries?since=0&limit=100`)
    if (page.json.entries.length >= count) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`session ${sessionId} did not reach ${count} entries`)
}
