import type { UploadId, UploadRecord } from '@pobuddy/protocol'
import type { UploadStore } from './types.ts'

/** 内存后端：测试与无 dataDir 模式。 */
export class MemoryUploadStore implements UploadStore {
  private readonly records = new Map<UploadId, UploadRecord>()

  async get(id: UploadId): Promise<UploadRecord | null> {
    return this.records.get(id) ?? null
  }

  async findByDigest(sessionId: string, digest: string): Promise<UploadRecord | null> {
    for (const record of this.records.values()) {
      if (record.sessionId === sessionId && record.digest === digest && record.state !== 'rejected') return record
    }
    return null
  }

  async insert(record: UploadRecord): Promise<UploadRecord> {
    this.records.set(record.id, record)
    return record
  }

  async update(record: UploadRecord): Promise<UploadRecord> {
    this.records.set(record.id, record)
    return record
  }

  async listBySession(sessionId: string): Promise<UploadRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  async listByOwner(owner: string): Promise<UploadRecord[]> {
    return [...this.records.values()].filter((record) => record.owner === owner)
  }

  async listAll(): Promise<UploadRecord[]> {
    return [...this.records.values()]
  }

  async delete(id: UploadId): Promise<void> {
    this.records.delete(id)
  }

  async close(): Promise<void> {
    // 无资源需要释放。
  }
}
