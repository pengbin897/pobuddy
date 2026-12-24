import type { QuotaPolicy } from './types.ts'

export interface QuotaCheckInput {
  readonly memberId: string
  readonly sessionId: string
  readonly model: string
  /** 计划消耗的 token 数。 */
  readonly tokens: number
  /** 当前并发（用于并发上限判定）。 */
  readonly concurrency?: number
}

export interface QuotaDecision {
  readonly allowed: boolean
  readonly decision: 'allow' | 'reject-429' | 'queue'
  readonly policyId: string | null
  readonly reason: string
  readonly remainingTokens: number
  readonly retryAfterSeconds: number
}

interface Bucket {
  windowStartedAt: number
  tokensInWindow: number
  dayStartedAt: number
  tokensToday: number
  requests: number
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/**
 * 配额判定（功能清单 §6）：org → member → model → session，越具体越优先。
 * 未配置配额时默认放行；`reject-429` 明确返回 429，不伪装成上下文溢出。
 */
export class QuotaGovernor {
  private readonly buckets = new Map<string, Bucket>()
  private readonly clock: () => number

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock
  }

  check(policies: readonly QuotaPolicy[], input: QuotaCheckInput, commit: boolean): QuotaDecision {
    const policy = selectPolicy(policies, input)
    if (policy === undefined) {
      return {
        allowed: true,
        decision: 'allow',
        policyId: null,
        reason: '未配置适用配额（默认放行）',
        remainingTokens: Number.POSITIVE_INFINITY,
        retryAfterSeconds: 0,
      }
    }

    const now = this.clock()
    const key = `${policy.scope}:${policy.subject}`
    const bucket = this.roll(this.buckets.get(key), now, policy)

    if ((input.concurrency ?? 0) >= policy.concurrency) {
      return this.exceeded(policy, bucket, `并发上限 ${policy.concurrency} 已占满`, commit, key, input.tokens, now)
    }
    if (bucket.requests >= policy.requestsPerSecond * 60) {
      return this.exceeded(policy, bucket, '每分钟请求数超过配额', commit, key, input.tokens, now)
    }
    if (bucket.tokensInWindow + input.tokens > policy.tokensPerMinute) {
      return this.exceeded(policy, bucket, `每分钟 token 配额 ${policy.tokensPerMinute} 不足`, commit, key, input.tokens, now)
    }
    if (bucket.tokensToday + input.tokens > policy.tokensPerDay) {
      return this.exceeded(policy, bucket, `每日 token 配额 ${policy.tokensPerDay} 不足`, commit, key, input.tokens, now)
    }

    if (commit) {
      bucket.tokensInWindow += input.tokens
      bucket.tokensToday += input.tokens
      bucket.requests += 1
      this.buckets.set(key, bucket)
    }
    return {
      allowed: true,
      decision: 'allow',
      policyId: policy.id,
      reason: '配额充足',
      remainingTokens: Math.max(0, policy.tokensPerMinute - bucket.tokensInWindow),
      retryAfterSeconds: 0,
    }
  }

  snapshot(policies: readonly QuotaPolicy[]): {
    policyId: string
    scope: string
    subject: string
    tokensInWindow: number
    tokensToday: number
    requests: number
    utilization: number
    onExceed: string
  }[] {
    const now = this.clock()
    return policies.map((policy) => {
      const bucket = this.roll(this.buckets.get(`${policy.scope}:${policy.subject}`), now, policy)
      return {
        policyId: policy.id,
        scope: policy.scope,
        subject: policy.subject,
        tokensInWindow: bucket.tokensInWindow,
        tokensToday: bucket.tokensToday,
        requests: bucket.requests,
        utilization:
          policy.tokensPerDay === 0 ? 0 : Math.min(1, bucket.tokensToday / policy.tokensPerDay),
        onExceed: policy.onExceed,
      }
    })
  }

  private exceeded(
    policy: QuotaPolicy,
    bucket: Bucket,
    reason: string,
    commit: boolean,
    key: string,
    tokens: number,
    now: number,
  ): QuotaDecision {
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.windowStartedAt + MINUTE - now) / 1000))
    if (commit) {
      bucket.requests += 1
      this.buckets.set(key, bucket)
    }
    return {
      allowed: false,
      decision: policy.onExceed === 'queue' ? 'queue' : 'reject-429',
      policyId: policy.id,
      reason,
      remainingTokens: Math.max(0, policy.tokensPerMinute - bucket.tokensInWindow - tokens),
      retryAfterSeconds,
    }
  }

  private roll(existing: Bucket | undefined, now: number, policy: QuotaPolicy): Bucket {
    const bucket: Bucket = existing ?? {
      windowStartedAt: now,
      tokensInWindow: 0,
      dayStartedAt: now,
      tokensToday: 0,
      requests: 0,
    }
    if (now - bucket.windowStartedAt >= MINUTE) {
      bucket.windowStartedAt = now
      bucket.tokensInWindow = 0
      bucket.requests = 0
    }
    if (now - bucket.dayStartedAt >= DAY) {
      bucket.dayStartedAt = now
      bucket.tokensToday = 0
    }
    return bucket
  }
}

function selectPolicy(policies: readonly QuotaPolicy[], input: QuotaCheckInput): QuotaPolicy | undefined {
  const matches = (scope: QuotaPolicy['scope'], subject: string): QuotaPolicy | undefined =>
    policies.find((policy) => policy.scope === scope && policy.subject === subject)
  return (
    matches('session', input.sessionId) ??
    matches('member', input.memberId) ??
    matches('model', input.model) ??
    matches('org', '*') ??
    policies.find((policy) => policy.scope === 'org')
  )
}
