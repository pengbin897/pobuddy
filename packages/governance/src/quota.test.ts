import { describe, expect, it } from 'vitest'
import { QuotaGovernor, selectQuotaPolicy } from './quota.ts'
import type { QuotaPolicy } from './types.ts'

function policy(overrides: Partial<QuotaPolicy> & Pick<QuotaPolicy, 'scope' | 'subject'>): QuotaPolicy {
  return {
    id: `${overrides.scope}-${overrides.subject}`,
    tokensPerMinute: 60_000,
    tokensPerDay: 1_000_000,
    concurrency: 8,
    requestsPerSecond: 5,
    onExceed: 'reject-429',
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

const INPUT = { memberId: 'u-chen', sessionId: 'sess-1', model: 'prov/model', tokens: 1 }

describe('QuotaGovernor（四维配额，X2/T8）', () => {
  it('优先级：session > member > model > org', () => {
    const policies = [
      policy({ scope: 'org', subject: '*' }),
      policy({ scope: 'model', subject: 'prov/model' }),
      policy({ scope: 'member', subject: 'u-chen' }),
      policy({ scope: 'session', subject: 'sess-1' }),
    ]
    expect(selectQuotaPolicy(policies, INPUT)?.scope).toBe('session')
    expect(selectQuotaPolicy(policies, { ...INPUT, sessionId: 'sess-2' })?.scope).toBe('member')
    expect(selectQuotaPolicy(policies, { ...INPUT, sessionId: 'sess-2', memberId: 'u-he' })?.scope).toBe('model')
    expect(selectQuotaPolicy(policies, { ...INPUT, sessionId: 'sess-2', memberId: 'u-he', model: 'x' })?.scope).toBe(
      'org',
    )
  })

  it('token 超限始终 reject-429；排队只适用于并发', () => {
    const governor = new QuotaGovernor(() => 0)
    const policies = [
      policy({ scope: 'member', subject: 'u-chen', tokensPerMinute: 10, onExceed: 'queue', concurrency: 1 }),
    ]
    const tokens = governor.check(policies, { ...INPUT, tokens: 11 }, false)
    expect(tokens).toMatchObject({
      allowed: false,
      decision: 'reject-429',
      dimension: 'tokens-per-minute',
    })
    expect(tokens.retryAfterSeconds).toBe(60)
    expect(tokens.reason).toContain('上限 10 tokens/分')

    const concurrency = governor.check(policies, { ...INPUT, tokens: 1, concurrency: 1 }, false)
    expect(concurrency).toMatchObject({ allowed: false, decision: 'queue', dimension: 'concurrency' })
  })

  it('每日配额超限按日窗口给出重试时间', () => {
    const governor = new QuotaGovernor(() => 0)
    const policies = [policy({ scope: 'org', subject: '*', tokensPerDay: 10 })]
    const decision = governor.check(policies, { ...INPUT, tokens: 11 }, false)
    expect(decision).toMatchObject({ allowed: false, dimension: 'tokens-per-day' })
    expect(decision.reason).toContain('上限 10 tokens/日')
    expect(decision.retryAfterSeconds).toBe(86_400)
  })

  it('预检占用 + 结算差额：按实际用量修正，且不下穿 0', () => {
    const governor = new QuotaGovernor(() => 0)
    const policies = [policy({ scope: 'session', subject: 'sess-1', tokensPerMinute: 100 })]

    expect(governor.check(policies, { ...INPUT, tokens: 40 }, true).allowed).toBe(true)
    // 实际用量 100：差额 +60
    governor.adjust(policies, INPUT, 60)
    expect(governor.check(policies, { ...INPUT, tokens: 1 }, false)).toMatchObject({
      allowed: false,
      dimension: 'tokens-per-minute',
    })

    const refunded = new QuotaGovernor(() => 0)
    expect(refunded.check(policies, { ...INPUT, tokens: 40 }, true).allowed).toBe(true)
    refunded.adjust(policies, INPUT, -1_000)
    expect(refunded.check(policies, { ...INPUT, tokens: 100 }, false).allowed).toBe(true)
  })

  it('未配置配额默认放行；调整不产生负用量', () => {
    const governor = new QuotaGovernor(() => 0)
    expect(governor.check([], INPUT, true)).toMatchObject({ allowed: true, policyId: null, dimension: null })
    const policies = [policy({ scope: 'org', subject: '*' })]
    expect(governor.check(policies, { ...INPUT, tokens: 10 }, true).allowed).toBe(true)
    governor.adjust(policies, INPUT, -50)
    const usage = governor.snapshot(policies)[0]
    expect(usage?.tokensInWindow).toBe(0)
    expect(usage?.tokensToday).toBe(0)
  })
})
