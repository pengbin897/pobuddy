import {
  deepFreeze,
  PobuddyError,
  NO_SEQ,
  asEntryId,
  asSeq,
  type CommitEvent,
  type CommitResult,
  type CommitTx,
  type Entry,
  type EntryPage,
  type Epoch,
  type NewEntry,
  type Seq,
  type SessionDocument,
  type SessionId,
  type SessionStore,
  type SessionSummary,
  type TaskCheckpoint,
  type TaskId,
  type TaskRecord,
  type WriterId,
  type WriterLease,
  assertTransition,
} from '@pobuddy/protocol'
import type { JournalRecord, StoreBackend } from './backend.ts'

interface SessionState {
  document: SessionDocument
  entries: Entry[]
  headSeq: number
  /** 已签发过的最大纪元；释放写权后不回退，保证旧纪元永久失效。 */
  lastEpoch: number
  lease: WriterLease | undefined
  tasks: Map<TaskId, TaskRecord>
}

export interface CommitLineOptions {
  /** 注入时钟，便于测试租约过期与崩溃语义。 */
  readonly now?: () => number
}

/**
 * 单提交线实现（设计 §3.1）。
 *
 * 不变量：
 * 1. 只有 `backend.append` 成功之后，内存态才前进、监听者才收到事件——已提交才可见；
 * 2. 同一会话内 seq 严格单调，条目各自占用一个 seq，无条目的提交也占用一个 seq；
 * 3. 写权带纪元：释放或过期后重新获取必然得到更大纪元，旧纪元提交被拒；
 * 4. 提交串行化（内部互斥），并发提交不会交错分配 seq。
 */
export class CommitLineStore implements SessionStore {
  private readonly backend: StoreBackend
  private readonly now: () => number
  private readonly sessions = new Map<SessionId, SessionState>()
  private readonly taskIndex = new Map<TaskId, SessionId>()
  private readonly listeners = new Set<(event: CommitEvent) => void>()
  private tail: Promise<unknown> = Promise.resolve()
  private loaded = false

  constructor(options: CommitLineOptions & { backend: StoreBackend }) {
    this.backend = options.backend
    this.now = options.now ?? (() => Date.now())
  }

  static async open(backend: StoreBackend, options: CommitLineOptions = {}): Promise<CommitLineStore> {
    const store = new CommitLineStore({ backend, ...options })
    await store.load()
    return store
  }

  /** 回放后端日志，重建内存态。必须在任何读写之前完成。 */
  async load(): Promise<void> {
    if (this.loaded) return
    const records = await this.backend.load()
    for (const record of records) this.replay(record)
    this.loaded = true
  }

  async createSession(document: SessionDocument): Promise<void> {
    await this.withLock(async () => {
      if (this.sessions.has(document.sessionId)) {
        throw new PobuddyError('STORE_SESSION_EXISTS', `session ${document.sessionId} already exists`)
      }
      const frozen = deepFreeze(structuredClone(document))
      await this.backend.append([{ t: 'session', document: frozen }])
      this.sessions.set(frozen.sessionId, {
        document: frozen,
        entries: [],
        headSeq: 0,
        lastEpoch: 0,
        lease: undefined,
        tasks: new Map(),
      })
    })
  }

  async acquireWriter(sessionId: SessionId, owner: WriterId, ttlMs: number, now: number): Promise<WriterLease> {
    return this.withLock(async () => {
      const state = this.requireSession(sessionId)
      const current = state.lease
      if (current !== undefined && current.expiresAt > now && current.owner !== owner) {
        throw new PobuddyError('STORE_WRITER_HELD', `session ${sessionId} is owned by another writer`, {
          retryable: true,
          detail: { owner: current.owner, expiresAt: current.expiresAt },
        })
      }
      const epoch = (state.lastEpoch + 1) as Epoch
      const lease: WriterLease = { sessionId, owner, epoch, expiresAt: now + ttlMs }
      await this.backend.append([{ t: 'lease', lease }])
      state.lease = lease
      state.lastEpoch = epoch
      return lease
    })
  }

  async renewWriter(lease: WriterLease, ttlMs: number, now: number): Promise<WriterLease> {
    return this.withLock(async () => {
      const state = this.requireSession(lease.sessionId)
      if (state.lease === undefined || state.lease.epoch !== lease.epoch || state.lease.owner !== lease.owner) {
        throw new PobuddyError('STORE_WRITER_LOST', `write lease for ${lease.sessionId} was taken over`, {
          retryable: false,
        })
      }
      const renewed: WriterLease = { ...lease, expiresAt: now + ttlMs }
      await this.backend.append([{ t: 'lease', lease: renewed }])
      state.lease = renewed
      return renewed
    })
  }

  async releaseWriter(lease: WriterLease): Promise<void> {
    await this.withLock(async () => {
      const state = this.sessions.get(lease.sessionId)
      if (state === undefined) return
      if (state.lease === undefined || state.lease.epoch !== lease.epoch) return
      await this.backend.append([{ t: 'release', sessionId: lease.sessionId, epoch: lease.epoch }])
      state.lease = undefined
    })
  }

  async commit(tx: CommitTx, now: number): Promise<CommitResult> {
    return this.withLock(async () => {
      const state = this.requireSession(tx.sessionId)
      this.assertWriter(state, tx, now)

      const events: CommitEvent[] = []
      const newEntries: Entry[] = []
      const nextTasks: TaskRecord[] = []
      let head = state.headSeq
      const at = new Date(now).toISOString()

      // 1) 条目：每条一个 seq，保证 attach 游标无歧义。
      for (const input of tx.entries ?? []) {
        head += 1
        newEntries.push(this.buildEntry(tx.sessionId, input, asSeq(head), at))
      }

      // 2) 文档 CAS。
      let nextDocument: SessionDocument | undefined
      if (tx.document !== undefined) {
        const current = state.document
        if (tx.document.expectedVersion !== current.version) {
          throw new PobuddyError('STORE_DOCUMENT_VERSION_CONFLICT', `document version conflict on ${tx.sessionId}`, {
            retryable: true,
            detail: { expected: tx.document.expectedVersion, actual: current.version },
          })
        }
        if (tx.document.next.version !== current.version + 1) {
          throw new PobuddyError(
            'STORE_DOCUMENT_VERSION_CONFLICT',
            `document next.version must be ${current.version + 1}, received ${tx.document.next.version}`,
          )
        }
        if (tx.document.next.sessionId !== tx.sessionId) {
          throw new PobuddyError('BAD_REQUEST', 'document.sessionId must match commit sessionId')
        }
        nextDocument = deepFreeze({ ...tx.document.next, updatedAt: at })
      }

      // 3) 任务状态机变更。
      const taskDrafts = new Map<TaskId, TaskRecord>()
      for (const mutation of tx.tasks ?? []) {
        if (mutation.op === 'create') {
          if (state.tasks.has(mutation.task.id) || taskDrafts.has(mutation.task.id)) {
            throw new PobuddyError('TASK_INVALID_TRANSITION', `task ${mutation.task.id} already exists`)
          }
          if (mutation.task.sessionId !== tx.sessionId) {
            throw new PobuddyError('BAD_REQUEST', 'task.sessionId must match commit sessionId')
          }
          taskDrafts.set(mutation.task.id, deepFreeze(structuredClone(mutation.task)))
          continue
        }
        const existing = taskDrafts.get(mutation.taskId) ?? state.tasks.get(mutation.taskId)
        if (existing === undefined) {
          throw new PobuddyError('TASK_NOT_FOUND', `task ${mutation.taskId} not found`)
        }
        const nextStatus = mutation.patch.status ?? existing.status
        if (nextStatus !== existing.status) assertTransition(existing.status, nextStatus)
        const patched: TaskRecord = {
          ...existing,
          ...(mutation.patch.status === undefined ? {} : { status: mutation.patch.status }),
          ...(mutation.patch.attempts === undefined ? {} : { attempts: mutation.patch.attempts }),
          ...(mutation.patch.checkpoint === undefined ? {} : { checkpoint: mutation.patch.checkpoint }),
          updatedAt: at,
        }
        const withError: TaskRecord =
          mutation.patch.error === undefined || mutation.patch.error === null
            ? omitError(patched)
            : { ...patched, error: mutation.patch.error }
        taskDrafts.set(mutation.taskId, deepFreeze(withError))
      }
      nextTasks.push(...taskDrafts.values())

      if (newEntries.length === 0 && nextDocument === undefined && nextTasks.length === 0) {
        return { seq: asSeq(head), events }
      }

      // 无条目的提交也占用一个 seq，使 document/task 事件可按 seq 排序与续传。
      if (newEntries.length === 0) head += 1
      const commitSeq = asSeq(head)

      const record: JournalRecord = {
        t: 'commit',
        sessionId: tx.sessionId,
        seq: commitSeq,
        entries: newEntries,
        ...(nextDocument === undefined ? {} : { document: nextDocument }),
        tasks: nextTasks,
      }

      // 先持久化，再前进内存态与广播：未提交内容永不可见。
      await this.backend.append([record])

      state.entries.push(...newEntries)
      state.headSeq = head
      if (nextDocument !== undefined) state.document = nextDocument
      for (const task of nextTasks) {
        state.tasks.set(task.id, task)
        this.taskIndex.set(task.id, task.sessionId)
      }

      if (newEntries.length > 0) {
        events.push({ kind: 'entries', sessionId: tx.sessionId, seq: commitSeq, entries: newEntries })
      }
      if (nextDocument !== undefined) {
        events.push({ kind: 'document', sessionId: tx.sessionId, seq: commitSeq, document: nextDocument })
      }
      for (const task of nextTasks) {
        events.push({ kind: 'task', sessionId: tx.sessionId, seq: commitSeq, task })
      }
      this.emit(events)
      return { seq: commitSeq, events }
    })
  }

  async readEntries(sessionId: SessionId, sinceSeq: Seq, limit: number): Promise<EntryPage> {
    const state = this.requireSession(sessionId)
    const windowed = state.entries.filter((entry) => entry.seq > sinceSeq)
    const page = limit > 0 ? windowed.slice(0, limit) : []
    return {
      sessionId,
      entries: page,
      truncated: windowed.length > page.length,
      headSeq: asSeq(state.headSeq),
    }
  }

  async readDocument(sessionId: SessionId): Promise<SessionDocument> {
    return this.requireSession(sessionId).document
  }

  async readSummary(sessionId: SessionId): Promise<SessionSummary> {
    const state = this.requireSession(sessionId)
    return { sessionId, headSeq: asSeq(state.headSeq), document: state.document }
  }

  async listSessions(): Promise<readonly SessionSummary[]> {
    return [...this.sessions.values()].map((state) => ({
      sessionId: state.document.sessionId,
      headSeq: asSeq(state.headSeq),
      document: state.document,
    }))
  }

  async putTaskCheckpoint(taskId: TaskId, checkpoint: TaskCheckpoint): Promise<void> {
    await this.withLock(async () => {
      const task = this.findTask(taskId)
      if (task === undefined) throw new PobuddyError('TASK_NOT_FOUND', `task ${taskId} not found`)
      const current = task.checkpoint
      if (current !== undefined && checkpoint.revision <= current.revision) return
      const next: TaskRecord = { ...task, checkpoint, updatedAt: checkpoint.at }
      await this.backend.append([{ t: 'checkpoint', taskId, checkpoint }])
      const state = this.sessions.get(task.sessionId)
      if (state !== undefined) state.tasks.set(taskId, next)
    })
  }

  async readTask(taskId: TaskId): Promise<TaskRecord | undefined> {
    return this.findTask(taskId)
  }

  async scanPendingTasks(sessionId?: SessionId): Promise<readonly TaskRecord[]> {
    const out: TaskRecord[] = []
    for (const state of this.sessions.values()) {
      if (sessionId !== undefined && state.document.sessionId !== sessionId) continue
      for (const task of state.tasks.values()) {
        if (task.status === 'pending' || task.status === 'running') out.push(task)
      }
    }
    return out
  }

  subscribe(listener: (event: CommitEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async flush(): Promise<void> {
    await this.backend.flush()
  }

  async close(): Promise<void> {
    await this.backend.close()
  }

  /** 当前是否持有有效写权（测试与接管逻辑使用）。 */
  currentLease(sessionId: SessionId): WriterLease | undefined {
    return this.sessions.get(sessionId)?.lease
  }

  headSeq(sessionId: SessionId): Seq {
    return asSeq(this.requireSession(sessionId).headSeq)
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private assertWriter(state: SessionState, tx: CommitTx, now: number): void {
    const lease = state.lease
    if (lease === undefined) {
      throw new PobuddyError('STORE_WRITER_LOST', `session ${tx.sessionId} has no active writer`, { retryable: true })
    }
    if (lease.epoch !== tx.epoch) {
      throw new PobuddyError('STORE_STALE_EPOCH', `stale epoch ${tx.epoch} for ${tx.sessionId}`, {
        retryable: false,
        detail: { current: lease.epoch, received: tx.epoch },
      })
    }
    if (lease.expiresAt <= now) {
      throw new PobuddyError('STORE_WRITER_LOST', `write lease for ${tx.sessionId} expired`, { retryable: true })
    }
  }

  private buildEntry(sessionId: SessionId, input: NewEntry, seq: Seq, at: string): Entry {
    return deepFreeze({
      id: asEntryId(`${sessionId}#${seq}`),
      sessionId,
      seq,
      type: input.type,
      at,
      data: structuredClone(input.data),
    })
  }

  private requireSession(sessionId: SessionId): SessionState {
    const state = this.sessions.get(sessionId)
    if (state === undefined) {
      throw new PobuddyError('STORE_SESSION_NOT_FOUND', `session ${sessionId} not found`)
    }
    return state
  }

  private findTask(taskId: TaskId): TaskRecord | undefined {
    const sessionId = this.taskIndex.get(taskId)
    if (sessionId === undefined) return undefined
    return this.sessions.get(sessionId)?.tasks.get(taskId)
  }

  private emit(events: readonly CommitEvent[]): void {
    for (const event of events) {
      for (const listener of [...this.listeners]) {
        try {
          listener(event)
        } catch {
          // 监听者失败不影响已提交事实，也不影响其他监听者。
        }
      }
    }
  }

  private replay(record: JournalRecord): void {
    switch (record.t) {
      case 'session': {
        const document = deepFreeze(structuredClone(record.document))
        this.sessions.set(document.sessionId, {
          document,
          entries: [],
          headSeq: 0,
          lastEpoch: 0,
          lease: undefined,
          tasks: new Map(),
        })
        return
      }
      case 'commit': {
        const state = this.sessions.get(record.sessionId)
        if (state === undefined) return
        state.entries.push(...record.entries)
        state.headSeq = record.seq
        if (record.document !== undefined) state.document = record.document
        for (const task of record.tasks) {
          state.tasks.set(task.id, task)
          this.taskIndex.set(task.id, task.sessionId)
        }
        return
      }
      case 'lease': {
        const state = this.sessions.get(record.lease.sessionId)
        if (state === undefined) return
        state.lease = record.lease
        state.lastEpoch = Math.max(state.lastEpoch, record.lease.epoch)
        return
      }
      case 'release': {
        const state = this.sessions.get(record.sessionId)
        if (state === undefined) return
        if (state.lease !== undefined && state.lease.epoch === record.epoch) state.lease = undefined
        return
      }
      case 'checkpoint': {
        const task = this.findTask(record.taskId)
        if (task === undefined) return
        const current = task.checkpoint
        if (current !== undefined && record.checkpoint.revision <= current.revision) return
        const state = this.sessions.get(task.sessionId)
        state?.tasks.set(record.taskId, { ...task, checkpoint: record.checkpoint, updatedAt: record.checkpoint.at })
        return
      }
      default:
        return
    }
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

function omitError(task: TaskRecord): TaskRecord {
  if (task.error === undefined) return task
  const { error: _error, ...rest } = task
  return rest
}

export { NO_SEQ }
