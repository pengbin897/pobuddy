import { describe, expect, it } from 'vitest'
import { asSessionId } from '@pobuddy/protocol'
import { AttachClient, postJson, startTestPlatform, waitForEntries } from './helpers.ts'

/** 任务 1.5：attach 断线续传、只读拒写、首屏窗口与 resync。 */
describe('1.5 Client Attach 协议', () => {
  it('弱网重连按 cursor 续传：不重复、不丢失', async () => {
    const test = await startTestPlatform({ turns: [{ text: '回答一' }, { text: '回答二' }, { text: '回答三' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = asSessionId(created.json.sessionId)

      const first = await AttachClient.connect(test.platform, { type: 'hello', sessionId, role: 'editor' })
      await first.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      first.send({ type: 'submit', submissionId: 's1' as never, input: { text: '问题一' } })
      await first.waitFor((frames) => frames.some((frame) => frame.type === 'event' && frame.event.kind === 'entries' && frame.event.entries.some((entry) => entry.type === 'assistant.message')))
      const seenBefore = first.entries().length
      expect(seenBefore).toBe(2)
      first.close()
      await new Promise((resolve) => setTimeout(resolve, 50))

      // 断线期间的提交：重连时必须补齐。
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '问题二' })
      await waitForEntries(test.platform.url, sessionId, 4)

      const second = await AttachClient.connect(test.platform, { type: 'hello', sessionId, cursor: 2 as never, role: 'editor' })
      await second.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))

      // 续传内容随 welcome 的 backlog 下发：只含 seq > cursor 的已提交条目。
      const resumedEntries = second.backlogEntries()
      expect(resumedEntries).toHaveLength(2)
      expect(resumedEntries[0]?.text).toBe('问题二')
      expect(resumedEntries[1]?.text).toBe('回答二')

      // 再次提交：只收到新增事件，无重复。
      second.send({ type: 'submit', submissionId: 's3' as never, input: { text: '问题三' } })
      await second.waitFor((frames) =>
        frames.some(
          (frame) =>
            frame.type === 'event' &&
            frame.event.kind === 'entries' &&
            frame.event.entries.some((entry) => entry.type === 'assistant.message' && String(entry.data['text']) === '回答三'),
        ),
      )
      // 续传 + 实时事件合起来：恰好补齐断线期间的两条 + 新一轮两条，无重复无丢失。
      const all = second.allEntries().map((entry) => entry.text)
      expect(all).toEqual(['问题二', '回答二', '问题三', '回答三'])
      second.close()
    } finally {
      await test.close()
    }
  })

  it('只读接入者任何写操作被拒并留痕', async () => {
    const test = await startTestPlatform({ turns: [{ text: '回答' }] })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = asSessionId(created.json.sessionId)
      const viewer = await AttachClient.connect(test.platform, { type: 'hello', sessionId, role: 'viewer' })
      await viewer.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      expect(viewer.frames[0]).toMatchObject({ type: 'welcome', role: 'viewer' })

      viewer.send({ type: 'submit', submissionId: 'v1' as never, input: { text: '不应生效' } })
      await viewer.waitFor((frames) => frames.some((frame) => frame.type === 'error'))
      expect(viewer.hasError('ATTACH_FORBIDDEN')).toBe(true)

      // 会话没有被写入。
      const page = await fetch(`${test.platform.url}/sessions/${sessionId}/entries?since=0&limit=10`)
      const body = (await page.json()) as { entries: unknown[] }
      expect(body.entries).toHaveLength(0)
      viewer.close()
    } finally {
      await test.close()
    }
  })

  it('游标早于首屏窗口时要求 resync', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '回答一' }, { text: '回答二' }, { text: '回答三' }],
      backlogWindow: 2,
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', { model: 'test-model', cwd: '/tmp' })
      const sessionId = asSessionId(created.json.sessionId)
      for (const text of ['一', '二', '三']) {
        await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text })
        await new Promise((resolve) => setTimeout(resolve, 150))
      }

      const client = await AttachClient.connect(test.platform, { type: 'hello', sessionId, cursor: 1 as never, role: 'editor' })
      await client.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      expect(client.frames.some((frame) => frame.type === 'resync_required')).toBe(true)
      const welcome = client.frames.find((frame) => frame.type === 'welcome')
      expect(welcome?.type === 'welcome' && Number(welcome.fromSeq)).toBeGreaterThan(1)
      client.close()
    } finally {
      await test.close()
    }
  })
})
