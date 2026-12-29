import type { SessionId, UserId } from './ids.ts'
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from './permission.ts'

/**
 * Agent 运行配置。设计 §3.2「kernel 配置即数据」：这些值来自 Session Document，
 * 每次 run 前解析校验，客户端不能直接传 kernel 构造参数。
 */
export interface AgentConfig {
  readonly model: string
  /** 思考级别；未设置时使用适配器/模型默认值。 */
  readonly reasoningEffort?: string
  /** 允许的工具集（工具命名空间，如 `fs.*`、`bash`）。 */
  readonly tools: readonly string[]
  /** 会话工作目录声明；远程执行端只拿到句柄，不拿到路径全部信息。 */
  readonly cwd: string
  /** system prompt 覆盖；未设置时使用组合层默认值。 */
  readonly systemPrompt?: string
}

/**
 * 专家（AgentProfile）绑定（E3）。
 *
 * 创建会话时把专家与发布版本写进 Document：系统提示、模型与工具集都已固化在
 * `agent` 里，后续管理端发布新版本不会改变本会话；`version` 只用于展示与追溯。
 */
export interface ExpertBinding {
  readonly id: string
  readonly version: string
}

export type SessionStatus = 'active' | 'idle' | 'closed' | 'archived'

/**
 * 执行模式（设计 §3.8）。M1 只允许 managed；local 为阶段 5 的例外通道，
 * 这里保留字段以便策略层与审计层提前按此维度建模。
 */
export type ExecutionMode = 'managed' | 'local'

/** 放置声明（设计 §3.3 二维路由的放置维度）。M1 只记录，不参与路由。 */
export interface Placement {
  readonly pool?: string
  readonly desktop?: UserId
}

export interface UsageCounter {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly requests: number
}

export interface ProviderBinding {
  /** 上游 provider 侧的会话/会话前缀标识，用于上下文缓存等优化。 */
  readonly providerSessionId?: string
  readonly updatedAt?: string
}

/**
 * Document：类型化 JSON 状态（设计 §3.1）。
 * `version` 每次提交 +1，写入须带 `expectedVersion` 走 CAS，冲突返回
 * `STORE_DOCUMENT_VERSION_CONFLICT` 由调用方重读重试。
 */
export interface SessionDocument {
  readonly sessionId: SessionId
  readonly version: number
  readonly agent: AgentConfig
  readonly status: SessionStatus
  readonly executionMode: ExecutionMode
  /**
   * 权限模式：创建时写入，之后只能通过切权 API 走 CAS 修改。
   * 旧文档没有该字段，读取时用 `permissionModeOf` 归一为 `default`。
   */
  readonly permissionMode?: PermissionMode
  /**
   * 工作区归属（设计 §4.2）：创建时写入、之后不可变；省略表示旧会话或未分组。
   * 读取时仍校验 `workspace.path === agent.cwd`，不一致按损坏处理，不静默归组。
   */
  readonly workspaceId?: string
  readonly owner: UserId
  /** 端侧展示标题；创建时可由调用方提供，缺省由端侧 API 从首条消息派生。 */
  readonly title?: string
  readonly placement?: Placement
  readonly provider?: ProviderBinding
  /** 绑定专家（E3）；创建后不可改，版本随 Document 固化。 */
  readonly expert?: ExpertBinding
  readonly usage: UsageCounter
  readonly createdAt: string
  readonly updatedAt: string
}

export const EMPTY_USAGE: UsageCounter = { inputTokens: 0, outputTokens: 0, requests: 0 }

export function createDocument(input: {
  sessionId: SessionId
  owner: UserId
  agent: AgentConfig
  now: string
  executionMode?: ExecutionMode
  permissionMode?: PermissionMode
  workspaceId?: string
  title?: string
  expert?: ExpertBinding
}): SessionDocument {
  return {
    sessionId: input.sessionId,
    version: 0,
    agent: input.agent,
    status: 'active',
    executionMode: input.executionMode ?? 'managed',
    permissionMode: input.permissionMode ?? DEFAULT_PERMISSION_MODE,
    ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    owner: input.owner,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.expert === undefined ? {} : { expert: input.expert }),
    usage: EMPTY_USAGE,
    createdAt: input.now,
    updatedAt: input.now,
  }
}

/** 旧文档缺省权限模式时按 `default` 处理；这是读路径的唯一归一入口。 */
export function permissionModeOf(document: Pick<SessionDocument, 'permissionMode'>): PermissionMode {
  return document.permissionMode ?? DEFAULT_PERMISSION_MODE
}

/** CAS 写入信封：`expectedVersion` 必须等于存储中当前版本。 */
export interface DocumentMutation {
  readonly expectedVersion: number
  readonly next: SessionDocument
}

export function withDocumentVersion(document: SessionDocument, next: Partial<Omit<SessionDocument, 'sessionId' | 'version' | 'createdAt'>>, now: string): SessionDocument {
  return {
    ...document,
    ...next,
    sessionId: document.sessionId,
    createdAt: document.createdAt,
    version: document.version + 1,
    updatedAt: now,
  }
}
