import { describe, expect, it } from 'vitest'
import { asSessionId, type AttachServerFrame } from '@pobuddy/protocol'
import { AttachClient, getJson, postJson, startTestPlatform } from './helpers.ts'

// 足够长：保证第二个端侧接入时输出仍在进行，能观察到 welcome 快照。
const LONG_TEXT = '这是一段用于观察流式输出的长回答，'.repeat(10)

type WelcomeFrame = Extract<AttachServerFrame, { type: 'welcome' }>

describe('端侧流式输出与思考内容', () => {
  it('未提交增量先下发、中途接入拿到快照、落库条目保留思考内容', async () => {
    const test = await startTestPlatform({
      turns: [{ reasoning: '先拆解问题，再给出结论。', text: LONG_TEXT, deltaDelayMs: 30 }],
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: [],
      })
      const sessionId = asSessionId(created.json.sessionId)
      const client = await AttachClient.connect(test.platform, { type: 'hello', sessionId, role: 'editor' })
      await client.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      client.send({ type: 'submit', submissionId: 'sub-1' as never, input: { text: '你好' } })

      await client.waitFor((frames) =>
        frames.some(
          (frame) => frame.type === 'stream' && frame.delta.phase === 'delta' && typeof frame.delta.text === 'string',
        ),
      )

      // 中途接入：welcome 带累积快照，端侧不必从空白开始等。
      const joiner = await AttachClient.connect(test.platform, { type: 'hello', sessionId, role: 'editor' })
      await joiner.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      const welcome = joiner.frames.find((frame) => frame.type === 'welcome') as WelcomeFrame | undefined
      expect(welcome?.stream?.attemptId).toBeTruthy()
      expect(typeof welcome?.stream?.text).toBe('string')
      joiner.close()

      await client.waitFor((frames) => frames.some((frame) => frame.type === 'stream' && frame.delta.phase === 'end'))
      const deltas = client.frames.filter((frame) => frame.type === 'stream').map((frame) => frame.delta)
      expect(deltas[0]?.phase).toBe('start')
      expect(deltas[deltas.length - 1]?.phase).toBe('end')
      expect(deltas[deltas.length - 1]?.outcome).toBe('committed')
      // 同一 attempt 内 attemptId 不变：端侧据此判断是续写还是新一段输出。
      expect(new Set(deltas.map((delta) => delta.attemptId)).size).toBe(1)
      expect(deltas.map((delta) => delta.reasoning ?? '').join('')).toBe('先拆解问题，再给出结论。')
      expect(deltas.map((delta) => delta.text ?? '').join('')).toBe(LONG_TEXT)

      await client.waitFor((frames) =>
        frames.some(
          (frame) =>
            frame.type === 'event' &&
            frame.event.kind === 'entries' &&
            frame.event.entries.some((entry) => entry.type === 'assistant.message'),
        ),
      )
      const assistant = client.frames
        .flatMap((frame) => (frame.type === 'event' && frame.event.kind === 'entries' ? frame.event.entries : []))
        .find((entry) => entry.type === 'assistant.message')
      expect(assistant?.data['text']).toBe(LONG_TEXT)
      expect(assistant?.data['reasoning']).toBe('先拆解问题，再给出结论。')

      // 流式帧不是事实源：历史里仍然只有一轮问答。
      const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=100`)
      expect(page.json.entries.map((entry: { type: string }) => entry.type)).toEqual(['user.message', 'assistant.message'])
      client.close()
    } finally {
      await test.close()
    }
  })
})
