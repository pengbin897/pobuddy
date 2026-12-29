import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { UploadId, UploadRecord } from '@pobuddy/protocol'
import type { UploadStore } from './types.ts'

interface Snapshot {
  readonly version: 1
  readonly uploads: readonly UploadRecord[]
}

/**
 * 文件后端：`<dir>/uploads.json`，临时文件 + rename 原子替换。
 *
 * 记录量按会话配额有界（成员 2 GiB / 单个 50 MiB 起步），整表进内存可接受；
 * 规模上来后替换为 MySQL 实现、保持本接口不变。
 */
export class FileUploadStore implements UploadStore {
  private readonly file: string
  private readonly log: (line: string) => void
  private records: UploadRecord[] = []
  private loaded = false
  private tail: Promise<unknown> = Promise.resolve()

  private constructor(file: string, log: (line: string) => void) {
    this.file = file
    this.log = log
  }

  static async open(options: { dir: string; logger?: (line: string) => void }): Promise<FileUploadStore> {
    const store = new FileUploadStore(join(options.dir, 'uploads.json'), options.logger ?? (() => undefined))
    await store.load()
    return store
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as Snapshot
      if (Array.isArray(parsed?.uploads)) this.records = [...parsed.uploads]
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') this.log(`uploads.load_failed ${String(error)}`)
    }
    this.loaded = true
  }

  async get(id: UploadId): Promise<UploadRecord | null> {
    return this.records.find((record) => record.id === id) ?? null
  }

  async findByDigest(sessionId: string, digest: string): Promise<UploadRecord | null> {
    return (
      this.records.find(
        (record) => record.sessionId === sessionId && record.digest === digest && record.state !== 'rejected',
      ) ?? null
    )
  }

  async insert(record: UploadRecord): Promise<UploadRecord> {
    await this.mutate(() => {
      this.records = [...this.records, record]
    })
    return record
  }

  async update(record: UploadRecord): Promise<UploadRecord> {
    await this.mutate(() => {
      this.records = this.records.map((item) => (item.id === record.id ? record : item))
    })
    return record
  }

  async listBySession(sessionId: string): Promise<UploadRecord[]> {
    return this.records
      .filter((record) => record.sessionId === sessionId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  async listByOwner(owner: string): Promise<UploadRecord[]> {
    return this.records.filter((record) => record.owner === owner)
  }

  async listAll(): Promise<UploadRecord[]> {
    return [...this.records]
  }

  async delete(id: UploadId): Promise<void> {
    await this.mutate(() => {
      this.records = this.records.filter((record) => record.id !== id)
    })
  }

  async close(): Promise<void> {
    await this.tail.catch(() => undefined)
  }

  private async mutate(action: () => void): Promise<void> {
    const run = this.tail.then(async () => {
      action()
      await this.persist()
    })
    this.tail = run.catch(() => undefined)
    await run
  }

  private async persist(): Promise<void> {
    const snapshot: Snapshot = { version: 1, uploads: this.records }
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    await rename(temp, this.file)
  }
}
