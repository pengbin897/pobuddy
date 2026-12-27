import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactStoreError } from './errors.ts'
import { FileArtifactStore } from './file.ts'
import { MemoryArtifactStore } from './memory.ts'
import type { ArtifactStore } from './types.ts'

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

const temporary: string[] = []

afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function fileStore(options: { maxBytes?: number } = {}): Promise<FileArtifactStore> {
  const dir = await mkdtemp(join(tmpdir(), 'pobuddy-artifacts-'))
  temporary.push(dir)
  return FileArtifactStore.open({
    dir,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    logger: () => undefined,
  })
}

describe('ArtifactStore 契约', () => {
  it('内存后端：写入/读取/按会话列出/软删除', async () => {
    const store: ArtifactStore = new MemoryArtifactStore()
    const record = await store.put({
      sessionId: 'sess-1',
      name: '../报告.txt',
      mime: 'text/plain; charset=utf-8',
      bytes: text('hello artifact'),
      tool: 'platform.artifact.demo',
      callId: 'call-1',
    })
    expect(record.id).toMatch(/^art-/)
    expect(record.name).toBe('报告.txt')
    expect(record.size).toBe(14)
    expect(record.digest).toMatch(/^[a-f0-9]{64}$/)

    expect(await store.get(record.id)).toMatchObject({ status: 'available', name: '报告.txt' })
    expect((await store.read(record.id)).bytes).toEqual(text('hello artifact'))
    expect((await store.listBySession('sess-1')).map((item) => item.id)).toEqual([record.id])
    expect((await store.stats()).available).toBe(1)

    expect(await store.remove(record.id)).toBe(true)
    expect(await store.remove(record.id)).toBe(false)
    await expect(store.read(record.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    expect((await store.stats()).deleted).toBe(1)
  })

  it('全局清单：最新在前、limit 截断、状态按当前时间计算', async () => {
    let clock = 1_000
    const store = new MemoryArtifactStore({ now: () => clock })
    const first = await store.put({
      sessionId: 'sess-a',
      name: 'first.txt',
      mime: 'text/plain',
      bytes: text('first'),
      ttlMs: 10,
    })
    clock = 1_005
    const second = await store.put({
      sessionId: 'sess-b',
      name: 'second.txt',
      mime: 'text/plain',
      bytes: text('second'),
    })
    clock = 2_000
    expect((await store.list(1)).map((item) => item.id)).toEqual([second.id])
    const all = await store.list()
    expect(all.map((item) => item.id)).toEqual([second.id, first.id])
    expect(all.find((item) => item.id === first.id)?.status).toBe('expired')
    expect(all.find((item) => item.id === second.id)?.status).toBe('available')
  })

  it('callId 幂等：重试同一调用返回首次产物', async () => {
    const store = new MemoryArtifactStore()
    const first = await store.put({
      sessionId: 'sess-1',
      name: 'a.txt',
      mime: 'text/plain',
      bytes: text('first'),
      callId: 'call-9',
    })
    const second = await store.put({
      sessionId: 'sess-1',
      name: 'a.txt',
      mime: 'text/plain',
      bytes: text('second'),
      callId: 'call-9',
    })
    expect(second.id).toBe(first.id)
    expect((await store.read(first.id)).bytes).toEqual(text('first'))
    expect((await store.stats()).count).toBe(1)
  })

  it('配额、过期与清理', async () => {
    const quoted = new MemoryArtifactStore({ maxBytes: 4 })
    await expect(
      quoted.put({ sessionId: 's', name: 'a', mime: 'text/plain', bytes: text('12345') }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_QUOTA_EXCEEDED' })

    let clock = 1_000
    const expiring = new MemoryArtifactStore({ now: () => clock })
    const record = await expiring.put({
      sessionId: 's',
      name: 'a',
      mime: 'text/plain',
      bytes: text('1234'),
      ttlMs: 10,
    })
    expect((await expiring.get(record.id))?.status).toBe('available')
    clock = 2_000
    expect((await expiring.get(record.id))?.status).toBe('expired')
    await expect(expiring.read(record.id)).rejects.toMatchObject({ code: 'ARTIFACT_EXPIRED' })
    const purged = await expiring.purgeExpired()
    expect(purged).toMatchObject({ removed: 1, bytes: 4 })
    expect((await expiring.get(record.id))?.status).toBe('deleted')
  })

  it('文件后端：重启后索引可回放，删除不再可读', async () => {
    const store = await fileStore()
    const kept = await store.put({
      sessionId: 'sess-file',
      name: '保留.txt',
      mime: 'text/plain; charset=utf-8',
      bytes: text('keep'),
      callId: 'call-keep',
    })
    const removed = await store.put({
      sessionId: 'sess-file',
      name: '删除.txt',
      mime: 'text/plain; charset=utf-8',
      bytes: text('remove'),
    })
    await store.remove(removed.id)
    await store.close()

    const reopened = await FileArtifactStore.open({ dir: store.dir })
    try {
      expect((await reopened.read(kept.id)).bytes).toEqual(text('keep'))
      await expect(reopened.read(removed.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
      expect((await reopened.listBySession('sess-file')).map((item) => item.status)).toEqual([
        'available',
        'deleted',
      ])
      // 全局清单同样按写入顺序倒排，删除状态保留。
      expect((await reopened.list()).map((item) => item.id)).toEqual([removed.id, kept.id])
    } finally {
      await reopened.close()
    }
  })

  it('文件后端：内容被篡改时读取失败', async () => {
    const store = await fileStore()
    const record = await store.put({
      sessionId: 'sess-file',
      name: 'a.txt',
      mime: 'text/plain',
      bytes: text('original'),
    })
    await writeFile(join(store.dir, 'objects', record.digest), 'tampered')
    await expect(store.read(record.id)).rejects.toMatchObject({ code: 'ARTIFACT_INTEGRITY_FAILED' })
    await store.close()
  })

  it('文件后端：同内容去重，只占一份配额', async () => {
    const store = await fileStore({ maxBytes: 8 })
    const one = await store.put({ sessionId: 'a', name: '1.txt', mime: 'text/plain', bytes: text('1234') })
    const two = await store.put({ sessionId: 'b', name: '2.txt', mime: 'text/plain', bytes: text('1234') })
    expect(two.digest).toBe(one.digest)
    expect((await store.stats()).bytes).toBe(4)
    await expect(
      store.put({ sessionId: 'c', name: '3.txt', mime: 'text/plain', bytes: text('12345') }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_QUOTA_EXCEEDED' })
    await store.close()
  })

  it('文件名清洗：去掉路径与控制字符', async () => {
    const store = new MemoryArtifactStore()
    const record = await store.put({
      sessionId: 's',
      name: '/tmp/../x\u0000y.txt',
      mime: 'text/plain',
      bytes: text('x'),
    })
    expect(record.name).toBe('xy.txt')
  })

  it('错误类型带结构化 code', async () => {
    const store = new MemoryArtifactStore()
    await expect(
      store.put({ sessionId: 's', name: '', mime: 'text/plain', bytes: text('x') }),
    ).rejects.toBeInstanceOf(ArtifactStoreError)
    await expect(
      store.put({ sessionId: 's', name: 'a', mime: 'not-a-mime', bytes: text('x') }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_BAD_REQUEST' })
  })

  it('读取已删除产物不会返回内容', async () => {
    const store = new MemoryArtifactStore()
    const record = await store.put({ sessionId: 's', name: 'a', mime: 'text/plain', bytes: text('x') })
    await store.remove(record.id)
    await expect(store.read(record.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
  })

  it('文件索引尾部半行不会污染回放', async () => {
    const store = await fileStore()
    const record = await store.put({
      sessionId: 's',
      name: 'a.txt',
      mime: 'text/plain',
      bytes: text('ok'),
    })
    await store.close()
    const indexPath = join(store.dir, 'index.ndjson')
    const content = await readFile(indexPath, 'utf8')
    await writeFile(indexPath, `${content}{"type":"put","record":`)
    const reopened = await FileArtifactStore.open({ dir: store.dir })
    try {
      expect((await reopened.read(record.id)).bytes).toEqual(text('ok'))
    } finally {
      await reopened.close()
    }
  })
})
