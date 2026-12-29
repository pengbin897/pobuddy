/**
 * 权限模式（设计 `端侧APP工作区权限与文件上传设计.md` §5）。
 *
 * 对用户只暴露两个预设；`sandbox`/`approval` 是派生值，不在会话文档里存两份。
 * 会话文档是唯一真源：创建时写入，切权走 CAS；内核侧只做执行面的物化。
 */
export type PermissionMode = 'default' | 'full-access'

/** 沙箱模式词汇与 DSH 对齐；`danger-full-access` 表示不施加路径围栏。 */
export type PermissionSandbox = 'workspace-write' | 'danger-full-access'

/** 审批语义（预留）：没有审批通道时 `ask` 按拒绝处理，不允许静默放宽。 */
export type PermissionApproval = 'ask' | 'never'

export type PermissionScope = 'workspace' | 'machine'

export interface PermissionPreset {
  readonly id: PermissionMode
  readonly label: string
  readonly description: string
  readonly sandbox: PermissionSandbox
  readonly approval: PermissionApproval
  /** 读边界：`workspace` 只允许会话工作区（及本会话附件视图）。 */
  readonly readScope: PermissionScope
  /** 写边界：`workspace` 只允许会话工作区。 */
  readonly writeScope: PermissionScope
  /** 选择该模式是否需要显式风险确认。 */
  readonly requiresConfirm: boolean
  /** 端侧风险提示；`default` 为 null。 */
  readonly riskNote: string | null
}

export const PERMISSION_PRESETS: readonly PermissionPreset[] = [
  {
    id: 'default',
    label: '默认权限',
    description: '只能读写会话工作区；越界操作被拒绝，不能申请临时放宽。',
    sandbox: 'workspace-write',
    approval: 'ask',
    readScope: 'workspace',
    writeScope: 'workspace',
    requiresConfirm: false,
    riskNote: null,
  },
  {
    id: 'full-access',
    label: '完全控制权限',
    description: '可读写本机文件（仍受治理策略与审计约束），操作不可撤销。',
    sandbox: 'danger-full-access',
    approval: 'never',
    readScope: 'machine',
    writeScope: 'machine',
    requiresConfirm: true,
    riskNote: 'Agent 可读写本机任意文件、可读取其他成员工作区（共享服务器时），操作不可撤销。',
  },
]

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'default'

const PRESETS_BY_ID: ReadonlyMap<PermissionMode, PermissionPreset> = new Map(
  PERMISSION_PRESETS.map((preset) => [preset.id, preset]),
)

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'default' || value === 'full-access'
}

/** 预设查询：未知值回落到默认模式，调用方应先做 `isPermissionMode` 校验。 */
export function permissionPreset(mode: PermissionMode): PermissionPreset {
  return PRESETS_BY_ID.get(mode) ?? (PRESETS_BY_ID.get(DEFAULT_PERMISSION_MODE) as PermissionPreset)
}

export function permissionLabel(mode: PermissionMode): string {
  return permissionPreset(mode).label
}
