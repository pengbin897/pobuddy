import type { CallId, EntryId, SessionId, Seq } from './ids.ts'
import type { JsonObject } from './json.ts'
import type { PobuddyErrorCode } from './errors.ts'
import type { UserAttachmentRef } from './attachments.ts'

/**
 * Entry：不可变 transcript 记录（设计 §3.1）。
 * 模型可见范围 = 最近一次 reset 之后的 entry 序列。
 */
export type EntryType =
  | 'user.message'
  | 'assistant.message'
  | 'tool.result'
  | 'system.notice'
  | 'session.reset'
  | 'session.handoff'

export interface EntryPayloadMap {
  'user.message': {
    readonly role: 'user'
    readonly text: string
    /** 来源区分：人工提交 / 系统注入。 */
    readonly source: 'user' | 'system'
    /** 本轮附件引用（设计 §6.5）：只含元数据，不含内容。 */
    readonly attachments?: readonly UserAttachmentRef[]
    /** 实际送入模型的附件上下文（有界、已截断）；仅展示用，不是第二事实源。 */
    readonly context?: string
  }
  'assistant.message': {
    readonly role: 'assistant'
    readonly text: string
    /** 模型的中间思考内容（reasoning），与最终输出分开展示。 */
    readonly reasoning?: string
    readonly model?: string
    readonly toolCalls?: readonly { readonly callId: CallId; readonly tool: string }[]
  }
  'tool.result': {
    readonly callId: CallId
    readonly tool: string
    readonly ok: boolean
    /** 结果摘要（完整产物走 Artifact，见设计 §3.6）。 */
    readonly summary: string
    readonly errorCode?: string
    readonly artifactRefs?: readonly ArtifactRef[]
  }
  'system.notice': {
    readonly level: 'info' | 'warning'
    readonly text: string
    /** 端侧错误归一化用；服务端生成的提示可带错误码。 */
    readonly code?: PobuddyErrorCode
    readonly retryable?: boolean
  }
  'session.reset': {
    readonly reason?: string
  }
  'session.handoff': {
    readonly from: string
    readonly to: string
    readonly summary: string
  }
}

export interface ArtifactRef {
  readonly id: string
  readonly digest: string
  readonly size: number
  readonly mime: string
  /** 下载文件名（已由服务端清洗）；端侧产物卡直接展示，不回源存储路径。 */
  readonly name?: string
  /** 产物创建时间；端侧按时间排序与展示。 */
  readonly createdAt?: string
}

export type EntryPayload = EntryPayloadMap[EntryType]

/** 已提交的条目。`seq` 由提交线统一分配，写入后不可变。 */
export interface Entry {
  readonly id: EntryId
  readonly sessionId: SessionId
  readonly seq: Seq
  readonly type: EntryType
  readonly at: string
  readonly data: JsonObject
}

/** 待提交的条目（尚未获得 seq）。 */
export interface NewEntry {
  readonly type: EntryType
  readonly data: JsonObject
}

export function isEntryType(value: string): value is EntryType {
  return (
    value === 'user.message' ||
    value === 'assistant.message' ||
    value === 'tool.result' ||
    value === 'system.notice' ||
    value === 'session.reset' ||
    value === 'session.handoff'
  )
}

/**
 * 计算模型可见条目的起始位置：最近一次 reset 之后的第一个条目。
 * 返回的 seq 是"可见窗口下界"（含）。
 */
export function visibleWindowStart(entries: readonly Entry[]): Seq {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry !== undefined && entry.type === 'session.reset') return (entry.seq + 1) as Seq
  }
  return 0 as Seq
}
