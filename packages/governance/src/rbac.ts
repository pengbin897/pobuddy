import { PobuddyError } from '@pobuddy/protocol'
import type { AdminRole, Permission } from './types.ts'

const READ_ONLY: readonly Permission[] = [
  'dashboard:read',
  'members:read',
  'devices:read',
  'workers:read',
  'capabilities:read',
  'policies:read',
  'gateway:read',
  'sessions:read',
  'audit:read',
  'resources:read',
  'experts:read',
  'connectors:read',
  'approvals:read',
  'artifacts:read',
  'system:read',
  'boundary:read',
]

const OPERATOR: readonly Permission[] = [...READ_ONLY, 'sessions:operate', 'approvals:decide']

const ADMIN: readonly Permission[] = [
  ...OPERATOR,
  'members:write',
  'devices:write',
  'workers:write',
  'capabilities:write',
  'policies:write',
  'gateway:write',
  'quotas:write',
  'quota:check',
  'resources:write',
  'experts:write',
  'experts:publish',
  'connectors:write',
  'artifacts:write',
  'system:write',
  'audit:export',
]

const OWNER: readonly Permission[] = [...ADMIN, 'policies:rollback', 'system:contracts']

export const ROLE_PERMISSIONS: Readonly<Record<AdminRole, readonly Permission[]>> = {
  viewer: READ_ONLY,
  member: OPERATOR,
  admin: ADMIN,
  owner: OWNER,
}

export function permissionsFor(role: AdminRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role]
}

export function can(role: AdminRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission)
}

export function assertCan(role: AdminRole, permission: Permission): void {
  if (!can(role, permission)) {
    throw new PobuddyError('ADMIN_FORBIDDEN', `role ${role} cannot ${permission}`, {
      detail: { role, permission },
    })
  }
}

/** 管理台权限边界（功能清单 §12）。 */
export const ADMIN_BOUNDARIES: readonly string[] = [
  '不显示 provider / MCP 凭证明文；OIDC 客户端密钥只暴露“已配置”状态。',
  '不提供绕过审批、编辑 transcript、伪造租约、直接写提交线的能力。',
  'local 会话只显示元数据与弱投影，并明确标注“不可信”。',
  '所有监管操作（强制停止、归档、撤权、策略变更、资源升级）都生成审计事件。',
  '管理台只读查看 managed 会话投影，不能替成员提交输入或替审批人放行。',
  '策略未登记或能力未注册一律 fail-closed，不存在“默认允许”的隐式路径。',
] as const

/** 明确拒绝、且必须留痕的管理端越权尝试。 */
export const BOUNDARY_DENIED_ACTIONS: readonly string[] = [
  'sessions.entries.write',
  'sessions.transcript.edit',
  'sessions.lease.force',
  'approvals.bypass',
  'audit.mutate',
  'credentials.reveal',
] as const
