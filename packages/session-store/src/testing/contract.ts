import { describe, expect, it } from 'vitest'
import {
  asSessionId,
  asSeq,
  asTaskId,
  asWriterId,
  createDocument,
  toErrorShape,
  type AgentConfig,
  type CommitEvent,
  type Entry,
  type SessionId,
  type TaskRecord,
  type WriterId,
  type WriterLease,
} from '@pobuddy/protocol'
import type { CommitLineStore } from '../store.ts'

/** 契约夹具：`restart` 必须模拟"进程重启但存储介质仍在"。 */
export interface StoreFixture {
  readonly store: CommitLineStore
  restart(): Promise<CommitLineStore>
  cleanup(): Promise<void>
}

export type StoreFactory = () => Promise<StoreFixture>

const START = Date.UTC(2026, 0, 1)
const TTL = 30_000

export const testAgent: AgentConfig = {
  model: 'pobuddy-gateway/test-model',
  tools: ['echo'],
  cwd: '/workspace',
}

export function newSessionId(label: string): SessionId {
  return asSessionId(`sess-${label}`)
}

export async function seedSession(store: CommitLineStore, sessionId: SessionId, now = START): Promise<WriterLease> {
  await store.createSession(
    createDocument({
      sessionId,
      owner: asWriterId('user-1') as unknown as never,
      agent: testAgent,
      now: new Date(now).toISOString(),
    }),
  )
  return store.acquireWriter(sessionId, asWriterId(`writer-${sessionId}`), TTL, now)
}

/**
 * Session Store 契约测试套件：任何后端（内存 / 文件日志 / MySQL）
 * 都必须通过同一套断言，避免"换实现即换语义"。
 */
export function runSessionStoreContract(name: string, factory: StoreFactory): void {
  describe(`session store contract: ${name}`, () => {
    it('创建会话并读到初始文档', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('create')
        await seedSession(store, sessionId)
        const document = await store.readDocument(sessionId)
        expect(document.sessionId).toBe(sessionId)
        expect(document.version).toBe(0)
        expect(document.status).toBe('active')
      } finally {
        await cleanup()
      }
    })

    it('重复创建同一会话被拒', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('dup')
        await seedSession(store, sessionId)
        await expect(
          store.createSession(createDocument({ sessionId, owner: 'u' as never, agent: testAgent, now: 'x' })),
        ).rejects.toMatchObject({ code: 'STORE_SESSION_EXISTS' })
      } finally {
        await cleanup()
      }
    })

    it('条目逐条占用递增 seq，且读取按 seq 前向分页', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('seq')
        const lease = await seedSession(store, sessionId)
        const first = await store.commit(
          {
            sessionId,
            epoch: lease.epoch,
            entries: [
              { type: 'user.message', data: { role: 'user', text: 'a', source: 'user' } },
              { type: 'user.message', data: { role: 'user', text: 'b', source: 'user' } },
            ],
          },
          START,
        )
        expect(first.seq).toBe(2)

        const second = await store.commit(
          {
            sessionId,
            epoch: lease.epoch,
            entries: [{ type: 'assistant.message', data: { role: 'assistant', text: 'c' } }],
          },
          START + 1,
        )
        expect(second.seq).toBe(3)

        const page1 = await store.readEntries(sessionId, asSeq(0), 2)
        expect(page1.entries.map((entry) => entry.seq)).toEqual([1, 2])
        expect(page1.truncated).toBe(true)
        expect(page1.headSeq).toBe(3)

        const page2 = await store.readEntries(sessionId, page1.entries[1]!.seq, 2)
        expect(page2.entries.map((entry) => entry.seq)).toEqual([3])
        expect(page2.truncated).toBe(false)
      } finally {
        await cleanup()
      }
    })

    it('无写权时提交被拒', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('nowriter')
        await store.createSession(createDocument({ sessionId, owner: 'u' as never, agent: testAgent, now: 'x' }))
        await expect(
          store.commit(
            { sessionId, epoch: 1 as never, entries: [{ type: 'system.notice', data: { level: 'info', text: 'x' } }] },
            START,
          ),
        ).rejects.toMatchObject({ code: 'STORE_WRITER_LOST' })
      } finally {
        await cleanup()
      }
    })

    it('旧纪元提交被拒（单写者接管后）', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('epoch')
        const first = await seedSession(store, sessionId)
        const second = await store.acquireWriter(sessionId, asWriterId('other') as WriterId, TTL, START + TTL + 1)
        expect(second.epoch).toBeGreaterThan(first.epoch)
        await expect(
          store.commit(
            { sessionId, epoch: first.epoch, entries: [{ type: 'system.notice', data: { level: 'info', text: 'stale' } }] },
            START + TTL + 2,
          ),
        ).rejects.toMatchObject({ code: 'STORE_STALE_EPOCH' })
        await store.commit(
          { sessionId, epoch: second.epoch, entries: [{ type: 'system.notice', data: { level: 'info', text: 'ok' } }] },
          START + TTL + 2,
        )
      } finally {
        await cleanup()
      }
    })

    it('租约未过期时不允许他人抢占', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('held')
        await seedSession(store, sessionId)
        await expect(store.acquireWriter(sessionId, asWriterId('intruder') as WriterId, TTL, START + 1)).rejects.toMatchObject(
          { code: 'STORE_WRITER_HELD' },
        )
      } finally {
        await cleanup()
      }
    })

    it('文档 CAS 冲突被拒且冲突提交整体不可见', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('cas')
        const lease = await seedSession(store, sessionId)
        const document = await store.readDocument(sessionId)
        const seen: CommitEvent[] = []
        const unsubscribe = store.subscribe((event) => seen.push(event))
        try {
          await expect(
            store.commit(
              {
                sessionId,
                epoch: lease.epoch,
                entries: [{ type: 'user.message', data: { role: 'user', text: 'should vanish', source: 'user' } }],
                document: { expectedVersion: 99, next: { ...document, version: 100 } },
              },
              START,
            ),
          ).rejects.toMatchObject({ code: 'STORE_DOCUMENT_VERSION_CONFLICT' })

          // 整笔失败：条目不可见、seq 不前进、监听者未收到任何事件。
          expect(seen).toHaveLength(0)
          const page = await store.readEntries(sessionId, asSeq(0), 10)
          expect(page.entries).toHaveLength(0)
          expect((await store.readSummary(sessionId)).headSeq).toBe(0)
        } finally {
          unsubscribe()
        }
      } finally {
        await cleanup()
      }
    })

    it('文档 CAS 成功时版本 +1 并广播 document 事件', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('cas-ok')
        const lease = await seedSession(store, sessionId)
        const document = await store.readDocument(sessionId)
        const result = await store.commit(
          { sessionId, epoch: lease.epoch, document: { expectedVersion: 0, next: { ...document, version: 1, status: 'idle' } } },
          START,
        )
        expect(result.seq).toBe(1)
        expect(result.events.map((event) => event.kind)).toEqual(['document'])
        expect((await store.readDocument(sessionId)).status).toBe('idle')
      } finally {
        await cleanup()
      }
    })

    it('任务创建、推进与待续跑扫描', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('task')
        const lease = await seedSession(store, sessionId)
        const taskId = asTaskId('task-1')
        const task: TaskRecord = {
          id: taskId,
          sessionId,
          kind: 'generation',
          status: 'pending',
          attempts: 0,
          maxAttempts: 3,
          startedAtSeq: asSeq(0),
          createdAt: new Date(START).toISOString(),
          updatedAt: new Date(START).toISOString(),
        }
        await store.commit({ sessionId, epoch: lease.epoch, tasks: [{ op: 'create', task }] }, START)
        expect((await store.scanPendingTasks(sessionId)).map((entry) => entry.id)).toEqual([taskId])

        const running = await store.commit(
          { sessionId, epoch: lease.epoch, tasks: [{ op: 'update', taskId, patch: { status: 'running', attempts: 1 }, at: 'x' }] },
          START + 1,
        )
        expect(running.seq).toBe(2)

        await store.putTaskCheckpoint(taskId, { revision: 1, data: { cursor: 42 }, at: new Date(START + 2).toISOString() })
        await store.putTaskCheckpoint(taskId, { revision: 1, data: { cursor: 43 }, at: new Date(START + 3).toISOString() })
        const after = await store.readTask(taskId)
        expect(after?.status).toBe('running')
        expect(after?.checkpoint).toEqual({ revision: 1, data: { cursor: 42 }, at: new Date(START + 2).toISOString() })

        await store.commit(
          { sessionId, epoch: lease.epoch, tasks: [{ op: 'update', taskId, patch: { status: 'succeeded' }, at: 'y' }] },
          START + 4,
        )
        expect(await store.scanPendingTasks(sessionId)).toHaveLength(0)
      } finally {
        await cleanup()
      }
    })

    it('并发提交不交错：seq 连续且无重复', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('concurrent')
        const lease = await seedSession(store, sessionId)
        const results = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            store.commit(
              {
                sessionId,
                epoch: lease.epoch,
                entries: [{ type: 'system.notice', data: { level: 'info', text: `n${index}` } }],
              },
              START + index,
            ),
          ),
        )
        const seqs = results.map((result) => result.seq).sort((a, b) => a - b)
        expect(seqs).toEqual(Array.from({ length: 20 }, (_, index) => index + 1))
        const page = await store.readEntries(sessionId, asSeq(0), 100)
        expect(page.entries.map((entry) => entry.seq)).toEqual(seqs)
      } finally {
        await cleanup()
      }
    })

    it('重启回放后状态与 seq 完全一致（无重复条目）', async () => {
      const fixture = await factory()
      const { store } = fixture
      let sessionId: SessionId
      try {
        sessionId = newSessionId('restart')
        const lease = await seedSession(store, sessionId)
        await store.commit(
          { sessionId, epoch: lease.epoch, entries: [{ type: 'user.message', data: { role: 'user', text: 'hello', source: 'user' } }] },
          START,
        )
        await store.commit(
          {
            sessionId,
            epoch: lease.epoch,
            entries: [{ type: 'assistant.message', data: { role: 'assistant', text: 'hi' } }],
          },
          START + 1,
        )
        const before = await store.readEntries(sessionId, asSeq(0), 100)
        const reopened = await fixture.restart()
        const after = await reopened.readEntries(sessionId, asSeq(0), 100)
        expect(after.entries.map((entry: Entry) => entry.id)).toEqual(before.entries.map((entry: Entry) => entry.id))
        expect(after.headSeq).toBe(before.headSeq)
        expect(after.entries).toHaveLength(2)
      } finally {
        await fixture.cleanup()
      }
    })

    it('错误形状可序列化（attach 需要回传）', async () => {
      const { store, cleanup } = await factory()
      try {
        const sessionId = newSessionId('errorshape')
        try {
          await store.readDocument(sessionId)
          throw new Error('expected throw')
        } catch (error) {
          const shape = toErrorShape(error)
          expect(shape.code).toBe('STORE_SESSION_NOT_FOUND')
          expect(typeof shape.message).toBe('string')
        }
      } finally {
        await cleanup()
      }
    })
  })
}
