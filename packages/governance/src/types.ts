import type { JsonObject, JsonValue, PermissionMode, PermissionPreset } from '@pobuddy/protocol'

/** 管理台角色（功能清单 §2 成员管理）。权限矩阵见 rbac.ts。 */
export type AdminRole = 'owner' | 'admin' | 'member' | 'viewer'

export type Permission =
  | 'dashboard:read'
  | 'members:read'
  | 'members:write'
  | 'devices:read'
  | 'devices:write'
  | 'workers:read'
  | 'workers:write'
  | 'capabilities:read'
  | 'capabilities:write'
  | 'policies:read'
  | 'policies:write'
  | 'policies:rollback'
  | 'gateway:read'
  | 'gateway:write'
  | 'quotas:write'
  | 'quota:check'
  | 'sessions:read'
  | 'sessions:operate'
  | 'audit:read'
  | 'audit:export'
  | 'resources:read'
  | 'resources:write'
  | 'experts:read'
  | 'experts:write'
  | 'experts:publish'
  | 'connectors:read'
  | 'connectors:write'
  | 'approvals:read'
  | 'approvals:decide'
  | 'artifacts:read'
  | 'artifacts:write'
  | 'system:read'
  | 'system:write'
  | 'system:contracts'
  | 'boundary:read'

/** 数据来源：seed=演示台账，api=管理台写入，runtime=运行时上报。 */
export type Origin = 'seed' | 'api' | 'runtime' | 'system'

/**
 * 资源来源（design/管理端WEB功能详细设计.md §0.1）。
 *
 * `builtin` 随代码包发布、不属任何成员，无需挂载与激活即可用；
 * `org` 由管理台登记；`personal` 只存在于成员终端本地。
 * 与 `origin` 并存：`origin` 记录入库方式，`scope` 是治理判定的唯一依据。
 */
export type ResourceScope = 'builtin' | 'org' | 'personal'

/**
 * 读取侧统一口径：缺字段按 `org`，兼容旧快照与 MySQL 数据；
 * 迁移规则同 design §0.1：`origin='seed'` / `'system'` 视为内置。
 */
export function resourceScopeOf(resource: {
  readonly scope?: ResourceScope
  readonly origin?: Origin
}): ResourceScope {
  if (resource.scope !== undefined) return resource.scope
  return resource.origin === 'seed' || resource.origin === 'system' ? 'builtin' : 'org'
}

export type Evidence = 'strong' | 'weak'

export interface Member {
  readonly id: string
  readonly name: string
  readonly email: string
  readonly role: AdminRole
  readonly status: 'active' | 'disabled'
  /** SHA-256(token)。接口响应永不返回该字段。 */
  readonly tokenHash: string | null
  /** 令牌前缀，仅用于排障定位。 */
  readonly tokenHint: string | null
  readonly origin: Origin
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastLoginAt: string | null
  /** 所属团队（S5 授权范围的 team 维度）；缺省表示不加入任何团队。 */
  readonly teams?: readonly string[]
}

export interface IdentityConfig {
  readonly oidcIssuer: string
  readonly oidcClientId: string
  /** 只暴露“是否已配置”，密钥本身不入库、不出接口。 */
  readonly oidcClientSecretSet: boolean
  readonly redirectUri: string
  readonly allowedEmailDomains: readonly string[]
  readonly mfaRequired: boolean
  readonly passwordLoginEnabled: boolean
  readonly sessionTtlMinutes: number
  readonly updatedAt: string
}

export type DeviceKind = 'desktop' | 'headless' | 'ssh'

export interface Device {
  readonly id: string
  readonly name: string
  readonly kind: DeviceKind
  readonly status: 'online' | 'offline' | 'revoked'
  readonly version: string
  readonly os: string
  readonly memberId: string
  readonly lastSeenAt: string | null
  readonly certificateFingerprint: string | null
  readonly createdAt: string
  readonly revokedAt: string | null
  readonly origin: Origin
}

export interface DeviceEnrollment {
  readonly code: string
  readonly memberId: string
  readonly name: string
  readonly kind: DeviceKind
  readonly status: 'pending' | 'approved' | 'denied' | 'expired'
  readonly createdAt: string
  readonly expiresAt: string
  readonly decidedAt: string | null
  readonly decidedBy: string | null
}

export type WorkerKind = 'desktop' | 'headless' | 'ssh' | 'container'
export type FairnessStrategy = 'quota-first' | 'priority-fifo' | 'fifo'

export interface WorkerPool {
  readonly id: string
  readonly name: string
  readonly kind: WorkerKind
  readonly maxConcurrency: number
  readonly queueLimit: number
  readonly queueTimeoutSeconds: number
  readonly fairness: FairnessStrategy
  readonly egressAllowlist: readonly string[]
  readonly imagePolicy: string | null
  readonly recycleAfterCalls: number | null
  readonly draining: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface WorkerRecord {
  readonly id: string
  readonly name: string
  readonly kind: WorkerKind
  readonly poolId: string
  readonly tags: readonly string[]
  readonly capabilities: readonly string[]
  readonly version: string
  readonly capacity: number
  readonly used: number
  readonly pendingCalls: number
  readonly leases: number
  readonly status: 'online' | 'draining' | 'offline'
  readonly contractStatus: 'passed' | 'failed' | 'pending'
  readonly contractCheckedAt: string | null
  /** 瘦执行端不允许加载 kernel 包；为 true 的 worker 一票否决。 */
  readonly kernelLoaded: boolean
  readonly dshVersion: string
  readonly lastHeartbeatAt: string | null
  readonly origin: Origin
  readonly createdAt: string
}

export type TrustLevel = 'trusted' | 'code' | 'device'

/** 能力注册表（功能清单 §4）。未登记或 disabled 一律 fail-closed。 */
export interface Capability {
  readonly name: string
  readonly version: string
  readonly trustLevel: TrustLevel
  readonly allowedPools: readonly string[]
  readonly allowDesktop: boolean
  readonly allowSsh: boolean
  readonly defaultPool: string | null
  readonly enabled: boolean
  readonly denyReason: string | null
  readonly updatedAt: string
  readonly origin: Origin
}

export type DlpScope = 'context-pre' | 'tool-output'

export interface DlpRule {
  readonly id: string
  readonly name: string
  readonly scope: DlpScope
  /** 正则源码（大小写不敏感）。 */
  readonly pattern: string
  readonly action: 'block' | 'redact'
  readonly severity: 'low' | 'medium' | 'high'
  readonly enabled: boolean
  readonly falsePositiveAppeal: boolean
  readonly updatedAt: string
}

export interface ApprovalPolicy {
  readonly enabled: boolean
  /** 需要审批的信任级别（能力注册表的 trustLevel）。 */
  readonly requireFor: readonly TrustLevel[]
  /** 工具名模式（前缀/通配），命中即审批。 */
  readonly toolPatterns: readonly string[]
  readonly approvers: readonly string[]
  /** 审批人 → 代理人。 */
  readonly delegates: Readonly<Record<string, readonly string[]>>
  readonly timeoutSeconds: number
  /** 超时一律拒绝（fail-closed），不接受“默认放行”。 */
  readonly timeoutAction: 'deny'
  readonly updatedAt: string
}

export interface HighCompliancePolicy {
  readonly forceContainer: boolean
  readonly egressAllowlist: boolean
  readonly allowDesktop: boolean
  readonly allowSsh: boolean
  readonly allowLocal: boolean
}

export interface RoutingPolicy {
  readonly failClosed: boolean
  readonly defaultDeny: boolean
  readonly highCompliance: HighCompliancePolicy
  readonly updatedAt: string
}

export interface EgressPolicy {
  readonly containerMode: 'allowlist'
  readonly containerAllowlist: readonly string[]
  /** 设备类仅审批 + 审计，明确不承诺强制网络边界。 */
  readonly deviceMode: 'approval-audit'
  readonly deviceBoundaryEnforced: boolean
  readonly updatedAt: string
}

export interface PersonalModePolicy {
  readonly enabled: boolean
  readonly allowedMembers: readonly string[]
  readonly requiresOwnDevice: boolean
  readonly updatedAt: string
}

/**
 * 权限模式策略（设计 §5.5）。
 *
 * 默认放开两个预设；`full-access` 还可以被角色与合规等级收紧。
 * 这里只表达"允许不允许"，具体沙箱边界由执行面（工具 PEP）负责。
 */
export interface PermissionPolicy {
  readonly allowedModes: readonly PermissionMode[]
  readonly fullAccessMinRole: 'member' | 'admin' | 'owner'
  readonly denyFullAccessForHighCompliance: boolean
  readonly updatedAt: string
}

/** 端侧权限菜单项：预设 + 当前成员是否可用与原因。 */
export interface MemberPermissionModeView extends PermissionPreset {
  readonly allowed: boolean
  readonly denyReason: string | null
}

export interface PolicyBundle {
  readonly dlp: readonly DlpRule[]
  readonly approval: ApprovalPolicy
  readonly routing: RoutingPolicy
  readonly egress: EgressPolicy
  readonly personal: PersonalModePolicy
  readonly permission: PermissionPolicy
}

export interface PolicyVersion {
  readonly version: number
  readonly checksum: string
  readonly message: string
  readonly createdAt: string
  readonly createdBy: string
  readonly bundle: PolicyBundle
}

export type ProviderStatus = 'enabled' | 'disabled'
export type ProviderHealth = 'ok' | 'degraded' | 'unknown'

/**
 * LLM Provider（管理端 §6.4）。
 *
 * 只保存非敏感配置；密钥由 `SecretStore` 单独托管，记录里只留“是否已配置”与末 4 位提示，
 * 因此列表、审计、导出都能安全下发展示。
 */
export interface ProviderRecord {
  readonly id: string
  readonly name: string
  readonly vendor: 'openai-compatible'
  readonly baseUrl: string
  readonly status: ProviderStatus
  readonly hasApiKey: boolean
  /** 末 4 位提示（如 `••••a1b2`）；未配置为 null。 */
  readonly apiKeyHint: string | null
  readonly apiKeyUpdatedAt: string | null
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly health: ProviderHealth
  readonly lastCheckedAt: string | null
  /** 脱敏后的最近一次失败原因。 */
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly origin: Origin
}

export type ModelStatus = 'enabled' | 'deprecated' | 'disabled'

/** 模型可见性（管理端 §6.6）：默认不授权任何成员。 */
export interface ModelVisibility {
  readonly allMembers: boolean
  readonly memberIds: readonly string[]
  readonly updatedAt: string
}

/**
 * 模型目录条目（管理端 §6.5）。
 *
 * `id` 是会话里记录的模型标识，必须全局唯一且创建后不可改；
 * `modelId` 是真正传给 LLM API 的 `model` 参数（同一上游模型可有多个目录条目）。
 * 上下文窗口与输出上限由这里决定，网关据此做超限判断与 `max_tokens` 截断。
 */
export interface ModelEntry {
  readonly id: string
  /** 上游模型 ID：调用 LLM API 时作为 `model` 传参（如 `deepseek-flash`）。 */
  readonly modelId: string
  readonly providerId: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  readonly supportsReasoning: boolean
  /**
   * 是否接受图片输入。缺省视为不支持：未知能力必须拒绝，不能靠上游报错兜底。
   */
  readonly supportsVision?: boolean
  readonly visibility: ModelVisibility
  readonly status: ModelStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly origin: Origin
}

export interface QuotaPolicy {
  readonly id: string
  readonly scope: 'org' | 'member' | 'session' | 'model'
  readonly subject: string
  readonly tokensPerMinute: number
  readonly tokensPerDay: number
  readonly concurrency: number
  readonly requestsPerSecond: number
  readonly onExceed: 'reject-429' | 'queue'
  readonly updatedAt: string
}

export interface ArchivePolicy {
  readonly mode: 'metadata' | 'content'
  readonly storage: 'vault-encrypted' | 'local-encrypted'
  readonly location: string
  readonly updatedAt: string
}

/** Provider 列表行：附带就绪判断，避免前端重复推导。 */
export interface ProviderView extends ProviderRecord {
  readonly modelCount: number
  readonly ready: boolean
  readonly readyNote: string
}

/** 模型目录行：附带所属 Provider 名称与就绪判断。 */
export interface ModelView extends ModelEntry {
  readonly providerName: string
  readonly ready: boolean
  readonly readyNote: string
  readonly visibleMemberCount: number | null
}

/** 端侧可见模型（不含地址、密钥与其他成员授权信息）。 */
export interface MemberModelView {
  readonly id: string
  readonly displayName: string
  readonly providerId: string
  readonly providerName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  readonly supportsReasoning: boolean
  /** 是否接受图片输入；端侧据此决定图片入口是否可用。 */
  readonly supportsVision: boolean
}

/** 网关配置快照（控制面 → 网关的内部契约，含解密后的密钥，只在同机内网传输）。 */
export interface GatewayConfigModel {
  /** 目录模型 ID：会话提交时由端侧传入。 */
  readonly modelId: string
  /** 上游模型 ID：网关调用 LLM API 时透传为 `model`。 */
  readonly upstreamModel: string
  readonly displayName: string
  readonly providerId: string
  readonly providerName: string
  readonly baseUrl: string
  readonly apiKey: string | null
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  /** 是否接受图片输入；网关据此拒绝把 image part 发往纯文本上游。 */
  readonly supportsVision: boolean
  readonly status: ModelStatus
  readonly providerStatus: ProviderStatus
}

export interface GatewayConfigSnapshot {
  readonly etag: string
  readonly generatedAt: string
  readonly models: readonly GatewayConfigModel[]
  /**
   * 四维配额策略（X2/T8）：随目录快照下发，网关在出口按
   * session > member > model > org 预检；空数组表示未配置配额（默认放行）。
   */
  readonly quotas: readonly QuotaPolicy[]
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired'

export interface ApprovalRequest {
  readonly id: string
  readonly sessionId: string
  readonly callId: string
  readonly tool: string
  readonly trustLevel: TrustLevel
  readonly paramsDigest: string
  readonly paramsSummary: string
  readonly requesterId: string
  readonly status: ApprovalStatus
  readonly createdAt: string
  readonly expiresAt: string
  readonly decidedAt: string | null
  readonly decidedBy: string | null
  readonly decisionReason: string | null
  /** 审批被实际消费的时间；非空表示一次性授权已用完（G3）。 */
  readonly redeemedAt?: string | null
  readonly resultSummary: string | null
  readonly evidence: Evidence
  readonly highCompliance: boolean
  /** 实际执行位置（container:pool / worker:id / in-process），用于高合规报告。 */
  readonly executionTarget: string | null
  readonly origin: Origin
}

export interface ArtifactRecord {
  readonly id: string
  readonly sessionId: string
  readonly digest: string
  readonly size: number
  readonly mime: string
  readonly status: 'available' | 'expired' | 'deleted'
  readonly createdAt: string
  readonly expiresAt: string
  readonly origin: Origin
}

export interface ArtifactPolicy {
  readonly retentionDays: number
  readonly quotaGiB: number
  readonly presignedTtlSeconds: number
  readonly authProxy: boolean
  readonly updatedAt: string
}

export interface CleanupTask {
  readonly id: string
  readonly kind: 'artifacts' | 'archived-sessions'
  readonly dryRun: boolean
  readonly removed: number
  readonly freedBytes: number
  readonly createdAt: string
  readonly actor: string
  /** Store 侧实际回收数（O4）；未接线或演练时缺省。 */
  readonly storeRemoved?: number
  readonly storeFreedBytes?: number
}

export type ResourceKind = 'skill' | 'knowledge' | 'prompt'
export type ResourceStatus = 'draft' | 'published' | 'offline'

/** 资源授权范围（S5）：默认不授权任何成员，与模型/连接器可见性同一模式。 */
export interface ResourceVisibility {
  readonly allMembers: boolean
  readonly memberIds: readonly string[]
  readonly teamIds: readonly string[]
}

/** 技能包内的一个文件；`hash` 是内容 SHA-256，用于逐文件完整性展示。 */
export interface SkillFileEntry {
  readonly path: string
  readonly size: number
  readonly hash: string
}

/**
 * 一个已发布技能版本（S1/S6）。
 *
 * `checksum` 是整包内容的 SHA-256（内容寻址根），`signature` 是服务端签名，
 * 两者都在加载时重算校验：内容被篡改或版本被替换都会失败，不会静默加载。
 */
export interface SkillVersion {
  readonly version: string
  readonly checksum: string
  readonly signature: string
  readonly size: number
  readonly entry: string
  readonly files: readonly SkillFileEntry[]
  readonly message: string
  readonly createdAt: string
  readonly createdBy: string
}

/** 技能调用面（与 `dsh-skill` 的 invocation 语义一致）。 */
export interface SkillInvocation {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface SkillStats {
  readonly loads: number
  readonly lastLoadedAt: string | null
}

/**
 * 共享资源台账。
 *
 * `kind === 'skill'` 时额外携带技能包内容元数据（版本历史、内容寻址引用、签名、
 * 授权范围与调用统计）；知识库 / 提示词仍只做登记。技能正文不落快照，
 * 只存内容寻址引用，由 `SkillContentStore` 托管。
 */
export interface SharedResource {
  readonly id: string
  readonly name: string
  readonly kind: ResourceKind
  readonly version: string
  readonly status: ResourceStatus
  readonly checksum: string
  readonly updatedAt: string
  readonly origin: Origin
  /** 来源判定；缺字段的旧快照按 `org` 处理。 */
  readonly scope?: ResourceScope
  readonly displayName?: string
  readonly description?: string
  readonly whenToUse?: string | null
  readonly category?: string | null
  readonly tags?: readonly string[]
  readonly visibility?: ResourceVisibility
  /** 内容寻址根（整包 SHA-256）；知识库/提示词为 null。 */
  readonly contentRef?: string | null
  /** 技能入口文件，固定 `SKILL.md`。 */
  readonly entry?: string
  /** 是否声明包含可执行脚本；true 时默认拒绝发布（S7 fail-closed）。 */
  readonly scripts?: boolean
  readonly invocation?: SkillInvocation
  readonly versions?: readonly SkillVersion[]
  readonly stats?: SkillStats
}

/** 管理端技能列表行。 */
export interface SkillView extends SharedResource {
  readonly mountCount: number
  readonly authorizedMemberCount: number
  readonly verified: boolean
  readonly latestVersion: string
  readonly contentBytes: number
}

/** 会话解析后的技能目录条目（模型可见摘要）。 */
export interface SkillCatalogEntry {
  readonly resourceId: string
  readonly mountId: string
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string | null
  readonly version: string
  readonly checksum: string
  readonly mode: 'locked' | 'follow-latest'
}

/** 技能加载结果（经校验后才返回给模型）。 */
export interface SkillContent {
  readonly resourceId: string
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string | null
  readonly version: string
  readonly checksum: string
  readonly entry: string
  readonly body: string
  readonly files: readonly SkillFileEntry[]
}

/** 端侧可见资源（不含内容引用、签名内部细节与其他成员授权列表）。 */
export interface MemberResourceView {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly kind: ResourceKind
  readonly description: string
  readonly category: string | null
  readonly tags: readonly string[]
  readonly version: string
  readonly status: ResourceStatus
  /** 来源：内置技能免挂载免授权即可用，端侧据此隐藏挂载动作。 */
  readonly source: ResourceScope
  readonly mounted: boolean
  readonly mountId: string | null
  readonly mountMode: 'locked' | 'follow-latest' | null
  readonly mountedVersion: string | null
  readonly upgradeAvailable: boolean
  readonly loadCount: number
  readonly updatedAt: string
}

/** 会话摘要里的资源引用（design/端侧APP详细设计.md §4.3 ResourceRef）。 */
export interface SessionResourceRef {
  readonly resourceId: string
  readonly name: string
  readonly displayName: string
  readonly type: ResourceKind
  readonly version: string
  readonly mountPolicy: 'pinned' | 'follow-latest'
  readonly upgradeAvailable: boolean
}

export interface SkillVerification {
  readonly resourceId: string
  readonly version: string
  readonly ok: boolean
  readonly checksum: string
  readonly recomputed: string | null
  readonly signatureValid: boolean
  readonly fileCount: number
  readonly size: number
  readonly issues: readonly string[]
}

/** 技能新版本发布 / 回滚结果：影响面清单与通知一致（S6）。 */
export interface SkillUpgradeResult {
  readonly skill: SkillView
  readonly affectedSessions: readonly string[]
}

export interface MountPolicy {
  readonly lockVersionByDefault: boolean
  readonly allowFollowLatest: boolean
  readonly allowedScopes: 'org' | 'team'
  readonly updatedAt: string
}

export interface ResourceMount {
  readonly id: string
  readonly resourceId: string
  readonly sessionId: string
  readonly version: string
  readonly mode: 'locked' | 'follow-latest'
  readonly mountedAt: string
  readonly origin: Origin
}

// ── 专家 / 自定义 Agent（E1–E8，契约见 design/端侧APP详细设计.md §4.9）──────

export type ExpertStatus = 'draft' | 'published' | 'offline'

/** 专家授权范围：默认不授权任何成员，与模型/连接器/资源同一模式。 */
export interface ExpertVisibility {
  readonly allMembers: boolean
  readonly memberIds: readonly string[]
  readonly teamIds: readonly string[]
}

/**
 * 专家运行配置（一次发布的冻结快照）。
 *
 * `skills`/`knowledge` 只存资源 ID：技能正文仍由内容寻址存储托管，
 * 知识库当前只做登记（不注入内容），端侧与管理端都按 ID 反查展示。
 */
export interface ExpertConfig {
  readonly modelId: string
  readonly systemPrompt: string
  /** 声明的工具名（必须命中部署工具目录）。 */
  readonly tools: readonly string[]
  readonly skills: readonly string[]
  readonly knowledge: readonly string[]
  readonly reasoningEffort: string | null
  readonly greeting: string
  readonly starters: readonly string[]
}

export interface ExpertVersion {
  readonly version: string
  readonly message: string
  readonly config: ExpertConfig
  readonly createdAt: string
  readonly createdBy: string
}

export interface ExpertStats {
  readonly sessions: number
  readonly lastUsedAt: string | null
  /** 去重后的使用者 ID；端侧只展示计数。 */
  readonly memberIds: readonly string[]
}

/**
 * 专家（AgentProfile）实体。
 *
 * 生命周期：`draft → published → offline`；发布生成不可变 `ExpertVersion`，
 * 会话创建时锁定版本写入 Session Document，因此后续升级/下架不影响已有会话。
 */
export interface AgentProfile {
  readonly id: string
  /** 技术名（组织内唯一），创建后不可改。 */
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string
  readonly category: string
  readonly tags: readonly string[]
  readonly ownerId: string
  readonly status: ExpertStatus
  /** 当前工作版本号；发布后与 `publishedVersion` 一致。 */
  readonly version: string
  /** 当前工作配置（草稿态可编辑；已发布态修改必须先发布新版本）。 */
  readonly config: ExpertConfig
  readonly versions: readonly ExpertVersion[]
  readonly publishedVersion: string | null
  readonly visibility: ExpertVisibility
  readonly sortOrder: number
  readonly featured: boolean
  readonly stats: ExpertStats
  readonly publishedAt: string | null
  readonly offlineAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly origin: Origin
}

export interface ExpertVersionView {
  readonly version: string
  readonly message: string
  readonly modelId: string
  readonly skillCount: number
  readonly toolCount: number
  readonly createdAt: string
  readonly createdBy: string
  readonly current: boolean
}

export interface ExpertSkillRef {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly version: string
  readonly status?: ResourceStatus
}

/** 管理端专家列表行：附带所有者、绑定资源与使用量，前端不重复推导。 */
export interface ExpertView extends AgentProfile {
  readonly ownerName: string
  readonly authorizedMemberCount: number
  readonly sessionCount: number
  readonly uniqueMemberCount: number
  readonly boundSkills: readonly ExpertSkillRef[]
  readonly boundKnowledge: readonly ExpertSkillRef[]
  readonly modelDisplayName: string
  readonly versionHistory: readonly ExpertVersionView[]
}

/** 端侧专家视图：不含他人授权名单、签名与内部运行细节。 */
export interface MemberExpertView {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string
  readonly category: string
  readonly tags: readonly string[]
  readonly ownerId: string
  readonly ownerName: string
  readonly status: ExpertStatus
  readonly version: string
  readonly publishedVersion: string | null
  readonly modelId: string
  readonly modelDisplayName: string
  readonly tools: readonly string[]
  readonly skills: readonly ExpertSkillRef[]
  readonly knowledge: readonly ExpertSkillRef[]
  readonly starters: readonly string[]
  readonly greeting: string
  readonly sessionCount: number
  readonly mySessionCount: number
  readonly lastUsedAt: string | null
  readonly mine: boolean
  readonly canUse: boolean
  readonly canEdit: boolean
  readonly visibilityNote: string
  readonly publishedAt: string | null
  readonly updatedAt: string
}

/** 对话生成（E5）的草稿：只回显，不落库，必须显式确认后才创建实体。 */
export interface ExpertDraft {
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string
  readonly category: string
  readonly tags: readonly string[]
  readonly systemPrompt: string
  readonly starters: readonly string[]
  readonly greeting: string
  readonly modelId: string
  readonly tools: readonly string[]
  readonly skills: readonly string[]
  readonly knowledge: readonly string[]
  readonly reasoningEffort: string | null
}

export interface ExpertListPage {
  readonly experts: readonly MemberExpertView[]
  readonly categories: readonly string[]
  readonly nextCursor: string | null
  readonly total: number
  readonly note: string
}

/** 会话绑定解析结果：发布快照 + 已解析绑定资源（创建会话前一次完成校验）。 */
export interface ResolvedExpert {
  readonly profile: AgentProfile
  readonly version: ExpertVersion
  readonly skills: readonly SharedResource[]
  readonly knowledge: readonly SharedResource[]
}

export interface SessionExpertRef {
  readonly id: string
  readonly name: string
  readonly displayName: string
  readonly version: string
}

// ── 连接器 / MCP（M2–M7，契约见 design/TODO-agent-capabilities.md §4.1）─────

export type ConnectorTransport = 'stdio' | 'streamable-http'
export type ConnectorStatus = 'disconnected' | 'connected' | 'error'

/** 连接器暴露的一个 MCP 工具；`name` 是模型可见名（`mcp__<server>__<raw>`）。 */
export interface ConnectorTool {
  readonly name: string
  readonly rawName: string
  readonly description: string
  /** 参数 JSON Schema（MCP inputSchema），原样存快照供目录与模型工具定义复用。 */
  readonly parameters: JsonObject
  readonly enabled: boolean
}

/** 连接器授权范围：默认不授权任何成员，与模型可见性同一模式。 */
export interface ConnectorVisibility {
  readonly allMembers: boolean
  readonly memberIds: readonly string[]
  readonly teamIds: readonly string[]
}

/**
 * MCP 连接器实体。
 *
 * 快照里只保存启动参数、端点与工具清单；第三方凭证明文由 `SecretStore` 托管，
 * 记录里只留 `credentialRef` 与末 4 位 `credentialHint`，因此列表/审计/端侧都能安全下发。
 */
export interface McpConnector {
  readonly id: string
  readonly name: string
  /** MCP 命名空间，`[A-Za-z0-9_-]{1,32}`；模型可见名前缀。 */
  readonly serverName: string
  readonly transport: ConnectorTransport
  readonly command: string | null
  readonly args: readonly string[]
  readonly cwd: string | null
  readonly url: string | null
  /** 附加请求头名字；值只存 SecretStore。 */
  readonly headerNames: readonly string[]
  readonly toolCallTimeoutMs: number
  readonly tools: readonly ConnectorTool[]
  readonly status: ConnectorStatus
  readonly enabled: boolean
  readonly credentialRef: string | null
  readonly credentialHint: string | null
  readonly credentialUpdatedAt: string | null
  readonly visibility: ConnectorVisibility
  /** 成员级断开/吊销，优先于 visibility。 */
  readonly revokedMemberIds: readonly string[]
  readonly lastProbeAt: string | null
  readonly lastProbeResult: string | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly origin: Origin
}

/** 连接器列表行：附带授权人数与运行提示，前端不重复推导。 */
export interface ConnectorView extends McpConnector {
  readonly authorizedMemberCount: number
  readonly toolCount: number
  readonly connected: boolean
}

/** 测试连接结论（管理端展示用；不含端点以外的连接细节）。 */
export interface ConnectorProbeResult {
  readonly ok: boolean
  readonly toolCount: number
  readonly tools: readonly { readonly rawName: string; readonly name: string; readonly description: string }[]
  readonly serverInfo: { readonly name: string; readonly version: string } | null
  readonly durationMs: number
  readonly message: string | null
}

/** 端侧可见连接器（不含命令、URL、header 名与凭证）。 */
export interface MemberConnectorView {
  readonly id: string
  readonly name: string
  readonly transport: ConnectorTransport
  readonly status: ConnectorStatus
  readonly toolCount: number
  readonly tools: readonly { readonly name: string; readonly title: string; readonly description: string }[]
  readonly credentialSet: boolean
  readonly lastProbeAt: string | null
  readonly authorized: boolean
  readonly disconnectedByMember: boolean
}

/** 一次 MCP 连接/探测所需的运行参数（凭证已解密，只在服务端内存流转）。 */
export interface McpRunSpec {
  readonly connectorId: string
  readonly serverName: string
  readonly transport: ConnectorTransport
  readonly command: string | null
  readonly args: readonly string[]
  readonly cwd: string | null
  readonly url: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly env: Readonly<Record<string, string>>
  readonly toolCallTimeoutMs: number
}

export interface McpRunTool {
  readonly name: string
  readonly rawName: string
  readonly description: string
  readonly parameters: JsonObject
}

export interface McpRunResult {
  readonly ok: boolean
  readonly tools: readonly McpRunTool[]
  readonly serverInfo: { readonly name: string; readonly version: string } | null
  readonly durationMs: number
  /** 脱敏后的失败原因；成功时为 null。 */
  readonly message: string | null
}

/**
 * 控制面注入的 MCP 运行时端口。
 *
 * 治理域只做台账、授权与审计，不 import MCP 传输实现：连接、探测、断开由控制面装配的
 * `@pobuddy/dsh-kernel` 运行时执行（唯一可以依赖 `@deepseek-ai/*` 的位置）。
 */
export interface McpConnectorRuntimePort {
  probe(spec: McpRunSpec, signal?: AbortSignal): Promise<McpRunResult>
  connect(spec: McpRunSpec): Promise<McpRunResult>
  disconnect(connectorId: string): Promise<void>
  /** 已连接连接器的实时状态；用于管理/端侧读取真实运行态。 */
  status(connectorId: string): ConnectorStatus
}

export interface SessionAnnotation {
  readonly sessionId: string
  readonly complianceTier: 'standard' | 'high'
  readonly tags: readonly string[]
  readonly auditGradeOverride: Evidence | null
  /** 每次吊销会话令牌 +1；投影中展示以证明旧令牌失效。 */
  readonly shareTokenGeneration: number
  readonly updatedAt: string
}

export interface ShareToken {
  readonly id: string
  readonly sessionId: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly revokedAt: string | null
  readonly watermark: string
  readonly lastAccessedAt: string | null
}

export interface SystemState {
  readonly degraded: 'normal' | 'read-only' | 'degraded'
  readonly auditRetentionDays: number
  readonly workerBudgetCents: number
  readonly sessionQueueLimit: number
  readonly reconciliationThresholdPct: number
  readonly featureFlags: Readonly<Record<string, boolean>>
  readonly notificationTemplates: Readonly<Record<string, string>>
  readonly dshVersion: string
  readonly updatedAt: string
}

export interface ContractCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface ContractTestRecord {
  readonly id: string
  readonly dshVersion: string
  readonly candidateVersion: string
  readonly status: 'passed' | 'failed' | 'running'
  readonly checks: readonly ContractCheck[]
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly upgradedAt: string | null
  readonly origin: Origin
}

export type AuditSource = 'admin-api' | 'control-plane' | 'pep' | 'egress' | 'system'

export interface AuditActor {
  readonly id: string
  readonly name: string
  readonly role: AdminRole | 'system'
}

export interface AuditEvent {
  readonly id: string
  readonly at: string
  readonly actor: AuditActor
  readonly source: AuditSource
  readonly action: string
  readonly targetType: string
  readonly targetId: string | null
  readonly sessionId: string | null
  readonly result: 'success' | 'failure' | 'allowed' | 'denied'
  readonly evidence: Evidence
  readonly summary: string
  readonly detail: JsonValue | null
  readonly requestId: string | null
}

export interface AuditQuery {
  readonly source?: string
  readonly actor?: string
  readonly action?: string
  readonly target?: string
  readonly sessionId?: string
  readonly result?: string
  readonly evidence?: string
  readonly from?: string
  readonly to?: string
  readonly limit?: number
  readonly cursor?: number
}

export interface GatewayUsage {
  readonly model: string
  readonly tokens: number
  readonly requests: number
  readonly reportedAt: string
}

export interface AuditExport {
  readonly id: string
  readonly createdAt: string
  readonly createdBy: string
  readonly format: 'ndjson'
  readonly count: number
  readonly filters: Readonly<Record<string, string>>
  readonly status: 'ready' | 'failed'
  readonly fileName: string
}

export interface WorkerView extends WorkerRecord {
  readonly canAccept: boolean
  readonly contractNote: string
}

export interface DlpTestResult {
  readonly blocked: boolean
  readonly matches: { id: string; name: string; action: string; severity: string }[]
  readonly originalLength: number
  readonly redacted: string
  readonly note: string
}

export interface EgressCheckResult {
  readonly host: string
  readonly poolId: string
  readonly allowed: boolean
  readonly privateHost: boolean
  readonly matchedAllowlist: boolean
  readonly note: string
}

export interface PolicyRollbackResult {
  readonly activeVersion: number
  readonly fromVersion: number
  readonly targetVersion: number
}

export interface ApprovalChainStep {
  readonly at: string
  readonly kind: string
  readonly actor: string
  readonly summary: string
  readonly status: string
}

export interface ApprovalChainResult {
  readonly callId: string
  readonly chain: ApprovalChainStep[]
  readonly approval: ApprovalRequest | null
  readonly resultSummary: string | null
  readonly complete: boolean
  readonly note: string
}

export interface ApprovalSweepResult {
  readonly expired: number
  readonly approvals: ApprovalRequest[]
}

export interface ResourceUpgradeResult {
  readonly resource: SharedResource
  readonly affectedSessions: string[]
}

export interface GovernanceSnapshot {
  readonly schemaVersion: 2
  members: Member[]
  identity: IdentityConfig
  devices: Device[]
  enrollments: DeviceEnrollment[]
  pools: WorkerPool[]
  workers: WorkerRecord[]
  capabilities: Capability[]
  policies: PolicyBundle
  policyVersions: PolicyVersion[]
  providers: ProviderRecord[]
  models: ModelEntry[]
  quotas: QuotaPolicy[]
  archivePolicy: ArchivePolicy
  approvals: ApprovalRequest[]
  artifacts: ArtifactRecord[]
  artifactPolicy: ArtifactPolicy
  resources: SharedResource[]
  experts: AgentProfile[]
  mountPolicy: MountPolicy
  mounts: ResourceMount[]
  connectors: McpConnector[]
  annotations: Record<string, SessionAnnotation>
  shares: ShareToken[]
  system: SystemState
  contractTests: ContractTestRecord[]
  gatewayUsage: Record<string, GatewayUsage>
  cleanupTasks: CleanupTask[]
  exports: AuditExport[]
  seededAt: string
}

export interface Principal {
  readonly id: string
  readonly name: string
  readonly email: string | null
  readonly role: AdminRole
  readonly breakGlass: boolean
}

export interface RequestContext {
  readonly principal: Principal
  readonly requestId: string
}

/** 控制面门禁端口：管理策略必须真正拦截会话创建与提交。 */
export interface ControlGuard {
  assertSessionCreate(input: {
    readonly sessionId?: string
    readonly owner?: string
    readonly model: string
    readonly tools?: readonly string[]
    readonly executionMode?: 'managed' | 'local'
    readonly permissionMode?: PermissionMode
  }): Promise<void>
  assertSubmit(sessionId: string): Promise<void>
}

/** 工具放置判定（G2）：只有 `in-process` 有真实执行端，其余 fail-closed。 */
export interface ToolRouteDecision {
  readonly allowed: boolean
  readonly placement: 'in-process' | 'none'
  readonly trustLevel: TrustLevel | null
  readonly reason: string
  /** 结构化拒绝码，写入工具结果的 `error.info.code`。 */
  readonly code: string
  readonly policyVersion: number
}

/** 单次工具调用受理结论（G3）。 */
export type ToolCallDecision =
  | { readonly decision: 'allow'; readonly approvalId?: string }
  | { readonly decision: 'deny'; readonly code: string; readonly reason: string }
  | {
      readonly decision: 'approval-required'
      readonly code: string
      readonly reason: string
      readonly approvalId: string
    }

/** 审批挂起的等待结论（G3a）：只有 `approved` 会恢复执行。 */
export type ApprovalWaitOutcome = 'approved' | 'denied' | 'expired' | 'cancelled' | 'unavailable'

export interface ApprovalWaitResult {
  readonly approvalId: string
  readonly outcome: ApprovalWaitOutcome
  readonly reason: string | null
}
