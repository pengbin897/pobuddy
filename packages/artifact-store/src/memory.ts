import { randomUUID } from 'node:crypto'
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

/**
 * 内存产物存储：单进程测试与无 dataDir 部署。
 * 内容按 digest 去重；配额按实际存储的唯一内容计。
 */
export class MemoryArtifactStore implements ArtifactStore {
  readonly kind = 'memory' as const
  private readonly records = new Map<string, ArtifactRecord>()
  private readonly blobs = new Map<string, Uint8Array>()
  private retentionMs: number
  private readonly maxBytes: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private storedBytes = 0

  constructor(options: ArtifactStoreOptions = {}) {
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    this.maxBytes = options.maxBytes ?? 0
    this.now = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
  }

  async put(input: PutArtifactInput): Promise<ArtifactRecord> {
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
    if (this.maxBytes > 0 && !this.blobs.has(digest) && this.storedBytes + bytes.byteLength > this.maxBytes) {
      throw new ArtifactStoreError(
        'ARTIFACT_QUOTA_EXCEEDED',
        `artifact store quota exceeded (${this.storedBytes + bytes.byteLength} > ${this.maxBytes})`,
      )
    }
    if (!this.blobs.has(digest)) {
      this.blobs.set(digest, bytes)
      this.storedBytes += bytes.byteLength
    }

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
    this.records.set(record.id, record)
    return record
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
    const bytes = this.blobs.get(record.digest)
    if (bytes === undefined) {
      throw new ArtifactStoreError('ARTIFACT_INTEGRITY_FAILED', `artifact ${id} content is missing`)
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
    const record = this.records.get(id)
    if (record === undefined || record.status === 'deleted') return false
    this.records.set(id, { ...record, status: 'deleted' })
    this.collectGarbage(record.digest)
    return true
  }

  async purgeExpired(): Promise<PurgeResult> {
    const now = this.now()
    let removed = 0
    let bytes = 0
    const digests = new Set<string>()
    for (const [id, record] of this.records) {
      if (record.status !== 'available' || Date.parse(record.expiresAt) > now) continue
      this.records.set(id, { ...record, status: 'deleted' })
      removed += 1
      bytes += record.size
      digests.add(record.digest)
    }
    for (const digest of digests) this.collectGarbage(digest)
    return { removed, bytes }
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
    let bytes = 0
    const counted = new Set<string>()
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
    this.records.clear()
    this.blobs.clear()
    this.storedBytes = 0
  }

  private collectGarbage(digest: string): void {
    for (const record of this.records.values()) {
      if (record.digest === digest && record.status !== 'deleted') return
    }
    const bytes = this.blobs.get(digest)
    if (bytes === undefined) return
    this.blobs.delete(digest)
    this.storedBytes = Math.max(0, this.storedBytes - bytes.byteLength)
  }
}
