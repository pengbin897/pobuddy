import { PobuddyError, type SessionId, type SessionStore, type WriterId, type WriterLease } from '@pobuddy/protocol'

export interface WithWriterOptions {
  readonly ttlMs?: number
  readonly now?: () => number
  /** 抢不到写权时的重试次数与间隔（默认 5 次 × 50ms）。 */
  readonly retries?: number
  readonly retryDelayMs?: number
}

/**
 * 短暂持有写权执行一次提交。
 *
 * 控制面自身（创建会话、分叉、reset、归档）与内核实例都必须通过写权才能写入，
 * 因此这里统一封装"获取 → 执行 → 释放"。内核长期持有时用自己的租约续约，
 * 不走本函数。
 */
export async function withWriter<T>(
  store: SessionStore,
  sessionId: SessionId,
  owner: WriterId,
  fn: (lease: WriterLease) => Promise<T>,
  options: WithWriterOptions = {},
): Promise<T> {
  const ttlMs = options.ttlMs ?? 30_000
  const now = options.now ?? (() => Date.now())
  const retries = options.retries ?? 5
  const retryDelayMs = options.retryDelayMs ?? 50

  let lease: WriterLease | undefined
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      lease = await store.acquireWriter(sessionId, owner, ttlMs, now())
      break
    } catch (error) {
      lastError = error
      if (!(error instanceof PobuddyError) || !error.retryable) throw error
      await delay(retryDelayMs)
    }
  }
  if (lease === undefined) throw lastError ?? new PobuddyError('STORE_WRITER_HELD', 'writer lease unavailable')

  try {
    return await fn(lease)
  } finally {
    await store.releaseWriter(lease).catch(() => undefined)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
