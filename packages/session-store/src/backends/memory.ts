import type { JournalRecord, StoreBackend } from '../backend.ts'

/**
 * 内存后端：M1 的主路径与契约测试基线。
 * 进程退出即丢失，因此崩溃续跑验收使用 `FileJournalBackend`。
 */
export class MemoryBackend implements StoreBackend {
  private readonly records: JournalRecord[] = []
  private closed = false

  async load(): Promise<readonly JournalRecord[]> {
    return [...this.records]
  }

  async append(records: readonly JournalRecord[]): Promise<void> {
    if (this.closed) throw new Error('MemoryBackend is closed')
    this.records.push(...records)
  }

  async flush(): Promise<void> {
    // 内存后端没有持久层，flush 是空操作。
  }

  async close(): Promise<void> {
    this.closed = true
  }

  /** 测试辅助：当前记录条数。 */
  get size(): number {
    return this.records.length
  }
}
