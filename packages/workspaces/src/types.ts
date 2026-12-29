import type { Workspace, WorkspaceId, WorkspaceKind } from '@pobuddy/protocol'

/**
 * 工作区存储契约（设计 §4.3）。
 *
 * 只做记录读写，不做路径判定与配额：这些属于服务层语义，换后端不应改变行为。
 * 后端实现必须保证 `id` 唯一、`(owner, path)` 唯一。
 */
export interface WorkspaceStore {
  list(owner: string, options?: { includeDeleted?: boolean }): Promise<Workspace[]>
  get(id: WorkspaceId): Promise<Workspace | null>
  findByPath(owner: string, canonicalPath: string): Promise<Workspace | null>
  create(workspace: Workspace): Promise<Workspace>
  update(workspace: Workspace): Promise<Workspace>
  close(): Promise<void>
}

export interface NewWorkspaceInput {
  readonly owner: string
  readonly path: string
  readonly name: string
  readonly kind: WorkspaceKind
  readonly now: string
}

/** 端侧工作区视图：不含绝对路径，只保留展示与归属字段。 */
export interface WorkspaceView {
  readonly id: string
  readonly name: string
  readonly kind: WorkspaceKind
  readonly scope: 'server' | 'device'
  /** 目录是否存在（读时计算，不落库）。 */
  readonly status: 'ok' | 'missing'
  readonly sessionCount: number
  readonly lastActiveAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
}
