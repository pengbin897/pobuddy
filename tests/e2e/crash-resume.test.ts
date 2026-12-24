import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asSessionId, type SessionId, type WriterLease } from '@pobuddy/protocol'
import { MysqlDatabase, mysqlTestConfig, type MysqlConfigInput } from '@pobuddy/mysql'
import { CommitLineStore, FileJournalBackend, MysqlJournalBackend } from '@pobuddy/session-store'
import { DurableTaskScheduler, type LeaseProvider } from '@pobuddy/durable-task'

/**
 * 任务 0.3：单写者 Session Store 崩溃续跑。
 * 真实 `SIGKILL` 一个持有写权、正在运行任务的进程，重启后断言：
 * seq 连续、条目无重复、未终结任务从未终结状态续跑、崩溃中的请求计一次失败尝试。
 */
describe('0.3 崩溃后续跑', () => {
  it('SIGKILL 重启后从检查点续跑且无重复条目', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pobuddy-crash-'))
    const journal = join(dir, 'journal.ndjson')
    let child: ChildProcessByStdio<null, Readable, Readable> | undefined
    try {
      const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/crash-fixture.ts', journal], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child = proc
      await waitForReady(proc)

      // 硬杀：不给进程任何清理机会。
      proc.kill('SIGKILL')
      await new Promise<void>((resolve) => proc.once('exit', () => resolve()))

      const store = await CommitLineStore.open(new FileJournalBackend(journal))
      try {
        const sessionId = asSessionId('sess-crash') as SessionId

        // 1) 条目完整且无重复：id 唯一、seq 连续。
        const page = await store.readEntries(sessionId, 0 as never, 100)
        expect(page.entries.map((entry) => entry.data['text'])).toEqual(['第一问', '第一答', '第二问'])
        const ids = new Set(page.entries.map((entry) => entry.id))
        expect(ids.size).toBe(page.entries.length)
        expect(page.entries.map((entry) => Number(entry.seq))).toEqual([1, 2, 3])

        // 2) 未终结任务被扫描出来，终态任务不在其中，检查点保留。
        const pending = await store.scanPendingTasks()
        expect(pending.map((task) => String(task.id)).sort()).toEqual(['task-pending', 'task-running'])
        const running = pending.find((task) => String(task.id) === 'task-running')
        expect(running?.checkpoint?.data).toEqual({ cursor: 7 })

        // 3) 续跑：从检查点继续，崩溃中的尝试计一次失败。
        const leases = new CachingLeaseProvider(store, sessionId)
        const scheduler = new DurableTaskScheduler(store, leases)
        const observed: { taskId: string; checkpoint: unknown; attempts: number }[] = []
        scheduler.register({
          kind: 'generation',
          async run(context) {
            observed.push({
              taskId: String(context.task.id),
              checkpoint: context.checkpoint,
              attempts: context.task.attempts,
            })
            await context.saveCheckpoint({ cursor: 8 })
          },
        })
        scheduler.register({
          kind: 'tool',
          async run(context) {
            observed.push({ taskId: String(context.task.id), checkpoint: context.checkpoint, attempts: context.task.attempts })
          },
        })

        const resumed = await scheduler.resumePending(sessionId)
        expect(resumed.map((task) => task.status)).toEqual(['succeeded', 'succeeded'])
        expect(await store.scanPendingTasks(sessionId)).toHaveLength(0)

        const runningRun = observed.find((entry) => entry.taskId === 'task-running')
        expect(runningRun?.checkpoint).toEqual({ cursor: 7 })
        expect(runningRun?.attempts).toBe(2)

        // 续跑不产生重复条目。
        const after = await store.readEntries(sessionId, 0 as never, 100)
        expect(after.entries).toHaveLength(3)
      } finally {
        await store.close()
      }
    } finally {
      child?.kill('SIGKILL')
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  const mysqlConfig = mysqlTestConfig()
  const mysqlIt = mysqlConfig === undefined ? it.skip : it
  mysqlIt(
    'MySQL 后端 SIGKILL 后条目完整且无重复',
    async () => {
      if (mysqlConfig === undefined) return
      const table = `sj_crash_${process.pid.toString(36)}_${Date.now().toString(36)}`
      let child: ChildProcessByStdio<null, Readable, Readable> | undefined
      try {
        const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/crash-fixture.ts', `mysql:${table}`], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            POBUDDY_MYSQL_URL: mysqlUrl(mysqlConfig),
            POBUDDY_MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true',
          },
        })
        child = proc
        await waitForReady(proc)
        proc.kill('SIGKILL')
        await new Promise<void>((resolve) => proc.once('exit', () => resolve()))

        const store = await CommitLineStore.open(await MysqlJournalBackend.open({ config: mysqlConfig, table }))
        try {
          const sessionId = asSessionId('sess-crash') as SessionId
          const page = await store.readEntries(sessionId, 0 as never, 100)
          expect(page.entries.map((entry) => entry.data['text'])).toEqual(['第一问', '第一答', '第二问'])
          expect(new Set(page.entries.map((entry) => entry.id)).size).toBe(3)
          expect(page.entries.map((entry) => Number(entry.seq))).toEqual([1, 2, 3])
          expect((await store.scanPendingTasks()).map((task) => String(task.id)).sort()).toEqual([
            'task-pending',
            'task-running',
          ])
        } finally {
          await store.close()
        }
      } finally {
        child?.kill('SIGKILL')
        const cleanup = await MysqlDatabase.connect({ ...mysqlConfig, connectRetries: 2 })
        await cleanup
          .execute(`DROP TABLE IF EXISTS ${table}`)
          .catch(() => undefined)
        await cleanup.close()
      }
    },
    60_000,
  )
})

function mysqlUrl(config: MysqlConfigInput): string {
  if (config.url !== undefined) return config.url
  const user = encodeURIComponent(config.user ?? 'root')
  const password = encodeURIComponent(config.password ?? '')
  return `mysql://${user}:${password}@${config.host ?? '127.0.0.1'}:${config.port ?? 3306}/${config.database ?? 'pobuddy'}`
}

class CachingLeaseProvider implements LeaseProvider {
  private lease: WriterLease | undefined

  constructor(
    private readonly store: CommitLineStore,
    private readonly sessionId: SessionId,
  ) {}

  async leaseFor(): Promise<WriterLease> {
    if (this.lease !== undefined) return this.lease
    this.lease = await this.store.acquireWriter(this.sessionId, 'recovery-worker' as never, 60_000, Date.now())
    return this.lease
  }
}

async function waitForReady(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture did not become ready')), 20_000)
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      if (buffer.includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`fixture exited early (code ${String(code)}): ${buffer}`))
    })
  })
}
