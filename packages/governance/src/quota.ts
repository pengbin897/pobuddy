import type { QuotaPolicy } from './types.ts'

export type { QuotaPolicy } from './types.ts'

export interface QuotaCheckInput {
  readonly memberId: string
  readonly sessionId: string
  readonly model: string
  /** 计划消耗的 token 数。 */
  readonly tokens: number
  /** 当前并发（用于并发上限判定）。 */
  readonly concurrency?: number
}

/** 命中的配额维度；`queue` 只允许出现在并发维度（token 超限始终拒绝）。 */
export type QuotaDimension = 'concurrency' | 'requests' | 'tokens-per-minute' | 'tokens-per-day'

export interface QuotaDecision {
  readonly allowed: boolean
  readonly decision: 'allow' | 'reject-429' | 'queue'
  readonly policyId: string | null
  readonly reason: string
  readonly remainingTokens: number
  readonly retryAfterSeconds: number
  /** 拒绝/排队命中的维度；放行或未配置配额时为 null。 */
  readonly dimension: QuotaDimension | null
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
    const policy = selectQuotaPolicy(policies, input)
    if (policy === undefined) {
      return {
        allowed: true,
        decision: 'allow',
        policyId: null,
        reason: '未配置适用配额（默认放行）',
        remainingTokens: Number.POSITIVE_INFINITY,
        retryAfterSeconds: 0,
        dimension: null,
      }
    }

    const now = this.clock()
    const key = `${policy.scope}:${policy.subject}`
    const bucket = this.roll(this.buckets.get(key), now, policy)

    if ((input.concurrency ?? 0) >= policy.concurrency) {
      return this.exceeded(
        policy,
        bucket,
        'concurrency',
        `并发上限 ${policy.concurrency} 已占满`,
        commit,
        key,
        input.tokens,
        now,
      )
    }
    if (bucket.requests >= policy.requestsPerSecond * 60) {
      return this.exceeded(
        policy,
        bucket,
        'requests',
        `每分钟请求数超过配额（上限 ${formatLimit(policy.requestsPerSecond * 60)} 次/分）`,
        commit,
        key,
        input.tokens,
        now,
      )
    }
    if (bucket.tokensInWindow + input.tokens > policy.tokensPerMinute) {
      return this.exceeded(
        policy,
        bucket,
        'tokens-per-minute',
        `每分钟 token 配额不足（上限 ${formatLimit(policy.tokensPerMinute)} tokens/分）`,
        commit,
        key,
        input.tokens,
        now,
      )
    }
    if (bucket.tokensToday + input.tokens > policy.tokensPerDay) {
      return this.exceeded(
        policy,
        bucket,
        'tokens-per-day',
        `每日 token 配额不足（上限 ${formatLimit(policy.tokensPerDay)} tokens/日）`,
        commit,
        key,
        input.tokens,
        now,
      )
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
      dimension: null,
    }
  }

  /**
   * 结算实际用量（T8）：预检时按估算值计入，请求结束后按上游 usage 修正差额。
   * 差额为负时回退预占，计数器不出现负值；未配置配额时忽略。
   */
  adjust(policies: readonly QuotaPolicy[], input: QuotaCheckInput, deltaTokens: number): void {
    if (!Number.isFinite(deltaTokens) || deltaTokens === 0) return
    const policy = selectQuotaPolicy(policies, input)
    if (policy === undefined) return
    const now = this.clock()
    const key = `${policy.scope}:${policy.subject}`
    const bucket = this.roll(this.buckets.get(key), now, policy)
    bucket.tokensInWindow = Math.max(0, bucket.tokensInWindow + deltaTokens)
    bucket.tokensToday = Math.max(0, bucket.tokensToday + deltaTokens)
    this.buckets.set(key, bucket)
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
    dimension: QuotaDimension,
    reason: string,
    commit: boolean,
    key: string,
    tokens: number,
    now: number,
  ): QuotaDecision {
    // 重试时间跟随命中维度：每日配额要等日窗口重置，其余维度等分钟窗口。
    const retryAfterSeconds =
      dimension === 'tokens-per-day'
        ? Math.max(1, Math.ceil((bucket.dayStartedAt + DAY - now) / 1000))
        : Math.max(1, Math.ceil((bucket.windowStartedAt + MINUTE - now) / 1000))
    if (commit) {
      bucket.requests += 1
      this.buckets.set(key, bucket)
    }
    return {
      allowed: false,
      // 排队只适用于并发维度；token 预算超限始终拒绝。
      decision: policy.onExceed === 'queue' && dimension === 'concurrency' ? 'queue' : 'reject-429',
      policyId: policy.id,
      reason,
      remainingTokens: Math.max(0, policy.tokensPerMinute - bucket.tokensInWindow - tokens),
      retryAfterSeconds,
      dimension,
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

/**
 * 选出本次请求适用的策略：session > member > model > org。
 * 网关结算（`adjust`）与并发计数需要与 `check` 命中的同一条策略对齐，因此单独导出。
 */
export function selectQuotaPolicy(policies: readonly QuotaPolicy[], input: QuotaCheckInput): QuotaPolicy | undefined {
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

/** 限额写进用户可见提示，千分位便于核对数量级。 */
function formatLimit(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
