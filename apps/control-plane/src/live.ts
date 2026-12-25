import type { AttachStreamDelta, AttachStreamSnapshot, SessionId } from '@pobuddy/protocol'
import type { KernelStreamDelta } from '@pobuddy/dsh-kernel'

export type LiveStreamListener = (delta: AttachStreamDelta) => void

export interface LiveStreamsOptions {
  /** 增量合批间隔（毫秒）；0 表示每块立即下发（测试用）。 */
  readonly flushMs?: number
  /** 单个 attempt 为快照保留的最大字符数；超出后只继续下发增量。 */
  readonly maxBufferChars?: number
  readonly logger?: (line: string) => void
}

interface LiveState {
  readonly attemptId: string
  /** 已下发的累积内容（供中途接入的端侧补齐前缀）。 */
  text: string
  reasoning: string
  /** 尚未下发的增量。 */
  pendingText: string
  pendingReasoning: string
  truncated: boolean
}

/**
 * 未提交的模型输出实时流（端侧流式渲染的数据源）。
 *
 * - 只活在控制面内存里，不是事实源：`assistant.message` 条目提交后即被取代；
 * - 按 attempt 聚合，按 `flushMs` 合批下发，避免逐 token 刷帧；
 * - 保留累积快照，供中途接入的端侧在 welcome 后无缝续上；
 * - 与 `seq` 续传无关：断线期间的增量不补发，重建以快照 + 已提交条目为准。
 */
export class LiveStreams {
  private readonly flushMs: number
  private readonly maxBufferChars: number
  private readonly log: (line: string) => void
  private readonly states = new Map<SessionId, LiveState>()
  private readonly listeners = new Map<SessionId, Set<LiveStreamListener>>()
  private readonly dirty = new Set<SessionId>()
  private timer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: LiveStreamsOptions = {}) {
    this.flushMs = Math.max(0, options.flushMs ?? 60)
    this.maxBufferChars = Math.max(1_000, options.maxBufferChars ?? 200_000)
    this.log = options.logger ?? (() => undefined)
  }

  /** 内核增量入口：start 重置缓冲，delta 累积，end 冲刷后通知结算。 */
  receive(delta: KernelStreamDelta): void {
    if (this.closed) return
    const sessionId = delta.sessionId
    if (delta.phase === 'start') {
      this.states.set(sessionId, {
        attemptId: delta.attemptId,
        text: '',
        reasoning: '',
        pendingText: '',
        pendingReasoning: '',
        truncated: false,
      })
      this.dirty.delete(sessionId)
      this.notify(sessionId, { sessionId, attemptId: delta.attemptId, phase: 'start' })
      return
    }
    const state = this.states.get(sessionId)
    if (state === undefined || state.attemptId !== delta.attemptId) return
    if (delta.phase === 'delta') {
      if (delta.text !== undefined) state.pendingText += delta.text
      if (delta.reasoning !== undefined) state.pendingReasoning += delta.reasoning
      if (state.pendingText.length === 0 && state.pendingReasoning.length === 0) return
      this.dirty.add(sessionId)
      this.schedule()
      return
    }
    this.flushSession(sessionId)
    this.states.delete(sessionId)
    this.dirty.delete(sessionId)
    this.notify(sessionId, {
      sessionId,
      attemptId: delta.attemptId,
      phase: 'end',
      outcome: delta.outcome ?? 'committed',
    })
  }

  subscribe(sessionId: SessionId, listener: LiveStreamListener): () => void {
    let group = this.listeners.get(sessionId)
    if (group === undefined) {
      group = new Set()
      this.listeners.set(sessionId, group)
    }
    group.add(listener)
    return () => {
      const current = this.listeners.get(sessionId)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(sessionId)
    }
  }

  /** 当前 attempt 的累积内容；没有正在输出时返回 null。 */
  snapshot(sessionId: SessionId): AttachStreamSnapshot | null {
    const state = this.states.get(sessionId)
    if (state === undefined) return null
    return {
      attemptId: state.attemptId,
      text: state.text + state.pendingText,
      reasoning: state.reasoning + state.pendingReasoning,
    }
  }

  /** 会话被归档/重置/逐出时丢弃实时缓冲，并让端侧撤掉对应气泡。 */
  clear(sessionId: SessionId): void {
    const state = this.states.get(sessionId)
    this.states.delete(sessionId)
    this.dirty.delete(sessionId)
    if (state === undefined) return
    this.notify(sessionId, { sessionId, attemptId: state.attemptId, phase: 'end', outcome: 'abandoned' })
  }

  /** 立即下发所有待发增量（测试与关停前收尾用）。 */
  flush(): void {
    for (const sessionId of [...this.dirty]) this.flushSession(sessionId)
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.states.clear()
    this.listeners.clear()
    this.dirty.clear()
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private schedule(): void {
    if (this.timer !== null) return
    if (this.flushMs === 0) {
      this.flush()
      return
    }
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.flushMs)
    this.timer.unref?.()
  }

  private flushSession(sessionId: SessionId): void {
    this.dirty.delete(sessionId)
    const state = this.states.get(sessionId)
    if (state === undefined) return
    const text = state.pendingText
    const reasoning = state.pendingReasoning
    state.pendingText = ''
    state.pendingReasoning = ''
    if (text.length === 0 && reasoning.length === 0) return
    if (!state.truncated) {
      state.text += text
      state.reasoning += reasoning
      if (state.text.length + state.reasoning.length > this.maxBufferChars) {
        // 只保留尾部窗口：快照主要用于中途接入，超出后不再无限增长。
        state.text = tail(state.text, this.maxBufferChars)
        state.reasoning = tail(state.reasoning, this.maxBufferChars)
        state.truncated = true
        this.log(`live.truncated session=${sessionId} attempt=${state.attemptId}`)
      }
    }
    this.notify(sessionId, {
      sessionId,
      attemptId: state.attemptId,
      phase: 'delta',
      ...(text.length === 0 ? {} : { text }),
      ...(reasoning.length === 0 ? {} : { reasoning }),
    })
  }

  private notify(sessionId: SessionId, delta: AttachStreamDelta): void {
    const group = this.listeners.get(sessionId)
    if (group === undefined) return
    for (const listener of [...group]) {
      try {
        listener(delta)
      } catch (error) {
        this.log(`live.listener_failed ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(text.length - limit)
}
