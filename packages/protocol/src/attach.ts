import type { CommitEvent } from './commit.ts'
import type { SessionDocument } from './document.ts'
import type { PobuddyErrorShape } from './errors.ts'
import type { Seq, SessionId, SubmissionId } from './ids.ts'

/**
 * Attach 协议 v1（设计 §3.7 / 任务 1.5）。
 * 客户端订阅提交序列；提交输入进入会话 inbox 排队；断线按 `seq` 续传。
 */
export type AttachRole = 'editor' | 'viewer'

export interface SubmissionInput {
  readonly text: string
}

/** client → server */
export type AttachClientFrame =
  | {
      readonly type: 'hello'
      readonly sessionId: SessionId
      readonly cursor?: Seq
      readonly role?: AttachRole
      /** M1 开发身份：端侧测试形态用成员 ID；严格模式下服务端据此做 owner 校验。 */
      readonly memberId?: string
    }
  | { readonly type: 'submit'; readonly submissionId: SubmissionId; readonly input: SubmissionInput }
  | { readonly type: 'cancel' }
  | { readonly type: 'resume'; readonly cursor: Seq }
  | { readonly type: 'ping' }

/** server → client */
export type AttachServerFrame =
  | {
      readonly type: 'welcome'
      readonly sessionId: SessionId
      readonly role: AttachRole
      readonly headSeq: Seq
      /** backlog 中最早事件的 seq；> 1 表示还有更早的历史未随首屏下发。 */
      readonly fromSeq: Seq
      readonly document: SessionDocument
      /** 重放的历史事件（按 seq 升序）。 */
      readonly backlog: readonly CommitEvent[]
      /** 当前写权纪元；用于端侧识别写权转移。 */
      readonly epoch?: number
      /** 当前只读状态（全局降级、归档、viewer）。 */
      readonly readOnly?: boolean
      readonly readOnlyReason?: string | null
    }
  | { readonly type: 'event'; readonly seq: Seq; readonly event: CommitEvent }
  | { readonly type: 'submission_ack'; readonly submissionId: SubmissionId; readonly seq: Seq }
  | { readonly type: 'resync_required'; readonly fromSeq: Seq }
  | { readonly type: 'error'; readonly error: PobuddyErrorShape }
  | { readonly type: 'pong' }

/** HTTP DTO：创建会话。 */
export interface CreateSessionRequest {
  readonly sessionId?: string
  readonly owner?: string
  readonly model: string
  readonly reasoningEffort?: string
  readonly tools?: readonly string[]
  readonly cwd: string
  readonly systemPrompt?: string
}

export interface CreateSessionResponse {
  readonly sessionId: SessionId
  readonly document: SessionDocument
}

export interface ForkSessionRequest {
  /** 从哪个条目之后分叉；省略表示从会话头部（完整前缀）分叉。 */
  readonly fromSeq?: number
  readonly owner?: string
  readonly sessionId?: string
}

export interface ResetSessionRequest {
  readonly reason?: string
}
