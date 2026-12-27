import type { GatewayChunk, GatewayRequest } from '@pobuddy/protocol'

export interface ScriptedTurn {
  readonly text?: string
  readonly reasoning?: string
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[]
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
  /** 模拟上游故障。 */
  readonly error?: { readonly code: string; readonly message: string; readonly retryable: boolean }
  /** 终结帧原因；缺省按是否带 toolCalls 推断（用于复现 max-tokens 截断）。 */
  readonly finishReason?: 'stop' | 'tool-calls' | 'max-tokens'
  /** 每个 text-delta 之间的延迟（毫秒），用于取消传播测试。 */
  readonly deltaDelayMs?: number
  /** 触发流式输出前的等待（毫秒）。 */
  readonly startDelayMs?: number
}

export interface ScriptedUpstreamOptions {
  readonly turns: readonly ScriptedTurn[]
  /** 复用最后一个 turn（默认 false，超出则返回 stop）。 */
  readonly cycle?: boolean
}

/**
 * 确定性上游：没有 API key 也能跑通完整 turn（任务 0.1 的验收前提）。
 * 脚本按调用次数依次消费；用于单元/E2E 与取消传播计时。
 */
export class ScriptedUpstream {
  readonly id = 'scripted'
  private readonly turns: readonly ScriptedTurn[]
  private readonly cycle: boolean
  private cursor = 0
  /** 收到的请求，供断言"内核确实经网关发起了调用"。 */
  readonly received: GatewayRequest[] = []

  constructor(options: ScriptedUpstreamOptions) {
    this.turns = options.turns
    this.cycle = options.cycle ?? false
  }

  async *stream(request: { request: GatewayRequest; signal: AbortSignal }): AsyncIterable<GatewayChunk> {
    this.received.push(request.request)
    const turn = this.pickTurn()
    if (turn.error !== undefined) {
      yield { type: 'error', code: turn.error.code, message: turn.error.message, retryable: turn.error.retryable }
      return
    }
    if (turn.startDelayMs !== undefined) await sleep(turn.startDelayMs)
    if (request.signal.aborted) {
      yield { type: 'finish', reason: 'aborted' }
      return
    }

    if (turn.reasoning !== undefined) yield { type: 'reasoning-delta', text: turn.reasoning }
    if (turn.text !== undefined) {
      for (const piece of split(turn.text)) {
        if (request.signal.aborted) {
          yield { type: 'finish', reason: 'aborted' }
          return
        }
        yield { type: 'text-delta', text: piece }
        if (turn.deltaDelayMs !== undefined) await sleep(turn.deltaDelayMs)
      }
    }
    for (const call of turn.toolCalls ?? []) {
      yield { type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) }
    }
    yield {
      type: 'usage',
      inputTokens: turn.usage?.inputTokens ?? 10,
      outputTokens: turn.usage?.outputTokens ?? 5,
    }
    yield {
      type: 'finish',
      reason: turn.finishReason ?? ((turn.toolCalls?.length ?? 0) > 0 ? 'tool-calls' : 'stop'),
      model: request.request.model,
    }
  }

  private pickTurn(): ScriptedTurn {
    const turn = this.turns[this.cursor] ?? (this.cycle ? this.turns[this.turns.length - 1] : undefined)
    this.cursor += 1
    return turn ?? { text: '' }
  }
}

function split(text: string): string[] {
  if (text.length <= 8) return [text]
  const out: string[] = []
  for (let index = 0; index < text.length; index += 8) out.push(text.slice(index, index + 8))
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
