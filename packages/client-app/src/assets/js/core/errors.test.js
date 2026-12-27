import { describe, expect, it } from 'vitest'
import { describeError, isAuthError, isModelError, normalizeError } from './errors.js'

describe('端侧错误归一化', () => {
  it('429 配额错误读取 retryAfterSeconds 且不描述为上下文溢出', () => {
    const described = describeError({
      code: 'QUOTA_EXCEEDED',
      message: '配额拒绝：member',
      detail: { decision: { retryAfterSeconds: 42 } },
    })
    expect(described.title).toBe('配额已用尽')
    expect(described.retryAfterSeconds).toBe(42)
    expect(described.retryAfterText).toBe('42 秒')
    expect(described.message).not.toContain('上下文')
  })

  it('422 上下文错误展示估算、窗口与预留输出', () => {
    const described = describeError({
      code: 'MODEL_CONTEXT_EXCEEDED',
      detail: { estimatedInputTokens: 7000, contextWindow: 8192, reservedOutputTokens: 2048 },
    })
    expect(described.title).toBe('输入超出模型窗口')
    expect(described.detail).toContain('7k tokens')
    expect(described.detail).toContain('8K')
    expect(described.detail).toContain('2k')
    expect(described.message).not.toContain('配额')
  })

  it('上游失败不泄露原始 message、密钥或内部地址', () => {
    const described = describeError({
      code: 'GATEWAY_UPSTREAM_FAILED',
      message: 'connect ECONNREFUSED http://10.0.0.1 with sk-secret',
    })
    expect(described.title).toBe('模型服务暂不可用')
    expect(JSON.stringify(described)).not.toContain('sk-secret')
    expect(JSON.stringify(described)).not.toContain('10.0.0.1')
  })

  it('上游模型 ID 无效单独提示，不与「服务不可用」混淆，也不泄露原始 message', () => {
    const described = describeError({
      code: 'PROVIDER_MODEL_NOT_FOUND',
      message: 'upstream DeepSeek responded 400: The supported API model names are deepseek-flash, sk-secret',
    })
    expect(described.title).toBe('上游模型 ID 配置有误')
    expect(described.title + described.message + described.action).not.toContain('暂不可用')
    expect(described.action).toContain('API 模型 ID')
    expect(JSON.stringify(described)).not.toContain('sk-secret')
    expect(isModelError('PROVIDER_MODEL_NOT_FOUND')).toBe(true)
  })

  it('无权限与不存在使用统一文案', () => {
    expect(describeError({ code: 'ATTACH_FORBIDDEN' }).title).toBe('会话不存在或无权访问')
    expect(describeError({ code: 'STORE_SESSION_NOT_FOUND' }).title).toBe('会话不存在或无权访问')
    expect(isAuthError('ATTACH_FORBIDDEN')).toBe(true)
    expect(isModelError('MODEL_DISABLED')).toBe(true)
    expect(isModelError('QUOTA_EXCEEDED')).toBe(false)
  })

  it('保留 HTTP 状态与 retry-after 头', () => {
    const error = normalizeError({ code: 'GATEWAY_RATE_LIMITED', status: 429, retryAfterSeconds: 5, retryable: true })
    expect(error.status).toBe(429)
    expect(error.retryAfterSeconds).toBe(5)
    expect(error.retryable).toBe(true)
  })
})
