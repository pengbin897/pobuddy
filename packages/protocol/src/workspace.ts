/**
 * 工作区（设计 `端侧APP工作区权限与文件上传设计.md` §4）。
 *
 * 工作区是平台实体，不随路径变化：`id` 创建后不变，`path` 只在创建时 canonical
 * 一次，之后不再改写。会话通过不可变 `workspaceId` 归属工作区，`agent.cwd`
 * 在创建时取自工作区路径，二者必须一致。
 */
export type WorkspaceId = string

/** `default` 为成员默认工作区（同一成员最多一个 active），`custom` 为手动创建。 */
export type WorkspaceKind = 'default' | 'custom'

/** 阶段 1 只实现 server：工作区根在控制面数据目录内。 */
export type WorkspaceScope = 'server' | 'device'

export type WorkspaceStatus = 'active' | 'deleted'

export interface Workspace {
  readonly id: WorkspaceId
  readonly owner: string
  readonly name: string
  readonly kind: WorkspaceKind
  readonly scope: WorkspaceScope
  /** server-scope 为 canonical 绝对路径；不下发端侧。 */
  readonly path: string
  readonly deviceId?: string
  readonly status: WorkspaceStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt?: string
}

export function isWorkspaceId(value: unknown): value is WorkspaceId {
  return typeof value === 'string' && /^ws-[0-9a-f-]{8,}$/i.test(value)
}

export const WORKSPACE_NAME_MAX = 40
export const WORKSPACE_LIMIT_PER_MEMBER = 50

/**
 * 展示名清洗：去控制字符、压缩空白、截断到 40 字符。
 * 返回空串表示名称不可用（调用方按 `WORKSPACE_NAME_INVALID` 拒绝）。
 */
export function normalizeWorkspaceName(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return ''
  return cleaned.slice(0, WORKSPACE_NAME_MAX)
}
