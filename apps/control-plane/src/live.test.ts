import { describe, expect, it } from 'vitest'
import { asSessionId, type AttachStreamDelta, type SessionId } from '@pobuddy/protocol'
import { LiveStreams } from './live.ts'

const sessionId = asSessionId('sess-live') as SessionId

function collect(live: LiveStreams): AttachStreamDelta[] {
  const seen: AttachStreamDelta[] = []
  live.subscribe(sessionId, (delta) => seen.push(delta))
  return seen
}

describe('实时输出流（LiveStreams）', () => {
  it('start → delta → end 顺序下发，结算后快照清空', () => {
    const live = new LiveStreams({ flushMs: 0 })
    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', reasoning: '先想一想' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', text: '最终' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'end', outcome: 'committed' })

    expect(seen.map((delta) => delta.phase)).toEqual(['start', 'delta', 'delta', 'end'])
    expect(seen[1]?.reasoning).toBe('先想一想')
    expect(seen[2]?.text).toBe('最终')
    expect(seen[3]?.outcome).toBe('committed')
    expect(live.snapshot(sessionId)).toBeNull()
    live.close()
  })

  it('合批期间快照包含未下发增量，flush 后一次补齐', () => {
    const live = new LiveStreams({ flushMs: 10_000 })
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', text: '前半' })
    expect(live.snapshot(sessionId)).toEqual({ attemptId: 'a1', text: '前半', reasoning: '' })

    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', text: '后半' })
    expect(seen).toHaveLength(0)
    live.flush()
    expect(seen).toHaveLength(1)
    expect(seen[0]?.text).toBe('前半后半')
    expect(live.snapshot(sessionId)?.text).toBe('前半后半')
    live.close()
  })

  it('end 前先冲刷剩余增量，避免末尾内容丢失', () => {
    const live = new LiveStreams({ flushMs: 10_000 })
    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', text: '结尾' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'end', outcome: 'committed' })

    expect(seen.map((delta) => delta.phase)).toEqual(['start', 'delta', 'end'])
    expect(seen[1]?.text).toBe('结尾')
    live.close()
  })

  it('attempt 不匹配的迟到增量被丢弃', () => {
    const live = new LiveStreams({ flushMs: 0 })
    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a0', phase: 'delta', text: '旧输出' })
    expect(live.snapshot(sessionId)?.text).toBe('')
    expect(seen).toHaveLength(1)
    live.close()
  })

  it('clear 通知端侧撤掉气泡，且不再保留快照', () => {
    const live = new LiveStreams({ flushMs: 10_000 })
    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'delta', text: '半句' })
    live.clear(sessionId)

    expect(seen.map((delta) => delta.phase)).toEqual(['start', 'end'])
    expect(seen[1]?.outcome).toBe('abandoned')
    expect(live.snapshot(sessionId)).toBeNull()
    live.close()
  })

  it('其他会话的订阅者收不到增量', () => {
    const live = new LiveStreams({ flushMs: 0 })
    const other: AttachStreamDelta[] = []
    live.subscribe(asSessionId('sess-other') as SessionId, (delta) => other.push(delta))
    const seen = collect(live)
    live.receive({ sessionId, attemptId: 'a1', phase: 'start' })
    live.receive({ sessionId, attemptId: 'a1', phase: 'end', outcome: 'committed' })
    expect(seen).toHaveLength(2)
    expect(other).toHaveLength(0)
    live.close()
  })
})
