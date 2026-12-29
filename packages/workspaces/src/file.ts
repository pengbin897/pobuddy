import { readFile, rename, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Workspace, WorkspaceId } from '@pobuddy/protocol'
import type { WorkspaceStore } from './types.ts'

interface Snapshot {
  readonly version: 1
  readonly workspaces: readonly Workspace[]
}

/**
 * 文件后端：`<dir>/workspaces.json`，临时文件 + rename 原子替换。
 *
 * 写入串行化，避免并发创建把同一条记录互相覆盖；读取以磁盘为准。
 * 多实例部署需要共享库（见设计 §4.3），本实现面向单控制面。
 */
export class FileWorkspaceStore implements WorkspaceStore {
  private readonly file: string
  private readonly log: (line: string) => void
  private records: Workspace[] = []
  private loaded = false
  private tail: Promise<unknown> = Promise.resolve()

  private constructor(file: string, log: (line: string) => void) {
    this.file = file
    this.log = log
  }

  static async open(options: { dir: string; logger?: (line: string) => void }): Promise<FileWorkspaceStore> {
    const store = new FileWorkspaceStore(join(options.dir, 'workspaces.json'), options.logger ?? (() => undefined))
    await store.load()
    return store
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as Snapshot
      if (Array.isArray(parsed?.workspaces)) this.records = [...parsed.workspaces]
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') this.log(`workspaces.load_failed ${String(error)}`)
    }
    this.loaded = true
  }

  async list(owner: string, options: { includeDeleted?: boolean } = {}): Promise<Workspace[]> {
    return this.records
      .filter((workspace) => workspace.owner === owner)
      .filter((workspace) => options.includeDeleted === true || workspace.status === 'active')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  async get(id: WorkspaceId): Promise<Workspace | null> {
    return this.records.find((workspace) => workspace.id === id) ?? null
  }

  async findByPath(owner: string, canonicalPath: string): Promise<Workspace | null> {
    return this.records.find((workspace) => workspace.owner === owner && workspace.path === canonicalPath) ?? null
  }

  async create(workspace: Workspace): Promise<Workspace> {
    await this.enqueue(async () => {
      const duplicate = this.records.find(
        (item) => item.owner === workspace.owner && item.path === workspace.path,
      )
      if (duplicate !== undefined) throw new Error(`workspace path already registered: ${workspace.path}`)
      this.records = [...this.records, workspace]
      await this.persist()
    })
    return workspace
  }

  async update(workspace: Workspace): Promise<Workspace> {
    await this.enqueue(async () => {
      this.records = this.records.map((item) => (item.id === workspace.id ? workspace : item))
      await this.persist()
    })
    return workspace
  }

  async close(): Promise<void> {
    await this.tail.catch(() => undefined)
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.tail.then(task)
    this.tail = run.catch(() => undefined)
    return run
  }

  private async persist(): Promise<void> {
    const snapshot: Snapshot = { version: 1, workspaces: this.records }
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    await rename(temp, this.file)
  }
}
