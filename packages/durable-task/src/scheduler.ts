import {
  PobuddyError,
  asSeq,
  isTerminal,
  type JsonValue,
  type SessionId,
  type SessionStore,
  type TaskCheckpoint,
  type TaskError,
  type TaskId,
  type TaskKind,
  type TaskRecord,
  type WriterLease,
} from '@pobuddy/protocol'
import { DEFAULT_RETRY_POLICY, backoffDelay, shouldRetry, type RetryPolicy } from './retry-policy.ts'

export interface TaskRunContext {
  readonly task: TaskRecord
  readonly signal: AbortSignal
  /** 最近一次已落盘检查点的数据（续跑时非空）。 */
  readonly checkpoint: JsonValue | undefined
  /** 推进检查点：立即落盘，崩溃后从这里续跑。 */
  saveCheckpoint(data: JsonValue): Promise<void>
}

export interface TaskExecutor {
  readonly kind: TaskKind
  /** 执行或从检查点续跑。抛出的错误会被规范化为 `TaskError`。 */
  run(context: TaskRunContext): Promise<void>
}

/** 提供写权租约：任务推进必须持有会话写权。 */
export interface LeaseProvider {
  leaseFor(sessionId: SessionId): Promise<WriterLease>
}

export interface SchedulerOptions {
  readonly now?: () => number
  readonly retry?: RetryPolicy
  /** 测试注入：失败后的等待实现（默认真实 sleep）。 */
  readonly sleep?: (ms: number) => Promise<void>
}

/**
 * Durable Task Scheduler（设计 §3.1 第 4 条 / 任务 1.2）。
 *
 * 语义：
 * - 每次任务推进前写检查点，推进本身也是一次提交；
 * - 崩溃后发现 `running` 任务 → 计为一次失败尝试后重试；
 * - 尝试次数耗尽或错误不可重试 → 终结任务并记录原因；
 * - 终态任务不再被调度（幂等）。
 */
export class DurableTaskScheduler {
  private readonly store: SessionStore
  private readonly leases: LeaseProvider
  private readonly now: () => number
  private readonly retry: RetryPolicy
  private readonly sleep: (ms: number) => Promise<void>
  private readonly executors = new Map<TaskKind, TaskExecutor>()
  private readonly inflight = new Map<TaskId, Promise<TaskRecord>>()

  constructor(store: SessionStore, leases: LeaseProvider, options: SchedulerOptions = {}) {
    this.store = store
    this.leases = leases
    this.now = options.now ?? (() => Date.now())
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  register(executor: TaskExecutor): void {
    this.executors.set(executor.kind, executor)
  }

  /** 创建并立即执行一个任务。 */
  async start(
    input: {
      readonly id: TaskId
      readonly sessionId: SessionId
      readonly kind: TaskKind
      readonly callId?: TaskRecord['callId']
      readonly tool?: string
      readonly maxAttempts?: number
    },
    signal: AbortSignal = new AbortController().signal,
  ): Promise<TaskRecord> {
    const lease = await this.leases.leaseFor(input.sessionId)
    const head = (await this.store.readSummary(input.sessionId)).headSeq
    const at = new Date(this.now()).toISOString()
    const task: TaskRecord = {
      id: input.id,
      sessionId: input.sessionId,
      kind: input.kind,
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? this.retry.maxAttempts,
      startedAtSeq: asSeq(head),
      createdAt: at,
      updatedAt: at,
      ...(input.callId === undefined ? {} : { callId: input.callId }),
      ...(input.tool === undefined ? {} : { tool: input.tool }),
    }
    await this.store.commit({ sessionId: input.sessionId, epoch: lease.epoch, tasks: [{ op: 'create', task }] }, this.now())
    return this.run(task.id, signal)
  }

  /** 执行到终态（含重试）。同一任务并发调用共享同一个 in-flight promise。 */
  async run(taskId: TaskId, signal: AbortSignal = new AbortController().signal): Promise<TaskRecord> {
    const existing = this.inflight.get(taskId)
    if (existing !== undefined) return existing
    const run = this.runInner(taskId, signal).finally(() => {
      this.inflight.delete(taskId)
    })
    this.inflight.set(taskId, run)
    return run
  }

  /**
   * 启动扫描：续跑所有未终结任务。进程重启后调用。
   * `running` 视为崩溃遗留 —— 计一次失败尝试。
   */
  async resumePending(sessionId?: SessionId): Promise<readonly TaskRecord[]> {
    const pending = await this.store.scanPendingTasks(sessionId)
    const results: TaskRecord[] = []
    for (const task of pending) {
      results.push(await this.run(task.id))
    }
    return results
  }

  private async runInner(taskId: TaskId, signal: AbortSignal): Promise<TaskRecord> {
    let task: TaskRecord = await this.requireTask(taskId)
    if (isTerminal(task.status)) return task

    const executor = this.executors.get(task.kind)
    if (executor === undefined) {
      throw new PobuddyError('NOT_IMPLEMENTED', `no executor registered for task kind ${task.kind}`)
    }

    // 崩溃遗留的 running 任务：先计一次失败尝试。
    if (task.status === 'running') {
      task = await this.bumpAttempts(task)
      if (task.attempts >= task.maxAttempts) {
        return this.finalize(task, 'failed', {
          code: 'TASK_ATTEMPTS_EXHAUSTED',
          message: `task ${taskId} exhausted ${task.attempts} attempts after crash`,
          retryable: false,
        })
      }
    }

    for (;;) {
      if (signal.aborted) {
        return this.finalize(task, 'cancelled', { code: 'EXEC_CANCELLED', message: 'cancelled', retryable: false })
      }

      task = await this.markRunning(task)
      try {
        await executor.run({
          task,
          signal,
          checkpoint: task.checkpoint?.data,
          saveCheckpoint: async (data) => {
            const revision = (task.checkpoint?.revision ?? 0) + 1
            const checkpoint: TaskCheckpoint = { revision, data, at: new Date(this.now()).toISOString() }
            await this.store.putTaskCheckpoint(task.id, checkpoint)
            task = { ...task, checkpoint, updatedAt: checkpoint.at }
          },
        })
        return this.finalize(task, 'succeeded', undefined)
      } catch (error) {
        if (signal.aborted) {
          return this.finalize(task, 'cancelled', { code: 'EXEC_CANCELLED', message: 'cancelled', retryable: false })
        }
        const taskError = normalizeError(error)
        if (!shouldRetry(this.retry, taskError, task.attempts)) {
          return this.finalize(task, 'failed', taskError)
        }
        await this.sleep(backoffDelay(this.retry, task.attempts))
        task = await this.bumpAttempts(task)
      }
    }
  }

  private async markRunning(task: TaskRecord): Promise<TaskRecord> {
    const lease = await this.leases.leaseFor(task.sessionId)
    const attempts = task.status === 'running' ? task.attempts : task.attempts + 1
    await this.store.commit(
      {
        sessionId: task.sessionId,
        epoch: lease.epoch,
        tasks: [{ op: 'update', taskId: task.id, patch: { status: 'running', attempts }, at: new Date(this.now()).toISOString() }],
      },
      this.now(),
    )
    return this.requireTask(task.id)
  }

  private async bumpAttempts(task: TaskRecord): Promise<TaskRecord> {
    const lease = await this.leases.leaseFor(task.sessionId)
    await this.store.commit(
      {
        sessionId: task.sessionId,
        epoch: lease.epoch,
        tasks: [
          {
            op: 'update',
            taskId: task.id,
            patch: { status: 'running', attempts: task.attempts + 1 },
            at: new Date(this.now()).toISOString(),
          },
        ],
      },
      this.now(),
    )
    return this.requireTask(task.id)
  }

  private async finalize(task: TaskRecord, status: 'succeeded' | 'failed' | 'cancelled', error: TaskError | undefined): Promise<TaskRecord> {
    const lease = await this.leases.leaseFor(task.sessionId)
    await this.store.commit(
      {
        sessionId: task.sessionId,
        epoch: lease.epoch,
        tasks: [
          {
            op: 'update',
            taskId: task.id,
            patch: { status, ...(error === undefined ? {} : { error }) },
            at: new Date(this.now()).toISOString(),
          },
        ],
      },
      this.now(),
    )
    return this.requireTask(task.id)
  }

  private async requireTask(taskId: TaskId): Promise<TaskRecord> {
    const task = await this.store.readTask(taskId)
    if (task === undefined) throw new PobuddyError('TASK_NOT_FOUND', `task ${taskId} not found`)
    return task
  }
}

export function normalizeError(error: unknown): TaskError {
  if (error instanceof PobuddyError) {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  if (error instanceof Error) {
    return { code: 'KERNEL_AGENT_FAILED', message: error.message, retryable: false }
  }
  return { code: 'KERNEL_AGENT_FAILED', message: String(error), retryable: false }
}
