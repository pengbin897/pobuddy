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
  /**
   * 已上传、尚未绑定的附件 id（设计 §6.3）。
   * 服务端按 `sessionId + owner` 校验后装配进本轮上下文，并标记为 `bound`。
   */
  readonly uploadIds?: readonly string[]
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

/**
 * 未提交的模型输出增量（流式渲染用）。
 *
 * 它不是事实源：`assistant.message` 条目提交后由端侧丢弃；断线重连以
 * welcome 里的 `stream` 快照重新对齐，不参与 `seq` 续传与去重。
 */
export interface AttachStreamDelta {
  readonly sessionId: SessionId
  /** 一次模型调用的标识；变化表示上一段输出已经结算。 */
  readonly attemptId: string
  readonly phase: 'start' | 'delta' | 'end'
  /** 增量正文（phase = delta）。 */
  readonly text?: string
  /** 增量思考内容（phase = delta）。 */
  readonly reasoning?: string
  /** phase = end 的结局：已落成条目 / 放弃（失败或未产生内容）。 */
  readonly outcome?: 'committed' | 'abandoned'
}

/** welcome 下发的累积快照：中途接入时补齐已输出的前缀。 */
export interface AttachStreamSnapshot {
  readonly attemptId: string
  readonly text: string
  readonly reasoning: string
}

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
      /** 此刻正在流式输出的内容；无输出时缺省。 */
      readonly stream?: AttachStreamSnapshot | null
    }
  | { readonly type: 'event'; readonly seq: Seq; readonly event: CommitEvent }
  | { readonly type: 'stream'; readonly delta: AttachStreamDelta }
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
