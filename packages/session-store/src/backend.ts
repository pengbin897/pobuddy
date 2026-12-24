import type { Entry } from '@pobuddy/protocol'
import type { SessionDocument } from '@pobuddy/protocol'
import type { Seq, SessionId, TaskId } from '@pobuddy/protocol'
import type { TaskCheckpoint, TaskRecord } from '@pobuddy/protocol'
import type { WriterLease } from '@pobuddy/protocol'

/**
 * 存储后端：只负责"原子追加一批日志记录"与"启动时回放"，
 * 不承担任何领域语义。默认实现见 `backends/`。
 */
export type JournalRecord =
  | { readonly t: 'session'; readonly document: SessionDocument }
  | {
      readonly t: 'commit'
      readonly sessionId: SessionId
      readonly seq: Seq
      readonly entries: readonly Entry[]
      readonly document?: SessionDocument
      readonly tasks: readonly TaskRecord[]
    }
  | { readonly t: 'lease'; readonly lease: WriterLease }
  | { readonly t: 'release'; readonly sessionId: SessionId; readonly epoch: number }
  | { readonly t: 'checkpoint'; readonly taskId: TaskId; readonly checkpoint: TaskCheckpoint }

export interface StoreBackend {
  /** 全量日志回放（启动时调用一次）。越界/损坏的尾部记录应被丢弃而不是抛错。 */
  load(): Promise<readonly JournalRecord[]>
  /** 原子追加一批记录：要么整批可回放，要么整批不可见。 */
  append(records: readonly JournalRecord[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/** 供后端实现使用的工具：把记录编码为单行 JSON。 */
export function encodeRecord(record: JournalRecord): string {
  return `${JSON.stringify(record)}\n`
}

/** 供后端实现使用的工具：把一行 JSON 解码为记录；失败返回 undefined。 */
export function decodeRecord(line: string): JournalRecord | undefined {
  const trimmed = line.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = JSON.parse(trimmed) as JournalRecord
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { t?: unknown }).t !== 'string') {
      return undefined
    }
    return parsed
  } catch {
    return undefined
  }
}

export type { Entry, SessionDocument, TaskRecord, TaskCheckpoint, WriterLease, SessionId, TaskId, Seq }
