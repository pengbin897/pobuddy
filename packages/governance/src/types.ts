import type { JsonValue } from '@pobuddy/protocol'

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

export interface PolicyBundle {
  readonly dlp: readonly DlpRule[]
  readonly approval: ApprovalPolicy
  readonly routing: RoutingPolicy
  readonly egress: EgressPolicy
  readonly personal: PersonalModePolicy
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
  /** 上游模型 ID：调用 LLM API 时作为 `model` 传参（如 `deepseek-chat`）。 */
  readonly modelId: string
  readonly providerId: string
  readonly displayName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  readonly supportsReasoning: boolean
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
  readonly status: ModelStatus
  readonly providerStatus: ProviderStatus
}

export interface GatewayConfigSnapshot {
  readonly etag: string
  readonly generatedAt: string
  readonly models: readonly GatewayConfigModel[]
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
}

export type ResourceKind = 'skill' | 'knowledge' | 'prompt'

export interface SharedResource {
  readonly id: string
  readonly name: string
  readonly kind: ResourceKind
  readonly version: string
  readonly status: 'published' | 'offline'
  readonly checksum: string
  readonly updatedAt: string
  readonly origin: Origin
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
  mountPolicy: MountPolicy
  mounts: ResourceMount[]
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
  }): Promise<void>
  assertSubmit(sessionId: string): Promise<void>
}
