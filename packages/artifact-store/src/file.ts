import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ArtifactStoreError } from './errors.ts'
import type {
  ArtifactRecord,
  ArtifactStats,
  ArtifactStore,
  ArtifactStoreOptions,
  PurgeResult,
  PutArtifactInput,
} from './types.ts'
import {
  DEFAULT_RETENTION_MS,
  assertPutInput,
  effectiveStatus,
  normalizeArtifactName,
  sha256Hex,
  withEffectiveStatus,
} from './utils.ts'

export interface FileArtifactStoreOptions extends ArtifactStoreOptions {
  /** 存储根目录；内部创建 `objects/`、`tmp/` 与 `index.ndjson`。 */
  readonly dir: string
}

type IndexEvent =
  | { readonly type: 'put'; readonly record: ArtifactRecord }
  | { readonly type: 'delete'; readonly id: string; readonly at: string }

/**
 * 文件产物存储：内容寻址 + append-only 索引。
 *
 * 写入顺序：临时文件 → rename 到 `objects/<sha256>` → 追加 `put` 索引行并 fsync。
 * 崩溃在 rename 与索引之间只会留下孤儿对象（后续清理），不会出现“有记录没内容”；
 * 索引尾部半行按 `file-journal` 的口径整行丢弃。
 *
 * 单实例语义：同一目录由多个控制面副本同时写时，索引只追加但仍缺少跨进程锁；
 * 多实例部署应换 S3/MinIO 后端（契约见 design/office-suite.md）。
 */
export class FileArtifactStore implements ArtifactStore {
  readonly kind = 'file' as const
  readonly dir: string
  private readonly indexPath: string
  private readonly objectsDir: string
  private readonly tmpDir: string
  private retentionMs: number
  private readonly maxBytes: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly records = new Map<string, ArtifactRecord>()
  private handle: FileHandle | undefined
  private storedBytes = 0
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false

  private constructor(dir: string, options: FileArtifactStoreOptions) {
    this.dir = resolve(dir)
    this.indexPath = join(this.dir, 'index.ndjson')
    this.objectsDir = join(this.dir, 'objects')
    this.tmpDir = join(this.dir, 'tmp')
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    this.maxBytes = options.maxBytes ?? 0
    this.now = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
  }

  static async open(options: FileArtifactStoreOptions): Promise<FileArtifactStore> {
    const store = new FileArtifactStore(options.dir, options)
    await mkdir(store.objectsDir, { recursive: true })
    await mkdir(store.tmpDir, { recursive: true })
    await store.load()
    store.handle = await open(store.indexPath, 'a')
    return store
  }

  async put(input: PutArtifactInput): Promise<ArtifactRecord> {
    return this.runExclusive(async () => {
      const name = normalizeArtifactName(input.name)
      assertPutInput({ name, mime: input.mime, size: input.bytes.byteLength })
      const now = this.now()
      if (input.callId !== undefined) {
        for (const record of this.records.values()) {
          if (
            record.sessionId === input.sessionId &&
            record.callId === input.callId &&
            effectiveStatus(record, now) === 'available'
          ) {
            this.log(`artifact.idempotent id=${record.id} call=${input.callId}`)
            return record
          }
        }
      }

      const bytes = new Uint8Array(input.bytes)
      const digest = sha256Hex(bytes)
      if (this.maxBytes > 0 && !(await this.hasBlob(digest)) && this.storedBytes + bytes.byteLength > this.maxBytes) {
        throw new ArtifactStoreError(
          'ARTIFACT_QUOTA_EXCEEDED',
          `artifact store quota exceeded (${this.storedBytes + bytes.byteLength} > ${this.maxBytes})`,
        )
      }
      await this.writeBlob(digest, bytes)

      const record: ArtifactRecord = {
        id: `art-${randomUUID()}`,
        sessionId: input.sessionId,
        name,
        mime: input.mime,
        size: bytes.byteLength,
        digest,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (input.ttlMs ?? this.retentionMs)).toISOString(),
        status: 'available',
        ...(input.tool === undefined ? {} : { tool: input.tool }),
        ...(input.callId === undefined ? {} : { callId: input.callId }),
        ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
        ...(input.meta === undefined ? {} : { meta: input.meta }),
      }
      await this.append({ type: 'put', record })
      this.records.set(record.id, record)
      this.recomputeStoredBytes()
      return record
    })
  }

  async get(id: string): Promise<ArtifactRecord | undefined> {
    const record = this.records.get(id)
    return record === undefined ? undefined : withEffectiveStatus(record, this.now())
  }

  async read(id: string): Promise<{ readonly record: ArtifactRecord; readonly bytes: Uint8Array }> {
    const record = this.records.get(id)
    if (record === undefined || record.status === 'deleted') {
      throw new ArtifactStoreError('ARTIFACT_NOT_FOUND', `artifact ${id} not found`)
    }
    if (effectiveStatus(record, this.now()) === 'expired') {
      throw new ArtifactStoreError('ARTIFACT_EXPIRED', `artifact ${id} expired`)
    }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await readFile(join(this.objectsDir, record.digest)))
    } catch (error) {
      throw new ArtifactStoreError('ARTIFACT_INTEGRITY_FAILED', `artifact ${id} content is missing`, { cause: error })
    }
    if (bytes.byteLength !== record.size || sha256Hex(bytes) !== record.digest) {
      throw new ArtifactStoreError('ARTIFACT_INTEGRITY_FAILED', `artifact ${id} content digest mismatch`)
    }
    return { record, bytes }
  }

  async listBySession(sessionId: string): Promise<readonly ArtifactRecord[]> {
    const now = this.now()
    return [...this.records.values()]
      .filter((record) => record.sessionId === sessionId)
      .map((record) => withEffectiveStatus(record, now))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  async list(limit = 50): Promise<readonly ArtifactRecord[]> {
    const now = this.now()
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 500)
    return [...this.records.values()]
      .reverse()
      .slice(0, bounded)
      .map((record) => withEffectiveStatus(record, now))
  }

  async remove(id: string): Promise<boolean> {
    return this.runExclusive(async () => {
      const record = this.records.get(id)
      if (record === undefined || record.status === 'deleted') return false
      await this.append({ type: 'delete', id, at: new Date(this.now()).toISOString() })
      this.records.set(id, { ...record, status: 'deleted' })
      await this.collectGarbage(record.digest)
      return true
    })
  }

  async purgeExpired(): Promise<PurgeResult> {
    return this.runExclusive(async () => {
      const now = this.now()
      let removed = 0
      let bytes = 0
      const digests = new Set<string>()
      for (const [id, record] of this.records) {
        if (record.status !== 'available' || Date.parse(record.expiresAt) > now) continue
        await this.append({ type: 'delete', id, at: new Date(now).toISOString() })
        this.records.set(id, { ...record, status: 'deleted' })
        removed += 1
        bytes += record.size
        digests.add(record.digest)
      }
      for (const digest of digests) await this.collectGarbage(digest)
      return { removed, bytes }
    })
  }

  setDefaultRetention(retentionMs: number): void {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', `invalid retention ${retentionMs}`)
    }
    this.retentionMs = Math.floor(retentionMs)
  }

  async stats(): Promise<ArtifactStats> {
    const now = this.now()
    let available = 0
    let expired = 0
    let deleted = 0
    const counted = new Set<string>()
    let bytes = 0
    for (const record of this.records.values()) {
      const status = effectiveStatus(record, now)
      if (status === 'available') {
        available += 1
        if (!counted.has(record.digest)) {
          counted.add(record.digest)
          bytes += record.size
        }
      } else if (status === 'expired') expired += 1
      else deleted += 1
    }
    return { count: this.records.size, available, expired, deleted, bytes }
  }

  async close(): Promise<void> {
    await this.runExclusive(async () => {
      this.closed = true
      const handle = this.handle
      this.handle = undefined
      if (handle !== undefined) await handle.close()
      this.records.clear()
      this.storedBytes = 0
    })
  }

  private async load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.indexPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const lines = text.split('\n')
    // 末行没有换行符时可能被杀进程写了一半的残行，整行丢弃。
    if (!text.endsWith('\n')) lines.pop()
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let event: IndexEvent
      try {
        event = JSON.parse(trimmed) as IndexEvent
      } catch (error) {
        throw new ArtifactStoreError('ARTIFACT_INTEGRITY_FAILED', 'artifact index is corrupt', { cause: error })
      }
      if (event.type === 'put' && isRecord(event.record)) {
        this.records.set(event.record.id, event.record)
      } else if (event.type === 'delete' && typeof event.id === 'string') {
        const current = this.records.get(event.id)
        if (current !== undefined) this.records.set(event.id, { ...current, status: 'deleted' })
      }
    }
    this.recomputeStoredBytes()
  }

  private async append(event: IndexEvent): Promise<void> {
    if (this.closed || this.handle === undefined) {
      throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', 'artifact store is closed')
    }
    await this.handle.write(`${JSON.stringify(event)}\n`)
    await this.handle.sync()
  }

  private async writeBlob(digest: string, bytes: Uint8Array): Promise<void> {
    const target = join(this.objectsDir, digest)
    if (await this.hasBlob(digest)) return
    const temporary = join(this.tmpDir, `${randomUUID()}.part`)
    try {
      await writeFile(temporary, bytes)
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', 'failed to write artifact content', { cause: error })
    }
  }

  private async hasBlob(digest: string): Promise<boolean> {
    try {
      await stat(join(this.objectsDir, digest))
      return true
    } catch {
      return false
    }
  }

  private async collectGarbage(digest: string): Promise<void> {
    for (const record of this.records.values()) {
      if (record.digest === digest && record.status !== 'deleted') return
    }
    await rm(join(this.objectsDir, digest), { force: true }).catch((error: unknown) => {
      this.log(`artifact.gc_failed digest=${digest} ${error instanceof Error ? error.message : String(error)}`)
    })
    this.recomputeStoredBytes()
  }

  private recomputeStoredBytes(): void {
    const seen = new Set<string>()
    let total = 0
    for (const record of this.records.values()) {
      if (record.status === 'deleted' || seen.has(record.digest)) continue
      seen.add(record.digest)
      total += record.size
    }
    this.storedBytes = total
  }

  private runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work)
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

function isRecord(value: unknown): value is ArtifactRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Partial<ArtifactRecord>
  return (
    typeof record.id === 'string' &&
    typeof record.sessionId === 'string' &&
    typeof record.name === 'string' &&
    typeof record.mime === 'string' &&
    typeof record.size === 'number' &&
    typeof record.digest === 'string' &&
    typeof record.createdAt === 'string' &&
    typeof record.expiresAt === 'string' &&
    (record.status === 'available' || record.status === 'expired' || record.status === 'deleted')
  )
}
