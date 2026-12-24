import type { DocumentMutation, SessionDocument } from './document.ts'
import type { Entry, NewEntry } from './entries.ts'
import type { Epoch, Seq, SessionId, TaskId, WriterId } from './ids.ts'
import type { TaskCheckpoint, TaskMutation, TaskRecord } from './tasks.ts'

/**
 * 单提交线（设计 §3.1）。一次 `commit(tx)` 内可以追加条目、CAS 修改文档、
 * 创建/推进任务，要么全部落库要么全部不落；成功后分配一个单调 `seq`。
 */
export interface CommitTx {
  readonly sessionId: SessionId
  /** 单写者纪元；与当前写权不符时整笔提交被拒绝（`STORE_STALE_EPOCH`）。 */
  readonly epoch: Epoch
  readonly entries?: readonly NewEntry[]
  readonly document?: DocumentMutation
  readonly tasks?: readonly TaskMutation[]
}

/** 提交产生的事件，也是 attach 订阅流的最小单元。 */
export type CommitEvent =
  | { readonly kind: 'entries'; readonly sessionId: SessionId; readonly seq: Seq; readonly entries: readonly Entry[] }
  | { readonly kind: 'document'; readonly sessionId: SessionId; readonly seq: Seq; readonly document: SessionDocument }
  | { readonly kind: 'task'; readonly sessionId: SessionId; readonly seq: Seq; readonly task: TaskRecord }

export interface CommitResult {
  /** 本次提交分配到的序号；无任何记录变更时等于提交前 head。 */
  readonly seq: Seq
  readonly events: readonly CommitEvent[]
}

export interface WriterLease {
  readonly sessionId: SessionId
  readonly owner: WriterId
  readonly epoch: Epoch
  /** Unix ms；到期后其他实例可接管，旧纪元写入被拒。 */
  readonly expiresAt: number
}

export interface EntryPage {
  readonly sessionId: SessionId
  readonly entries: readonly Entry[]
  /** 是否还有更早的条目未返回（首屏只回尾部窗口）。 */
  readonly truncated: boolean
  /** 会话当前序号；0 表示空会话。 */
  readonly headSeq: Seq
}

export interface SessionSummary {
  readonly sessionId: SessionId
  readonly headSeq: Seq
  readonly document: SessionDocument
}

/**
 * Session Store：会话状态的唯一事实源。
 * 接口刻意保持最小（设计 §3.1）：append entry / read entries / CAS document /
 * put-task-checkpoint / scan-pending-tasks，全部写入经 `commit` 收口。
 */
export interface SessionStore {
  /** 创建会话：写入初始 Document，version = 0。重名返回 `STORE_SESSION_EXISTS`。 */
  createSession(document: SessionDocument): Promise<void>

  acquireWriter(sessionId: SessionId, owner: WriterId, ttlMs: number, now: number): Promise<WriterLease>
  renewWriter(lease: WriterLease, ttlMs: number, now: number): Promise<WriterLease>
  releaseWriter(lease: WriterLease): Promise<void>

  /** 原子提交：全成功或全失败；分配单调 seq 并广播已提交事件。 */
  commit(tx: CommitTx, now: number): Promise<CommitResult>

  /** 读取 `sinceSeq` 之后的条目；`limit` 为条数上限。 */
  readEntries(sessionId: SessionId, sinceSeq: Seq, limit: number): Promise<EntryPage>

  readDocument(sessionId: SessionId): Promise<SessionDocument>
  /** 会话概要（含 headSeq），首屏与续传定位用。 */
  readSummary(sessionId: SessionId): Promise<SessionSummary>
  listSessions(): Promise<readonly SessionSummary[]>

  /** 只写任务检查点（不改变可见 transcript），用于长时间执行中的进度落盘。 */
  putTaskCheckpoint(taskId: TaskId, checkpoint: TaskCheckpoint): Promise<void>
  readTask(taskId: TaskId): Promise<TaskRecord | undefined>

  /** 扫描未终结任务；`sessionId` 省略时扫描全部（进程重启恢复用）。 */
  scanPendingTasks(sessionId?: SessionId): Promise<readonly TaskRecord[]>

  /** 订阅已提交事件流（仅已提交内容可见）。返回退订函数。 */
  subscribe(listener: (event: CommitEvent) => void): () => void

  /** 等待此前的写入到达持久层（内存实现为空操作）。 */
  flush(): Promise<void>
}
