import type { SessionId, UserId } from './ids.ts'

/**
 * Model Gateway 线协议：控制面唯一出模型口（设计 §3.2 / 任务 1.4）。
 * 请求与响应都是 NDJSON；凭证只存在于网关进程，内核与执行端永远看不到。
 */
export interface GatewayMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: string }[]
}

export interface GatewayToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface GatewayRequest {
  readonly provider: string
  readonly model: string
  readonly messages: readonly GatewayMessage[]
  readonly tools?: readonly GatewayToolSchema[]
  readonly maxTokens?: number
  readonly reasoningEffort?: string
  readonly sessionId?: SessionId
  readonly userId?: UserId
}

export type GatewayFinishReason = 'stop' | 'tool-calls' | 'max-tokens' | 'aborted'

/** 网关下行帧：一行一个 JSON 对象。 */
export type GatewayChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }
  | { readonly type: 'usage'; readonly inputTokens: number; readonly outputTokens: number }
  | {
      readonly type: 'finish'
      readonly reason: GatewayFinishReason
      readonly model?: string
    }
  | {
      readonly type: 'error'
      readonly code: string
      readonly message: string
      readonly retryable: boolean
      /** 上游 HTTP 状态码（仅上游响应错误帧携带），便于日志与排障。 */
      readonly upstreamStatus?: number
    }

export function encodeGatewayChunk(chunk: GatewayChunk): string {
  return `${JSON.stringify(chunk)}\n`
}
