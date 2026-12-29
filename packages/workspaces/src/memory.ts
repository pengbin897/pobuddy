import type { Workspace, WorkspaceId } from '@pobuddy/protocol'
import type { WorkspaceStore } from './types.ts'

/** 内存后端：测试与无 dataDir 模式；进程退出即丢。 */
export class MemoryWorkspaceStore implements WorkspaceStore {
  private readonly records = new Map<WorkspaceId, Workspace>()

  async list(owner: string, options: { includeDeleted?: boolean } = {}): Promise<Workspace[]> {
    return [...this.records.values()]
      .filter((workspace) => workspace.owner === owner)
      .filter((workspace) => options.includeDeleted === true || workspace.status === 'active')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  async get(id: WorkspaceId): Promise<Workspace | null> {
    return this.records.get(id) ?? null
  }

  async findByPath(owner: string, canonicalPath: string): Promise<Workspace | null> {
    for (const workspace of this.records.values()) {
      if (workspace.owner === owner && workspace.path === canonicalPath) return workspace
    }
    return null
  }

  async create(workspace: Workspace): Promise<Workspace> {
    const existing = await this.findByPath(workspace.owner, workspace.path)
    if (existing !== null) throw new Error(`workspace path already registered: ${workspace.path}`)
    this.records.set(workspace.id, workspace)
    return workspace
  }

  async update(workspace: Workspace): Promise<Workspace> {
    this.records.set(workspace.id, workspace)
    return workspace
  }

  async close(): Promise<void> {
    // 无资源需要释放。
  }
}
