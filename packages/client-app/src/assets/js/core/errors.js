import { formatContext, formatCountdown, formatTokens } from './format.js'

/** 端侧统一错误：只保留归一化字段，不携带上游响应原文。 */
export class ClientError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'ClientError'
    this.code = code
    this.status = Number(options.status ?? 0)
    this.retryable = options.retryable === true
    this.detail = options.detail
    this.retryAfterSeconds = options.retryAfterSeconds ?? null
  }
}

const COPY = {
  MODEL_NOT_VISIBLE: {
    title: '模型不可用或未授权',
    message: '该模型对当前账号不可见。',
    action: '刷新模型列表、选择其他模型，或联系管理员。',
  },
  MODEL_DISABLED: {
    title: '模型已停用，请选择其他模型',
    message: '模型或 Provider 已被管理员停用。',
    action: '新建会话并选择其他模型；不会自动切换。',
  },
  MODEL_NOT_FOUND: {
    title: '模型已下线',
    message: '模型目录中已不存在该模型。',
    action: '刷新模型列表后重新选择。',
  },
  MODEL_CONTEXT_EXCEEDED: {
    title: '输入超出模型窗口',
    message: '请压缩会话或减小输入；不会自动截断。',
    action: '压缩历史、减少输入，或新建会话。',
  },
  QUOTA_EXCEEDED: {
    title: '配额已用尽',
    message: '请等待配额窗口恢复后重试。',
    action: '按倒计时重试；不会自动重试。',
  },
  GATEWAY_RATE_LIMITED: {
    title: '请求过于频繁，请稍后重试',
    message: '网关正在限流。',
    action: '按提示等待后重试。',
  },
  GATEWAY_CONFIG_STALE: {
    title: '服务端模型配置同步中，暂不可提交',
    message: '配置同步完成后自动恢复。',
    action: '稍后重试；期间不会排队。',
  },
  PROVIDER_UNREACHABLE: {
    title: '模型服务暂不可用',
    message: 'Provider 暂时不可达。',
    action: '稍后重试；不会切换模型或 Provider。',
  },
  PROVIDER_MODEL_NOT_FOUND: {
    title: '上游模型 ID 配置有误',
    message: 'Provider 不识别当前模型配置中的 API 模型 ID。',
    action: '请联系管理员核对模型配置中的 API 模型 ID；不会自动切换模型。',
  },
  GATEWAY_UPSTREAM_FAILED: {
    title: '模型服务暂不可用',
    message: '上游模型服务返回失败。',
    action: '稍后重试；不会切换模型或 Provider。',
  },
  GATEWAY_UNAUTHORIZED: {
    title: '调用凭据无效',
    message: '内部错误，请重试或联系管理员。',
    action: '重试一次；仍失败请联系管理员。',
  },
  ADMIN_READ_ONLY: {
    title: '服务端只读维护中',
    message: '控制面处于降级只读状态。',
    action: '恢复后重新提交；不会自动重放。',
  },
  ATTACH_FORBIDDEN: {
    title: '会话不存在或无权访问',
    message: '请返回会话列表。',
    action: '返回列表；不提示会话是否存在。',
  },
  PERMISSION_MODE_DENIED: {
    title: '组织策略不允许该权限模式',
    message: '当前角色或合规等级不能使用完全控制权限。',
    action: '保持默认权限，或联系管理员调整策略。',
  },
  PERMISSION_MODE_INVALID: {
    title: '权限模式不合法',
    message: '只支持默认权限与完全控制权限。',
    action: '刷新页面后重新选择。',
  },
  PERMISSION_CONFIRM_REQUIRED: {
    title: '需要确认风险后才能开启',
    message: '完全控制权限必须先勾选风险确认。',
    action: '重新选择并完成确认。',
  },
  WORKSPACE_NOT_FOUND: {
    title: '工作区不存在或无权访问',
    message: '工作区可能已被删除，或属于其他账号。',
    action: '刷新工作区列表后重新选择。',
  },
  WORKSPACE_NAME_INVALID: {
    title: '工作区名称不合法',
    message: '请输入 1–40 个字符，不能只包含空白。',
    action: '修改名称后重试。',
  },
  WORKSPACE_LIMIT_EXCEEDED: {
    title: '工作区数量已达上限',
    message: '最多 50 个工作区。',
    action: '先删除不再使用的工作区，再新建。',
  },
  WORKSPACE_PATH_UNAVAILABLE: {
    title: '工作区目录暂不可用',
    message: '服务端无法访问该工作区目录。',
    action: '稍后重试，或联系管理员检查存储。',
  },
  WORKSPACE_DELETED: {
    title: '工作区已删除',
    message: '该工作区已被删除，不能用于新建会话。',
    action: '选择其他工作区或新建一个。',
  },
  UPLOAD_NOT_FOUND: {
    title: '附件不存在或无权访问',
    message: '附件可能已过期，或不属于当前会话。',
    action: '重新上传该文件。',
  },
  UPLOAD_EMPTY: {
    title: '文件内容为空',
    message: '空文件不会进入附件库。',
    action: '选择有内容的文件后重试。',
  },
  UPLOAD_TOO_LARGE: {
    title: '文件超过大小上限',
    message: '请压缩或拆分后重试。',
    action: '压缩包可按需拆分，或改用文本粘贴。',
  },
  UPLOAD_QUOTA_EXCEEDED: {
    title: '附件空间不足',
    message: '已达到成员附件配额。',
    action: '删除不再需要的附件后再上传。',
  },
  UPLOAD_UNSUPPORTED_TYPE: {
    title: '暂不支持该文件类型',
    message: '支持文本、图片、Word/Excel/PPT 与 ZIP/TAR。',
    action: '转换格式或只粘贴关键内容。',
  },
  UPLOAD_DECODE_FAILED: {
    title: '文本解码失败',
    message: '文件不是有效的 UTF-8 文本。',
    action: '另存为 UTF-8 后重试。',
  },
  UPLOAD_ENCRYPTED: {
    title: '文件已加密',
    message: '带密码的 Office 文档无法解析。',
    action: '解除密码保护后重新上传。',
  },
  UPLOAD_EXTRACT_FAILED: {
    title: '附件解析失败',
    message: '未能从该文件提取可读内容。',
    action: '重试、转换格式，或下载后自行查看。',
  },
  UPLOAD_EXTRACT_TIMEOUT: {
    title: '附件解析超时',
    message: '文件过大或结构过于复杂。',
    action: '拆分压缩包或缩小文件后重试。',
  },
  UPLOAD_ARCHIVE_UNSAFE: {
    title: '压缩包被拒绝',
    message: '包含路径穿越、符号链接或超限条目。',
    action: '重新打包为普通文件后上传。',
  },
  UPLOAD_VISION_UNAVAILABLE: {
    title: '当前模型不支持图片',
    message: '该模型没有视觉能力。',
    action: '移除图片，或改用支持图片的模型新建会话。',
  },
  STORE_SESSION_NOT_FOUND: {
    title: '会话不存在或无权访问',
    message: '请返回会话列表。',
    action: '返回列表。',
  },
  ADMIN_UNAUTHORIZED: {
    title: '登录已失效',
    message: '请重新选择测试账号。',
    action: '重新选择账号。',
  },
  NETWORK_UNAVAILABLE: {
    title: '连接中断，当前只读',
    message: '已渲染内容保留，恢复后自动续传。',
    action: '等待自动重连，或点击重试。',
  },
  KERNEL_AGENT_FAILED: {
    title: '本轮执行失败',
    message: '可以重试或联系管理员。',
    action: '重试。',
  },
  BAD_REQUEST: {
    title: '请求不合法',
    message: '请检查输入后重试。',
    action: '修正后重试；不会自动重试。',
  },
  UNKNOWN: {
    title: '操作失败',
    message: '请重试或联系管理员。',
    action: '重试；仍失败请联系管理员。',
  },
}

export function normalizeError(error) {
  if (error instanceof ClientError) return error
  if (error !== null && typeof error === 'object') {
    const shape = error
    if (typeof shape.code === 'string') {
      return new ClientError(shape.code, String(shape.message ?? shape.code), {
        status: Number(shape.status ?? 0),
        retryable: shape.retryable === true,
        detail: shape.detail,
        retryAfterSeconds: readRetryAfter(shape),
      })
    }
  }
  return new ClientError('UNKNOWN', error instanceof Error ? error.message : String(error ?? 'unknown'))
}

export function describeError(input) {
  const error = normalizeError(input)
  const copy = COPY[error.code] ?? COPY.UNKNOWN
  return {
    code: error.code,
    title: copy.title,
    message: copy.message,
    action: copy.action,
    detail: contextDetail(error),
    retryable: error.retryable,
    retryAfterSeconds: error.retryAfterSeconds,
    retryAfterText:
      error.retryAfterSeconds !== null && error.retryAfterSeconds > 0
        ? formatCountdown(error.retryAfterSeconds)
        : null,
  }
}

export function isModelError(code) {
  return code === 'MODEL_NOT_VISIBLE' || code === 'MODEL_DISABLED' || code === 'MODEL_NOT_FOUND' || code === 'PROVIDER_MODEL_NOT_FOUND'
}

export function isAuthError(code) {
  return code === 'ADMIN_UNAUTHORIZED' || code === 'ATTACH_FORBIDDEN' || code === 'STORE_SESSION_NOT_FOUND'
}

function contextDetail(error) {
  if (error.code !== 'MODEL_CONTEXT_EXCEEDED') return null
  const detail = error.detail
  if (detail === null || typeof detail !== 'object') return null
  const estimated = Number(detail.estimatedInputTokens)
  const window = Number(detail.contextWindow)
  const reserved = Number(detail.reservedOutputTokens)
  if (!Number.isFinite(estimated) || !Number.isFinite(window)) return null
  return `约 ${formatTokens(estimated)} tokens，窗口 ${formatContext(window)}，预留输出 ${formatTokens(reserved)}`
}

function readRetryAfter(shape) {
  if (Number.isFinite(shape.retryAfterSeconds)) return Number(shape.retryAfterSeconds)
  const detail = shape.detail
  if (detail === null || typeof detail !== 'object') return null
  if (Number.isFinite(detail.retryAfterSeconds)) return Number(detail.retryAfterSeconds)
  const decision = detail.decision
  if (decision !== null && typeof decision === 'object' && Number.isFinite(decision.retryAfterSeconds)) {
    return Number(decision.retryAfterSeconds)
  }
  return null
}
