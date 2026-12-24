import type { CallId, SessionId, Seq, TaskId } from './ids.ts'
import type { JsonValue } from './json.ts'

/**
 * Task：持久化状态机（设计 §3.1）。
 * 每次模型调用（generation）与每次工具执行（tool）都是带检查点的持久任务，
 * 每步推进前写检查点，进程崩溃后从未终结任务续跑。
 */
export type TaskKind = 'generation' | 'tool'

export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface TaskCheckpoint {
  /** 检查点序号（单调递增），同一 task 内用于挑选最新检查点。 */
  readonly revision: number
  /** 检查点数据：由驱动方定义，只要求是无损 JSON。 */
  readonly data: JsonValue
  readonly at: string
}

export interface TaskError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
}

export interface TaskRecord {
  readonly id: TaskId
  readonly sessionId: SessionId
  readonly kind: TaskKind
  readonly status: TaskStatus
  /** 已消耗的尝试次数（崩溃时进行中的请求计为一次失败尝试）。 */
  readonly attempts: number
  readonly maxAttempts: number
  /** 触发该任务时已提交到的会话序号，用于续跑定位。 */
  readonly startedAtSeq: Seq
  readonly callId?: CallId
  readonly tool?: string
  readonly checkpoint?: TaskCheckpoint
  readonly error?: TaskError
  readonly createdAt: string
  readonly updatedAt: string
}

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['succeeded', 'failed', 'cancelled']

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status)
}

/** 提交线内的任务变更：创建或推进。 */
export type TaskMutation =
  | { readonly op: 'create'; readonly task: TaskRecord }
  | {
      readonly op: 'update'
      readonly taskId: TaskId
      readonly patch: {
        readonly status?: TaskStatus
        readonly attempts?: number
        readonly checkpoint?: TaskCheckpoint
        readonly error?: TaskError | null
      }
      readonly at: string
    }

const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['running', 'cancelled', 'failed'],
  running: ['succeeded', 'failed', 'cancelled', 'running'],
  succeeded: [],
  failed: [],
  cancelled: [],
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new Error(`invalid task transition: ${from} -> ${to}`)
  }
}
