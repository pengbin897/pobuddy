import type { SessionId, UserId } from './ids.ts'

/**
 * 请求内容片段（设计 §6.3 图片）。
 *
 * 图片只携带 base64 与已校验尺寸，不携带存储路径或对象 URL：内核在构造请求
 * 时按附件引用解析一次，网关只负责映射成厂商格式。
 */
export type GatewayContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      /** 已归一化的编码类型。 */
      readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
      /** 标准 base64，不含 `data:` 前缀。 */
      readonly data: string
      readonly width: number
      readonly height: number
      /** 附件引用，仅用于日志与排障，不是存储路径。 */
      readonly attachmentId?: string
    }

/**
 * Model Gateway 线协议：控制面唯一出模型口（设计 §3.2 / 任务 1.4）。
 * 请求与响应都是 NDJSON；凭证只存在于网关进程，内核与执行端永远看不到。
 *
 * `content` 同时接受纯字符串与片段数组：没有图片的消息保持字符串，旧调用方
 * 与旧网关实现不受影响。
 */
export interface GatewayMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | readonly GatewayContentPart[]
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
