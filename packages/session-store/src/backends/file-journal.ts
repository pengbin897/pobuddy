import { mkdir, open, readFile, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { JournalRecord, StoreBackend } from '../backend.ts'

interface BatchLine {
  readonly batch: readonly JournalRecord[]
}

/**
 * 文件日志后端：append-only NDJSON + 启动回放。
 *
 * 存在的唯一理由是可验证性：内存后端无法验证设计 §3.1 第 4 条（kill -9 后从
 * 检查点续跑），而本后端每笔提交编码为**一行**、写入后 fsync，重启时按行回放。
 * 一行即一笔提交，所以进程在 write 中间被杀只会留下半行，回放时整行丢弃——
 * 保证"要么整批可见，要么整批不可见"，不会产生重复或半截条目。
 */
export class FileJournalBackend implements StoreBackend {
  readonly path: string
  private handle: FileHandle | undefined
  private closed = false

  constructor(path: string) {
    this.path = join(path)
  }

  async load(): Promise<readonly JournalRecord[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const lines = text.split('\n')
    // 末行没有换行符时可能是被杀进程写了一半的残行，一律丢弃。
    const complete = text.endsWith('\n') ? lines.slice(0, -1) : lines.slice(0, -1)
    const records: JournalRecord[] = []
    for (const line of complete) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (typeof parsed !== 'object' || parsed === null) continue
      const batch = (parsed as BatchLine).batch
      if (!Array.isArray(batch)) continue
      for (const record of batch) {
        if (typeof record === 'object' && record !== null && typeof (record as { t?: unknown }).t === 'string') {
          records.push(record)
        }
      }
    }
    return records
  }

  async append(records: readonly JournalRecord[]): Promise<void> {
    if (this.closed) throw new Error('FileJournalBackend is closed')
    if (records.length === 0) return
    const handle = await this.ensureHandle()
    const line = `${JSON.stringify({ batch: records } satisfies BatchLine)}\n`
    await handle.write(line)
    await handle.sync()
  }

  async flush(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return
    await handle.sync()
  }

  async close(): Promise<void> {
    this.closed = true
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) await handle.close()
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (this.handle !== undefined) return this.handle
    const dir = dirname(this.path)
    if (dir.length > 0) await mkdir(dir, { recursive: true })
    const handle = await open(this.path, 'a')
    this.handle = handle
    return handle
  }
}

/** 便捷路径：`<root>/<name>-<suffix>.ndjson`。 */
export function fileJournalPath(root: string, name = 'session-store', suffix = ''): string {
  return join(root, suffix.length === 0 ? `${name}.ndjson` : `${name}-${suffix}.ndjson`)
}
