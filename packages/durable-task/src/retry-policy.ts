import type { TaskError } from '@pobuddy/protocol'

export interface RetryPolicy {
  readonly maxAttempts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly backoff: 'fixed' | 'exponential'
  /** 只有可重试的错误才重试；不可重试错误直接终结任务。 */
  readonly isRetryable?: (error: TaskError) => boolean
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 5_000,
  backoff: 'exponential',
}

/** 计算第 `attempt` 次失败后的退避毫秒数（attempt 从 1 开始）。 */
export function backoffDelay(policy: RetryPolicy, attempt: number): number {
  const raw =
    policy.backoff === 'fixed' ? policy.baseDelayMs : policy.baseDelayMs * 2 ** Math.max(0, attempt - 1)
  return Math.min(raw, policy.maxDelayMs)
}

export function shouldRetry(policy: RetryPolicy, error: TaskError, attempts: number): boolean {
  if (attempts >= policy.maxAttempts) return false
  if (policy.isRetryable !== undefined) return policy.isRetryable(error)
  return error.retryable
}
