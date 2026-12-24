/**
 * 崩溃夹具（任务 0.3 验收专用）。
 *
 * 用法：`node --import tsx scripts/crash-fixture.ts <journal-path>`
 * 行为：写入会话 + 条目 + 未终结任务与检查点，打印 READY 后保持存活，
 * 由测试父进程 `SIGKILL`，以此模拟真实断电/被杀。
 */
import {
  asSeq,
  asSessionId,
  asTaskId,
  asWriterId,
  createDocument,
  type SessionId,
  type TaskRecord,
} from '@pobuddy/protocol'
import { CommitLineStore, FileJournalBackend, MysqlJournalBackend } from '@pobuddy/session-store'

/**
 * 目标：`<journal-path>` 走文件日志；`mysql:<table>` 走 MySQL（连接取自
 * `POBUDDY_MYSQL_URL`，便于容器/CI 复用）。
 */
const target = process.argv[2]
if (target === undefined) {
  process.stderr.write('journal path or mysql:<table> required\n')
  process.exit(1)
}

const store = target.startsWith('mysql:')
  ? await CommitLineStore.open(
      await MysqlJournalBackend.open({
        config: {
          ...(process.env['POBUDDY_MYSQL_URL'] === undefined ? {} : { url: process.env['POBUDDY_MYSQL_URL'] }),
          allowPublicKeyRetrieval: true,
          connectRetries: 10,
        },
        table: target.slice('mysql:'.length),
      }),
    )
  : await CommitLineStore.open(new FileJournalBackend(target))
const sessionId = asSessionId('sess-crash') as SessionId
const now = Date.UTC(2026, 0, 1)

await store.createSession(
  createDocument({
    sessionId,
    owner: 'alice' as never,
    agent: { model: 'test-model', tools: [], cwd: '/tmp' },
    now: new Date(now).toISOString(),
  }),
)
const lease = await store.acquireWriter(sessionId, asWriterId('crash-writer'), 60_000, now)

// 已完成的三个条目。
await store.commit(
  {
    sessionId,
    epoch: lease.epoch,
    entries: [
      { type: 'user.message', data: { role: 'user', text: '第一问', source: 'user' } },
      { type: 'assistant.message', data: { role: 'assistant', text: '第一答' } },
      { type: 'user.message', data: { role: 'user', text: '第二问', source: 'user' } },
    ],
  },
  now,
)

const base = { createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }
const doneTask: TaskRecord = {
  id: asTaskId('task-done'),
  sessionId,
  kind: 'generation',
  status: 'succeeded',
  attempts: 1,
  maxAttempts: 3,
  startedAtSeq: asSeq(1),
  ...base,
}
const runningTask: TaskRecord = {
  id: asTaskId('task-running'),
  sessionId,
  kind: 'generation',
  status: 'running',
  attempts: 1,
  maxAttempts: 3,
  startedAtSeq: asSeq(3),
  checkpoint: { revision: 2, data: { cursor: 7 }, at: new Date(now).toISOString() },
  ...base,
}
const pendingTask: TaskRecord = {
  id: asTaskId('task-pending'),
  sessionId,
  kind: 'tool',
  status: 'pending',
  attempts: 0,
  maxAttempts: 3,
  startedAtSeq: asSeq(3),
  tool: 'echo',
  ...base,
}

await store.commit(
  {
    sessionId,
    epoch: lease.epoch,
    tasks: [
      { op: 'create', task: doneTask },
      { op: 'create', task: runningTask },
      { op: 'create', task: pendingTask },
    ],
  },
  now,
)
await store.flush()

process.stdout.write('READY\n')
// 保持存活，等待父进程 SIGKILL。
setInterval(() => undefined, 1_000)
