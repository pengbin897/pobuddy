/** 统一错误码。分层前缀便于审计与告警分流。 */
export type PobuddyErrorCode =
  // 存储层
  | 'STORE_SESSION_NOT_FOUND'
  | 'STORE_SESSION_EXISTS'
  | 'STORE_WRITER_HELD'
  | 'STORE_WRITER_LOST'
  | 'STORE_STALE_EPOCH'
  | 'STORE_DOCUMENT_VERSION_CONFLICT'
  | 'STORE_COMMIT_FAILED'
  | 'STORE_CORRUPT_LOG'
  // 任务层
  | 'TASK_NOT_FOUND'
  | 'TASK_ATTEMPTS_EXHAUSTED'
  | 'TASK_INVALID_TRANSITION'
  // 内核层
  | 'KERNEL_UNAVAILABLE'
  | 'KERNEL_BOOT_FAILED'
  | 'KERNEL_AGENT_FAILED'
  | 'KERNEL_EVICTED'
  // 网关层
  | 'GATEWAY_UNAUTHORIZED'
  | 'GATEWAY_RATE_LIMITED'
  | 'GATEWAY_UPSTREAM_FAILED'
  | 'GATEWAY_ABORTED'
  | 'GATEWAY_TIMEOUT'
  | 'GATEWAY_CONFIG_STALE'
  // 输出层：模型在本轮达到单次输出上限被截断（不是传输失败）
  | 'OUTPUT_TRUNCATED'
  // 模型目录/Provider（管理端 §6）
  | 'MODEL_NOT_FOUND'
  | 'MODEL_NOT_VISIBLE'
  | 'MODEL_DISABLED'
  | 'MODEL_CONTEXT_EXCEEDED'
  | 'PROVIDER_UNAUTHORIZED'
  | 'PROVIDER_UNREACHABLE'
  | 'PROVIDER_MODEL_NOT_FOUND'
  | 'SECRET_STORE_UNAVAILABLE'
  // 接入层
  | 'ATTACH_RESYNC_REQUIRED'
  | 'ATTACH_FORBIDDEN'
  | 'ATTACH_BAD_FRAME'
  // 执行端
  | 'EXEC_UNAVAILABLE'
  | 'EXEC_TIMEOUT'
  | 'EXEC_CANCELLED'
  | 'EXEC_REMOTE_ERROR'
  // 治理/管理台
  | 'ADMIN_UNAUTHORIZED'
  | 'ADMIN_FORBIDDEN'
  | 'ADMIN_POLICY_DENIED'
  | 'ADMIN_READ_ONLY'
  | 'ADMIN_NOT_FOUND'
  | 'ADMIN_CONFLICT'
  | 'QUOTA_EXCEEDED'
  // 连接器 / MCP（M2–M7）
  | 'CONNECTOR_NOT_FOUND'
  | 'CONNECTOR_DISABLED'
  | 'CONNECTOR_NOT_CONNECTED'
  | 'CONNECTOR_NOT_AUTHORIZED'
  | 'MCP_TIMEOUT'
  | 'MCP_ABORTED'
  | 'MCP_TOOL_FAILED'
  // 共享资源 / 技能包（S1–S7）
  | 'RESOURCE_NOT_FOUND'
  | 'RESOURCE_NOT_AUTHORIZED'
  | 'RESOURCE_OFFLINE'
  | 'SKILL_NOT_FOUND'
  | 'SKILL_NOT_MOUNTED'
  | 'SKILL_NOT_AUTHORIZED'
  | 'SKILL_DISABLED'
  | 'SKILL_INTEGRITY_FAILED'
  | 'SKILL_SCRIPTS_DISABLED'
  | 'SKILL_EXECUTION_DISABLED'
  // 产物 / Artifact Store（O1–O4）
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_EXPIRED'
  | 'ARTIFACT_QUOTA_EXCEEDED'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_INTEGRITY_FAILED'
  | 'ARTIFACT_TICKET_INVALID'
  | 'ARTIFACT_BAD_REQUEST'
  | 'OFFICE_SPEC_INVALID'
  | 'OFFICE_LIMIT_EXCEEDED'
  | 'OFFICE_UNSUPPORTED_FORMAT'
  | 'OFFICE_BUSY'
  | 'OFFICE_TIMEOUT'
  | 'OFFICE_COMPILE_FAILED'
  | 'OFFICE_DISABLED'
  // 专家 / 自定义 Agent（E1–E8）
  | 'EXPERT_NOT_FOUND'
  | 'EXPERT_OFFLINE'
  | 'EXPERT_NOT_AUTHORIZED'
  | 'EXPERT_NOT_READY'
  | 'EXPERT_GENERATE_FAILED'
  // 权限模式（设计 §5）
  | 'PERMISSION_MODE_INVALID'
  | 'PERMISSION_MODE_DENIED'
  | 'PERMISSION_CONFIRM_REQUIRED'
  // 工作区（设计 §4.7）
  | 'WORKSPACE_NOT_FOUND'
  | 'WORKSPACE_NAME_INVALID'
  | 'WORKSPACE_LIMIT_EXCEEDED'
  | 'WORKSPACE_PATH_UNAVAILABLE'
  | 'WORKSPACE_DELETED'
  // 附件 / 上传（设计 §6.7）
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_EMPTY'
  | 'UPLOAD_TOO_LARGE'
  | 'UPLOAD_QUOTA_EXCEEDED'
  | 'UPLOAD_UNSUPPORTED_TYPE'
  | 'UPLOAD_DECODE_FAILED'
  | 'UPLOAD_ENCRYPTED'
  | 'UPLOAD_EXTRACT_FAILED'
  | 'UPLOAD_EXTRACT_TIMEOUT'
  | 'UPLOAD_ARCHIVE_UNSAFE'
  | 'UPLOAD_VISION_UNAVAILABLE'
  // 通用
  | 'BAD_REQUEST'
  | 'NOT_IMPLEMENTED'

export interface PobuddyErrorShape {
  readonly code: PobuddyErrorCode
  readonly message: string
  /** 是否值得按重试策略重试。 */
  readonly retryable: boolean
  readonly detail?: unknown
}

export class PobuddyError extends Error implements PobuddyErrorShape {
  readonly code: PobuddyErrorCode
  readonly retryable: boolean
  readonly detail?: unknown

  constructor(code: PobuddyErrorCode, message: string, options: { retryable?: boolean; detail?: unknown; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PobuddyError'
    this.code = code
    this.retryable = options.retryable ?? false
    if (options.detail !== undefined) this.detail = options.detail
  }

  toShape(): PobuddyErrorShape {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    }
  }
}

export function isPobuddyError(error: unknown): error is PobuddyError {
  return error instanceof PobuddyError
}

export function toErrorShape(error: unknown): PobuddyErrorShape {
  if (error instanceof PobuddyError) return error.toShape()
  if (error instanceof Error) {
    return { code: 'BAD_REQUEST', message: error.message, retryable: false }
  }
  return { code: 'BAD_REQUEST', message: String(error), retryable: false }
}
