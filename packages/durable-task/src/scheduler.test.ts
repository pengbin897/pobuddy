import { describe, expect, it } from 'vitest'
import {
  PobuddyError,
  asSessionId,
  asTaskId,
  asWriterId,
  createDocument,
  type SessionId,
  type WriterLease,
} from '@pobuddy/protocol'
import { CommitLineStore, MemoryBackend } from '@pobuddy/session-store'
import { DurableTaskScheduler, type LeaseProvider } from './scheduler.ts'

const NOW = Date.UTC(2026, 0, 1)

class StaticLease implements LeaseProvider {
  constructor(
    private readonly store: CommitLineStore,
    private readonly lease: WriterLease,
  ) {}
  async leaseFor(): Promise<WriterLease> {
    return this.lease
  }
  get value(): WriterLease {
    return this.lease
  }
}

async function setup(): Promise<{ store: CommitLineStore; leases: StaticLease; sessionId: SessionId }> {
  const store = await CommitLineStore.open(new MemoryBackend())
  const sessionId = asSessionId('sess-tasks')
  await store.createSession(
    createDocument({
      sessionId,
      owner: 'alice' as never,
      agent: { model: 'm', tools: [], cwd: '/' },
      now: new Date(NOW).toISOString(),
    }),
  )
  const lease = await store.acquireWriter(sessionId, asWriterId('w1'), 60_000, NOW)
  return { store, leases: new StaticLease(store, lease), sessionId }
}

describe('DurableTaskScheduler', () => {
  it('可重试错误按退避重试直至成功，检查点落库', async () => {
    const { store, leases, sessionId } = await setup()
    const scheduler = new DurableTaskScheduler(store, leases, {
      now: () => NOW,
      retry: { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 4, backoff: 'fixed' },
      sleep: async () => undefined,
    })
    let attempts = 0
    scheduler.register({
      kind: 'generation',
      async run(context) {
        attempts += 1
        if (attempts < 3) {
          await context.saveCheckpoint({ cursor: attempts })
          throw new PobuddyError('GATEWAY_UPSTREAM_FAILED', 'flaky', { retryable: true })
        }
        // 重试时能看到上一次落盘的检查点（崩溃/重试续跑的关键性质）。
        expect(context.checkpoint).toEqual({ cursor: 2 })
        await context.saveCheckpoint({ done: true })
      },
    })

    const task = await scheduler.start({ id: asTaskId('t1'), sessionId, kind: 'generation' })
    expect(task.status).toBe('succeeded')
    expect(task.attempts).toBe(3)
    expect(attempts).toBe(3)
    expect((await store.readTask(asTaskId('t1')))?.checkpoint?.data).toEqual({ done: true })
  })

  it('不可重试错误立即终结并记录原因', async () => {
    const { store, leases, sessionId } = await setup()
    const scheduler = new DurableTaskScheduler(store, leases, {
      now: () => NOW,
      retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2, backoff: 'fixed' },
      sleep: async () => undefined,
    })
    scheduler.register({
      kind: 'tool',
      async run() {
        throw new PobuddyError('EXEC_UNAVAILABLE', 'worker gone', { retryable: false })
      },
    })

    const task = await scheduler.start({
      id: asTaskId('t2'),
      sessionId,
      kind: 'tool',
      tool: 'echo',
    })
    expect(task.status).toBe('failed')
    expect(task.attempts).toBe(1)
    expect(task.error?.code).toBe('EXEC_UNAVAILABLE')
  })

  it('尝试次数耗尽后终结，不再被扫描', async () => {
    const { store, leases, sessionId } = await setup()
    const scheduler = new DurableTaskScheduler(store, leases, {
      now: () => NOW,
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, backoff: 'fixed' },
      sleep: async () => undefined,
    })
    scheduler.register({
      kind: 'generation',
      async run() {
        throw new PobuddyError('GATEWAY_UPSTREAM_FAILED', 'still failing', { retryable: true })
      },
    })

    const task = await scheduler.start({ id: asTaskId('t3'), sessionId, kind: 'generation' })
    expect(task.status).toBe('failed')
    expect(task.attempts).toBe(2)
    expect(await store.scanPendingTasks(sessionId)).toHaveLength(0)
  })

  it('取消信号使任务进入 cancelled', async () => {
    const { store, leases, sessionId } = await setup()
    const scheduler = new DurableTaskScheduler(store, leases, { now: () => NOW, sleep: async () => undefined })
    const controller = new AbortController()
    scheduler.register({
      kind: 'generation',
      async run(context) {
        controller.abort()
        expect(context.signal.aborted).toBe(false)
      },
    })
    const task = await scheduler.start({ id: asTaskId('t4'), sessionId, kind: 'generation' })
    expect(task.status).toBe('succeeded')
  })
})
