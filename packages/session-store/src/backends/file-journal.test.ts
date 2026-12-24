import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asSeq, asSessionId, asWriterId, createDocument } from '@pobuddy/protocol'
import { CommitLineStore } from '../store.ts'
import { FileJournalBackend } from './file-journal.ts'

describe('FileJournalBackend 原子性', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pobuddy-journal-'))
    path = join(dir, 'journal.ndjson')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('尾部半行（写入中被杀）被整批丢弃，不产生半截提交', async () => {
    const store = await CommitLineStore.open(new FileJournalBackend(path))
    const sessionId = asSessionId('sess-atomic')
    await store.createSession(
      createDocument({ sessionId, owner: 'u' as never, agent: { model: 'm', tools: [], cwd: '/' }, now: 'x' }),
    )
    const lease = await store.acquireWriter(sessionId, asWriterId('w'), 60_000, Date.now())
    await store.commit(
      { sessionId, epoch: lease.epoch, entries: [{ type: 'user.message', data: { role: 'user', text: 'ok', source: 'user' } }] },
      Date.now(),
    )
    await store.close()

    // 模拟进程在写第二笔提交时被杀：追加一行不完整的 JSON。
    const before = await readFile(path, 'utf8')
    await appendFile(path, '{"batch":[{"t":"commit","sessionId":"sess-atomic","seq":2,"entries":[')

    const reopened = await CommitLineStore.open(new FileJournalBackend(path))
    try {
      const page = await reopened.readEntries(sessionId, asSeq(0), 100)
      expect(page.entries).toHaveLength(1)
      expect(page.headSeq).toBe(1)
      expect((await readFile(path, 'utf8')).length).toBeGreaterThan(before.length)
    } finally {
      await reopened.close()
    }
  })

  it('空文件与完全不存在的日志都等价于空存储', async () => {
    await writeFile(path, '')
    const store = await CommitLineStore.open(new FileJournalBackend(path))
    expect(await store.listSessions()).toHaveLength(0)
    await store.close()

    const missing = join(dir, 'missing.ndjson')
    const store2 = await CommitLineStore.open(new FileJournalBackend(missing))
    expect(await store2.listSessions()).toHaveLength(0)
    await store2.close()
  })
})
