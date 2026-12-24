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
  | 'GATEWAY_CONFIG_STALE'
  // 模型目录/Provider（管理端 §6）
  | 'MODEL_NOT_FOUND'
  | 'MODEL_NOT_VISIBLE'
  | 'MODEL_DISABLED'
  | 'MODEL_CONTEXT_EXCEEDED'
  | 'PROVIDER_UNAUTHORIZED'
  | 'PROVIDER_UNREACHABLE'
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
