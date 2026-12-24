/**
 * 用户级速率限制（令牌桶）。超限行为是显式拒绝（`GATEWAY_RATE_LIMITED`），
 * 不做静默降速——内核与客户端能观察到拒绝。
 */
export interface RateLimitOptions {
  readonly capacity: number
  readonly refillPerSecond: number
  readonly now?: () => number
}

interface Bucket {
  tokens: number
  updatedAt: number
}

export class TokenBucketRateLimiter {
  private readonly capacity: number
  private readonly refillPerSecond: number
  private readonly now: () => number
  private readonly buckets = new Map<string, Bucket>()

  constructor(options: RateLimitOptions) {
    this.capacity = options.capacity
    this.refillPerSecond = options.refillPerSecond
    this.now = options.now ?? (() => Date.now())
  }

  /** 尝试消耗 1 个令牌；返回是否放行与建议等待毫秒数。 */
  tryAcquire(subject: string): { allowed: boolean; retryAfterMs: number } {
    const now = this.now()
    const bucket = this.buckets.get(subject) ?? { tokens: this.capacity, updatedAt: now }
    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSeconds * this.refillPerSecond)
    bucket.updatedAt = now

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      this.buckets.set(subject, bucket)
      return { allowed: true, retryAfterMs: 0 }
    }
    this.buckets.set(subject, bucket)
    const missing = 1 - bucket.tokens
    return { allowed: false, retryAfterMs: Math.ceil((missing / this.refillPerSecond) * 1000) }
  }
}
