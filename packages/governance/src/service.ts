import { PERMISSION_PRESETS, PobuddyError, asSeq, asSessionId, permissionModeOf, permissionPreset, type Entry, type EntryPage, type JsonObject, type JsonValue, type PermissionMode, type SessionDocument, type SessionId, type SessionSummary, type TaskRecord, type WriterLease } from '@pobuddy/protocol'
import { ADMIN_BOUNDARIES, assertCan, can, permissionsFor } from './rbac.ts'
import { QuotaGovernor, type QuotaDecision } from './quota.ts'
import { DEMO_TOKENS } from './seed.ts'
import { checkPermissionFence, summarizeFencePath } from './permission.ts'
import { GovernanceStore } from './store.ts'
import type {
  AdminRole,
  AgentProfile,
  ApprovalChainResult,
  ApprovalPolicy,
  ApprovalRequest,
  ApprovalSweepResult,
  ApprovalWaitResult,
  ArchivePolicy,
  ArtifactPolicy,
  ApprovalStatus,
  ArtifactRecord,
  AuditEvent,
  AuditExport,
  AuditQuery,
  Capability,
  CleanupTask,
  ConnectorProbeResult,
  ConnectorStatus,
  ConnectorTransport,
  ConnectorView,
  ConnectorVisibility,
  ControlGuard,
  Device,
  DlpRule,
  DlpTestResult,
  EgressCheckResult,
  EgressPolicy,
  Evidence,
  ExpertConfig,
  ExpertDraft,
  ExpertListPage,
  ExpertSkillRef,
  ExpertStatus,
  ExpertVersion,
  ExpertVersionView,
  ExpertView,
  ExpertVisibility,
  GovernanceSnapshot,
  IdentityConfig,
  GatewayConfigModel,
  GatewayConfigSnapshot,
  McpConnector,
  McpConnectorRuntimePort,
  McpRunSpec,
  Member,
  MemberConnectorView,
  MemberExpertView,
  MemberModelView,
  MemberPermissionModeView,
  PermissionPolicy,
  ModelEntry,
  ModelStatus,
  ModelView,
  MountPolicy,
  Permission,
  PolicyBundle,
  PolicyRollbackResult,
  Principal,
  ProviderRecord,
  ProviderView,
  QuotaPolicy,
  RequestContext,
  ResourceMount,
  ResourceKind,
  ResourceUpgradeResult,
  ResourceVisibility,
  ResolvedExpert,
  RoutingPolicy,
  SessionExpertRef,
  SessionResourceRef,
  SharedResource,
  SkillCatalogEntry,
  SkillContent,
  SkillInvocation,
  SkillUpgradeResult,
  SkillVerification,
  SkillVersion,
  SkillView,
  MemberResourceView,
  SystemState,
  ToolCallDecision,
  ToolRouteDecision,
  WorkerPool,
  TrustLevel,
  WorkerRecord,
  WorkerView,
} from './types.ts'
import { resourceScopeOf } from './types.ts'
import { maskSecret, MemorySecretStore, type SecretStore } from './secrets.ts'
import {
  MemorySkillContentStore,
  bundleSize,
  canonicalSkillBundle,
  signSkillChecksum,
  skillChecksum,
  skillFileHash,
  verifySkillSignature,
  type SkillBundle,
  type SkillContentStore,
} from './skill-content.ts'
import { SEED_SKILL_BUNDLES } from './seed.ts'
import {
  SkillPackageError,
  extractSkillBody,
  parseSkillPackage,
  type ParsedSkillPackage,
} from './skill-package.ts'
import {
  checksum,
  hostMatches,
  isPrivateHost,
  maskLocalPaths,
  matchToolPattern,
  newId,
  nowIso,
  randomToken,
  sha256,
  truncate,
} from './utils.ts'

export interface SessionReader {
  listSessions(): Promise<readonly SessionSummary[]>
  readSummary(sessionId: SessionId): Promise<SessionSummary>
  readDocument(sessionId: SessionId): Promise<SessionDocument>
  readEntries(sessionId: SessionId, sinceSeq: ReturnType<typeof asSeq>, limit: number): Promise<EntryPage>
  scanPendingTasks(sessionId?: SessionId): Promise<readonly TaskRecord[]>
  currentLease?(sessionId: SessionId): WriterLease | undefined
}

export interface SessionCommander {
  cancel(sessionId: SessionId): Promise<void>
  archive(sessionId: SessionId): Promise<void>
  /** 后挂载技能时把工具加入会话声明（S3）；省略时只记录挂载。 */
  declareTool?(sessionId: SessionId, tool: string): Promise<void>
}

export interface GovernanceServiceOptions {
  readonly store: GovernanceStore
  readonly sessions: SessionReader
  readonly commands: SessionCommander
  readonly kernel?: { readonly activeCount: number; readonly maxActiveSessions: number }
  readonly gatewayUrl?: string
  /** 网关 bearer 令牌（E5 生成专家草稿时复用同一入口）。 */
  readonly gatewayToken?: string
  readonly upstreamProvider?: string
  readonly devTokens: boolean
  /** 密钥存储；省略时为进程内存（测试用），生产由装配层注入加密文件实现。 */
  readonly secrets?: SecretStore
  /** break-glass 令牌的 SHA-256；只允许 owner。 */
  readonly breakGlassTokenHash?: string
  readonly now?: () => number
  readonly logger?: (line: string) => void
  /** 保存模型时用上游 GET /models 校验 modelId；上游不提供列表时 fail-open。默认开启。 */
  readonly validateModelIds?: boolean
  readonly fetchImpl?: typeof fetch
  readonly serviceVersion?: string
  /** MCP 运行时端口（控制面装配）；缺失时连接/探测接口显式失败。 */
  readonly mcp?: McpConnectorRuntimePort
  /** stdio 命令白名单校验；缺失时只允许 `node` 与当前 node 可执行文件。 */
  readonly isMcpCommandAllowed?: (command: string) => boolean
  /** 技能内容存储（S1）；省略时为进程内存实现。 */
  readonly skillContent?: SkillContentStore
  /** 允许发布包含可执行脚本的技能包；默认 false（无容器沙箱时 fail-closed）。 */
  readonly allowSkillScripts?: boolean
  /** 挂载/升级后需要重新激活的会话（控制面据此逐出内核）。 */
  readonly onSessionsInvalidated?: (sessionIds: readonly string[]) => void
  /**
   * 工具目录（E7）：专家发布时校验绑定的工具真实存在。
   * 省略时只做形状校验；控制面创建会话仍会按目录 fail-closed。
   */
  readonly toolCatalog?: {
    readonly has: (name: string) => boolean
    readonly names?: () => readonly string[]
  }
  /**
   * Artifact Store 端口（O4）：管理台产物页读取真实占用，清理动作同步回收对象。
   * 省略时管理台只展示治理台账（嵌入方未接产物库）。
   */
  readonly artifactStore?: ArtifactStorePort
}

/** Artifact Store 的结构化端口；与 `@pobuddy/artifact-store` 同形，避免治理包反向依赖。 */
export interface ArtifactStorePort {
  readonly stats: () => Promise<{
    readonly count: number
    readonly available: number
    readonly expired: number
    readonly deleted: number
    readonly bytes: number
  }>
  readonly purgeExpired: () => Promise<{ readonly removed: number; readonly bytes: number }>
  /** 最近产物元数据（不含内容）；省略时管理台只展示统计。 */
  readonly list?: (limit: number) => Promise<readonly ArtifactStoreRow[]>
}

/** 管理台产物总览行：只读元数据，不带存储路径与内容。 */
export interface ArtifactStoreRow {
  readonly id: string
  readonly sessionId: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly status: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly tool?: string
  readonly parentId?: string
}

export interface LoginResult {
  readonly principal: Principal
  readonly permissions: readonly Permission[]
  readonly boundary: readonly string[]
  readonly devTokens: boolean
}

export interface RouteContext {
  readonly mode: 'managed' | 'local'
  readonly complianceTier: 'standard' | 'high'
  readonly pool?: string
  readonly desktop?: string
  readonly tool?: string
}

export interface RouteDecision {
  readonly allowed: boolean
  readonly decisions: { readonly check: string; readonly ok: boolean; readonly detail: string }[]
  readonly reason: string
  readonly target: { readonly kind: 'in-process' | 'container' | 'worker' | 'none'; readonly workerId: string | null; readonly poolId: string | null }
  readonly policyVersion: number
  readonly agentTrust: TrustLevel | null
}

/** 专家配置输入（创建/更新/发布共用；缺省字段按保守值补齐）。 */
export interface ExpertConfigInput {
  readonly modelId?: string
  readonly systemPrompt?: string
  readonly tools?: readonly string[]
  readonly skills?: readonly string[]
  readonly knowledge?: readonly string[]
  readonly reasoningEffort?: string | null
  readonly greeting?: string
  readonly starters?: readonly string[]
}

/**
 * 管理台业务服务。
 *
 * 原则：
 * - 每个变更都落审计，且审计只追加；
 * - 读接口负责脱敏（令牌、本地路径、原始 payload、provider 密钥一律不出）；
 * - 策略判定 fail-closed：未注册能力、未登记策略、审批超时都拒绝。
 */
export class GovernanceService {
  private readonly options: GovernanceServiceOptions
  private readonly store: GovernanceStore
  private readonly quota: QuotaGovernor
  private readonly clock: () => number
  private readonly log: (line: string) => void
  private readonly validateModelIds: boolean
  private readonly fetchImpl: typeof fetch
  private readonly secrets: SecretStore
  private readonly skillContent: SkillContentStore
  /** 技能包签名密钥；首次使用时从 SecretStore 读取或生成，明文只在服务端内存。 */
  private signingKey: string | undefined

  constructor(options: GovernanceServiceOptions) {
    this.options = options
    this.store = options.store
    this.clock = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
    this.validateModelIds = options.validateModelIds ?? true
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.quota = new QuotaGovernor(this.clock)
    this.secrets = options.secrets ?? new MemorySecretStore()
    this.skillContent = options.skillContent ?? new MemorySkillContentStore()
  }

  get storeRef(): GovernanceStore {
    return this.store
  }

  /**
   * 多实例可见性：拉取其他实例写入的最新快照与审计。
   * 失败只记录日志——读旧快照比让整个管理台不可用更好；写路径由 `mutate` 自身重试。
   */
  async refresh(): Promise<void> {
    try {
      await this.store.refresh()
    } catch (error) {
      this.log(`governance.refresh_failed ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  get secretStoreKind(): SecretStore['kind'] {
    return this.secrets.kind
  }

  /**
   * 控制面门禁：只读降级、模型目录与可见性、个人模式都在这里真正生效。
   *
   * 模型可用性按 fail-closed 判定：目录里没有、Provider 未就绪、模型停用/弃用、
   * 成员未被授权——任一不满足都拒绝新建，并把原因写进审计。
   */
  get guard(): ControlGuard {
    return {
      assertSessionCreate: async (input) => {
        await this.store.refresh().catch(() => undefined)
        const state = this.store.state
        if (state.system.degraded === 'read-only') {
          await this.auditSystemDenied('session.create', '控制面处于只读降级，拒绝新建会话', { owner: input.owner ?? null })
          throw new PobuddyError('ADMIN_READ_ONLY', 'control plane is in read-only degraded mode')
        }
        const model = state.models.find((item) => item.id === input.model)
        if (model === undefined) {
          await this.auditModelDenied(input, '目录中不存在该模型', { model: input.model })
          throw new PobuddyError('MODEL_NOT_FOUND', `model ${input.model} is not registered`)
        }
        if (model.status !== 'enabled') {
          await this.auditModelDenied(input, `模型状态为 ${model.status}`, { model: input.model, status: model.status })
          throw new PobuddyError('MODEL_DISABLED', `model ${input.model} is ${model.status}`)
        }
        const readiness = this.providerReadiness(state, model.providerId)
        if (!readiness.ready) {
          await this.auditModelDenied(input, readiness.reason, { model: input.model, providerId: model.providerId })
          throw new PobuddyError('MODEL_DISABLED', `model ${input.model} is not ready: ${readiness.reason}`)
        }
        if (!isModelVisible(model, input.owner)) {
          await this.auditModelDenied(input, '成员未被授权该模型', {
            model: input.model,
            owner: input.owner ?? null,
          })
          throw new PobuddyError('MODEL_NOT_VISIBLE', `model ${input.model} is not visible to ${input.owner ?? 'anonymous'}`)
        }
        if (model.supportsTools === false && (input.tools?.length ?? 0) > 0) {
          await this.auditModelDenied(input, '模型不支持工具调用', {
            model: input.model,
            tools: toJson(input.tools ?? []),
          })
          throw new PobuddyError('MODEL_DISABLED', `model ${input.model} does not support tools`)
        }
        // 功能开关真实生效（G4）：关闭后不允许再声明工具集，避免"开关只展示不拦截"。
        if ((input.tools?.length ?? 0) > 0 && state.system.featureFlags['tools.execute'] === false) {
          await this.auditSystemDenied('session.create.tools', '工具执行开关已关闭，拒绝携带工具集创建会话', {
            model: input.model,
            tools: toJson(input.tools ?? []),
          })
          throw new PobuddyError('ADMIN_POLICY_DENIED', 'tool execution is disabled by feature flag')
        }
        // 技能加载单独受开关约束（S2）：关闭后不能再声明 `skill`。
        if ((input.tools ?? []).includes('skill') && state.system.featureFlags['skills.execute'] === false) {
          await this.auditSystemDenied('session.create.skill', '技能执行开关已关闭，拒绝声明 skill 工具', {
            model: input.model,
          })
          throw new PobuddyError('ADMIN_POLICY_DENIED', 'skill execution is disabled by feature flag')
        }
        // 权限模式准入（设计 §5.5）：模式必须合法且被组织策略放行，否则在落库前拒绝。
        if (input.permissionMode !== undefined) {
          await this.assertPermissionMode({
            mode: input.permissionMode,
            owner: input.owner ?? null,
            sessionId: input.sessionId ?? null,
            role: this.roleOf(input.owner),
            complianceTier: this.complianceTierOf(input.sessionId),
            action: 'session.create.permission',
          })
        }
        if (input.executionMode === 'local') {
          const personal = state.policies.personal
          const ownerAllowed = input.owner !== undefined && personal.allowedMembers.includes(input.owner)
          if (!personal.enabled || !ownerAllowed) {
            await this.auditSystemDenied('session.create.local', '个人模式未开启或成员不在白名单', {
              owner: input.owner ?? null,
            })
            throw new PobuddyError(
              'ADMIN_POLICY_DENIED',
              'local execution mode is disabled by personal-mode policy',
            )
          }
          await this.auditEvent({
            actor: systemActor(),
            source: 'control-plane',
            action: 'session.create.local.allowed',
            targetType: 'member',
            targetId: input.owner ?? null,
            sessionId: null,
            result: 'allowed',
            evidence: 'weak',
            summary: '个人模式白名单成员创建 local 会话（弱审计）',
            detail: { owner: input.owner ?? null },
          })
        }
      },
      assertSubmit: async (sessionId) => {
        await this.store.refresh().catch(() => undefined)
        const state = this.store.state
        if (state.system.degraded === 'read-only') {
          await this.auditSystemDenied('session.submit', '控制面处于只读降级，拒绝提交输入', { sessionId })
          throw new PobuddyError('ADMIN_READ_ONLY', 'control plane is in read-only degraded mode')
        }
        let document: SessionDocument
        try {
          document = await this.options.sessions.readDocument(asSessionId(sessionId))
        } catch {
          throw new PobuddyError('STORE_SESSION_NOT_FOUND', `session ${sessionId} not found`)
        }
        const modelId = document.agent.model
        const model = state.models.find((item) => item.id === modelId)
        if (model === undefined) {
          await this.auditModelDenied(
            { sessionId, owner: document.owner, model: modelId },
            '会话使用的模型已不在目录中',
            { sessionId },
          )
          throw new PobuddyError('MODEL_NOT_FOUND', `model ${modelId} is not registered`)
        }
        if (model.status === 'disabled') {
          await this.auditModelDenied(
            { sessionId, owner: document.owner, model: modelId },
            '模型已停用',
            { sessionId },
          )
          throw new PobuddyError('MODEL_DISABLED', `model ${modelId} is disabled`)
        }
        const readiness = this.providerReadiness(state, model.providerId)
        if (!readiness.ready) {
          await this.auditModelDenied(
            { sessionId, owner: document.owner, model: modelId },
            readiness.reason,
            { sessionId, providerId: model.providerId },
          )
          throw new PobuddyError('MODEL_DISABLED', `model ${modelId} is not ready: ${readiness.reason}`)
        }
        if (!isModelVisible(model, document.owner)) {
          await this.auditModelDenied(
            { sessionId, owner: document.owner, model: modelId },
            '授权已被撤销',
            { sessionId },
          )
          throw new PobuddyError('MODEL_NOT_VISIBLE', `model ${modelId} is not visible to ${document.owner}`)
        }
      },
    }
  }

  // ── 认证与权限 ────────────────────────────────────────────────────────

  /**
   * 端侧权限菜单（设计 §5.6）：返回两个预设在当前成员/合规等级下是否可选。
   * 只做展示与预检；最终裁决仍在 `assertSessionCreate` / `assertPermissionChange`。
   */
  permissionModesFor(
    role: AdminRole,
    complianceTier: 'standard' | 'high' = 'standard',
  ): MemberPermissionModeView[] {
    return PERMISSION_PRESETS.map((preset) => {
      const denyReason = this.permissionDenyReason(preset.id, role, complianceTier)
      return { ...preset, allowed: denyReason === null, denyReason }
    })
  }

  /** 会话合规等级（权限模式的 full-access 收紧依据）。 */
  sessionComplianceTier(sessionId: string): 'standard' | 'high' {
    return this.store.state.annotations[sessionId]?.complianceTier ?? 'standard'
  }

  /** 切权门禁：校验目标模式是否被组织策略允许；失败写 `session.permission.denied`。 */
  async assertPermissionChange(input: {
    readonly sessionId: string
    readonly owner: string | null
    readonly role: AdminRole
    readonly mode: PermissionMode
    readonly complianceTier?: 'standard' | 'high'
  }): Promise<void> {
    await this.store.refresh().catch(() => undefined)
    await this.assertPermissionMode({
      mode: input.mode,
      owner: input.owner,
      sessionId: input.sessionId,
      role: input.role,
      complianceTier: input.complianceTier ?? this.complianceTierOf(input.sessionId),
      action: 'session.permission.change',
    })
  }

  /** 切权成功后的审计（设计 §5.5）：actor、旧值/新值、原因都留痕。 */
  async recordPermissionChange(
    ctx: RequestContext,
    input: {
      readonly sessionId: string
      readonly previous: PermissionMode
      readonly mode: PermissionMode
      readonly reason?: string
    },
  ): Promise<void> {
    const preset = permissionPreset(input.mode)
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'control-plane',
      action: 'session.permission.change',
      targetType: 'session',
      targetId: input.sessionId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `会话权限模式 ${input.previous} → ${input.mode}（${preset.label}）`,
      detail: {
        from: input.previous,
        to: input.mode,
        sandbox: preset.sandbox,
        approval: preset.approval,
        reason: input.reason ?? null,
      },
    })
  }

  async updatePermissionPolicy(
    ctx: RequestContext,
    patch: Partial<Pick<PermissionPolicy, 'allowedModes' | 'fullAccessMinRole' | 'denyFullAccessForHighCompliance'>>,
  ): Promise<PermissionPolicy> {
    assertCan(ctx.principal.role, 'policies:write')
    const current = this.store.state.policies.permission
    const allowedModes = patch.allowedModes === undefined ? current.allowedModes : [...new Set(patch.allowedModes)]
    if (allowedModes.length === 0) throw new PobuddyError('BAD_REQUEST', 'allowedModes cannot be empty')
    for (const mode of allowedModes) {
      if (mode !== 'default' && mode !== 'full-access') {
        throw new PobuddyError('BAD_REQUEST', `unknown permission mode ${String(mode)}`)
      }
    }
    const next: PermissionPolicy = {
      ...current,
      allowedModes,
      ...(patch.fullAccessMinRole === undefined ? {} : { fullAccessMinRole: patch.fullAccessMinRole }),
      ...(patch.denyFullAccessForHighCompliance === undefined
        ? {}
        : { denyFullAccessForHighCompliance: patch.denyFullAccessForHighCompliance }),
      updatedAt: nowIso(this.clock),
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, permission: next }), '更新权限模式策略')
    return next
  }

  private async assertPermissionMode(input: {
    readonly mode: PermissionMode
    readonly owner: string | null
    readonly sessionId: string | null
    readonly role: AdminRole
    readonly complianceTier: 'standard' | 'high'
    readonly action: string
  }): Promise<void> {
    if (input.mode !== 'default' && input.mode !== 'full-access') {
      await this.auditSystemDenied('session.permission.denied', '权限模式取值非法', {
        action: input.action,
        mode: String(input.mode),
        sessionId: input.sessionId,
        owner: input.owner,
      })
      throw new PobuddyError('PERMISSION_MODE_INVALID', `unknown permission mode ${String(input.mode)}`)
    }
    const reason = this.permissionDenyReason(input.mode, input.role, input.complianceTier)
    if (reason === null) return
    await this.auditSystemDenied('session.permission.denied', reason, {
      action: input.action,
      mode: input.mode,
      sessionId: input.sessionId,
      owner: input.owner,
      role: input.role,
      complianceTier: input.complianceTier,
    })
    throw new PobuddyError('PERMISSION_MODE_DENIED', reason)
  }

  /** 策略判定：模式被禁、角色不足、高合规会话都给出可展示原因。 */
  private permissionDenyReason(
    mode: PermissionMode,
    role: AdminRole,
    complianceTier: 'standard' | 'high',
  ): string | null {
    const policy = this.store.state.policies.permission
    if (!policy.allowedModes.includes(mode)) {
      return `组织策略未开放「${permissionPreset(mode).label}」`
    }
    if (mode !== 'full-access') return null
    if (complianceTier === 'high' && policy.denyFullAccessForHighCompliance) {
      return '高合规会话不允许使用完全控制权限'
    }
    if (ROLE_RANK[role] < ROLE_RANK[policy.fullAccessMinRole]) {
      return `当前角色无权使用完全控制权限（至少需要 ${policy.fullAccessMinRole}）`
    }
    return null
  }

  private roleOf(memberId: string | undefined): AdminRole {
    if (memberId === undefined) return 'member'
    const member = this.store.state.members.find((item) => item.id === memberId)
    return member?.role ?? 'member'
  }

  private complianceTierOf(sessionId: string | undefined): 'standard' | 'high' {
    if (sessionId === undefined) return 'standard'
    return this.store.state.annotations[sessionId]?.complianceTier ?? 'standard'
  }

  async login(token: string | null): Promise<LoginResult> {
    const principal = await this.authenticate(token)
    await this.store.mutate((state) => {
      const member = state.members.find((item) => item.id === principal.id)
      if (member !== undefined) {
        const index = state.members.indexOf(member)
        state.members[index] = { ...member, lastLoginAt: nowIso(this.clock) }
      }
    })
    await this.auditEvent({
      actor: { id: principal.id, name: principal.name, role: principal.role },
      source: 'admin-api',
      action: 'auth.login',
      targetType: 'member',
      targetId: principal.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: principal.breakGlass ? 'break-glass 令牌登录' : '成员令牌登录',
      detail: { breakGlass: principal.breakGlass },
    })
    return {
      principal,
      permissions: permissionsFor(principal.role),
      boundary: ADMIN_BOUNDARIES,
      devTokens: this.options.devTokens,
    }
  }

  async authenticate(token: string | null): Promise<Principal> {
    if (token === null || token.trim().length === 0) {
      throw new PobuddyError('ADMIN_UNAUTHORIZED', 'admin token is required')
    }
    const hash = sha256(token.trim())
    if (this.options.breakGlassTokenHash !== undefined && hash === this.options.breakGlassTokenHash) {
      return { id: 'breakglass', name: 'break-glass', email: null, role: 'owner', breakGlass: true }
    }
    const member = this.store.state.members.find((item) => item.tokenHash === hash)
    if (member === undefined) throw new PobuddyError('ADMIN_UNAUTHORIZED', 'invalid admin token')
    if (member.status !== 'active') throw new PobuddyError('ADMIN_FORBIDDEN', 'member is disabled')
    return { id: member.id, name: member.name, email: member.email, role: member.role, breakGlass: false }
  }

  async logout(ctx: RequestContext): Promise<void> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'auth.logout',
      targetType: 'member',
      targetId: ctx.principal.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '管理台登出',
      detail: null,
    })
  }

  meta(): {
    product: string
    version: string
    dshVersion: string
    devTokens: boolean
    devAccounts: { role: AdminRole; name: string; token: string }[]
    boundary: readonly string[]
  } {
    const accounts: { role: AdminRole; name: string; token: string }[] = []
    if (this.options.devTokens) {
      for (const [id, token] of Object.entries(DEMO_TOKENS)) {
        const member = this.store.state.members.find((item) => item.id === id)
        if (member !== undefined) accounts.push({ role: member.role, name: member.name, token })
      }
    }
    return {
      product: 'pobuddy-dsh 管理台',
      version: this.options.serviceVersion ?? '0.1.0',
      dshVersion: this.store.state.system.dshVersion,
      devTokens: this.options.devTokens,
      devAccounts: accounts,
      boundary: ADMIN_BOUNDARIES,
    }
  }

  // ── 概览 ──────────────────────────────────────────────────────────────

  async overview(): Promise<Record<string, unknown>> {
    const state = this.store.state
    const sessions = await this.buildSessionViews()
    const pendingApprovals = state.approvals.filter((item) => item.status === 'pending')
    const oldestPending = pendingApprovals.reduce<number | null>((oldest, item) => {
      const age = Math.max(0, Math.round((this.clock() - Date.parse(item.createdAt)) / 1000))
      return oldest === null ? age : Math.max(oldest, age)
    }, null)
    const now = Date.now()
    const egressDenials = this.store
      .allAudit()
      .filter((event) => event.source === 'egress' && event.result === 'denied' && Date.parse(event.at) > now - 24 * 3600_000)
    const contractBlocked = state.contractTests.some((test) => test.status === 'failed' && test.upgradedAt === null)
    const pools = state.pools.map((pool) => {
      const workers = state.workers.filter((worker) => worker.poolId === pool.id)
      const capacity = workers.reduce((sum, worker) => sum + worker.capacity, 0)
      const used = workers.reduce((sum, worker) => sum + worker.used, 0)
      return {
        ...pool,
        workers: workers.length,
        onlineWorkers: workers.filter((worker) => worker.status === 'online' && worker.contractStatus === 'passed').length,
        capacity,
        used,
        queue: sessions.filter((session) => session.waiting !== null).length,
      }
    })
    const quotas = this.quota.snapshot(state.quotas).map((item) => {
      const policy = state.quotas.find((candidate) => candidate.id === item.policyId)
      return { ...item, tokensPerDay: policy?.tokensPerDay ?? 0 }
    })
    const topConsumers = sessions
      .reduce<{ owner: string; name: string; tokens: number; requests: number }[]>((out, session) => {
        const existing = out.find((item) => item.owner === session.owner)
        const tokens = session.usage.inputTokens + session.usage.outputTokens
        if (existing === undefined) {
          out.push({ owner: session.owner, name: this.memberName(session.owner), tokens, requests: session.usage.requests })
        } else {
          existing.tokens += tokens
          existing.requests += session.usage.requests
        }
        return out
      }, [])
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 5)

    const managed = sessions.filter((session) => session.mode === 'managed')
    const highCompliance = sessions.filter((session) => session.complianceTier === 'high')
    const alerts: { id: string; severity: 'info' | 'warning' | 'critical'; title: string; detail: string; link: string }[] = []
    if (state.system.degraded !== 'normal') {
      alerts.push({
        id: 'degraded',
        severity: state.system.degraded === 'read-only' ? 'critical' : 'warning',
        title: '控制面降级中',
        detail: `当前模式 ${state.system.degraded}；只读模式会拒绝新建会话与提交。`,
        link: '#/system',
      })
    }
    for (const provider of state.providers) {
      const readiness = this.providerReadiness(state, provider.id)
      if (!readiness.ready || provider.health === 'degraded') {
        alerts.push({
          id: `provider-${provider.id}`,
          severity: 'warning',
          title: `Provider ${provider.name} 不可用`,
          detail: `${readiness.reason}，健康 ${provider.health}。`,
          link: '#/gateway',
        })
      }
    }
    for (const worker of state.workers) {
      if (worker.status === 'online' && (worker.contractStatus !== 'passed' || worker.kernelLoaded)) {
        alerts.push({
          id: `worker-contract-${worker.id}`,
          severity: 'warning',
          title: `Worker ${worker.name} 被契约闸门阻止接单`,
          detail: worker.kernelLoaded ? '加载了 kernel 包（瘦执行端禁止）' : `契约状态 ${worker.contractStatus}`,
          link: '#/workers',
        })
      }
      if (worker.status === 'offline' && worker.pendingCalls > 0) {
        alerts.push({
          id: `worker-offline-${worker.id}`,
          severity: 'critical',
          title: `Worker ${worker.name} 断连且有在途调用`,
          detail: `${worker.pendingCalls} 个 pending call 需要重试或回收。`,
          link: '#/workers',
        })
      }
    }
    if (oldestPending !== null && state.policies.approval.enabled && oldestPending > state.policies.approval.timeoutSeconds) {
      alerts.push({
        id: 'approval-timeout',
        severity: 'critical',
        title: '审批积压已超时',
        detail: `最老待审批已等待 ${oldestPending}s，策略为超时 fail-closed；请执行超时扫描。`,
        link: '#/approvals',
      })
    }
    if (egressDenials.length > 0) {
      alerts.push({
        id: 'egress-denied',
        severity: 'warning',
        title: '24 小时内存在出网拒绝',
        detail: `${egressDenials.length} 次拒绝，最近目标 ${String(lastEgressTarget(egressDenials) ?? '未知')}。`,
        link: '#/audit',
      })
    }
    for (const session of sessions) {
      if (session.lease !== null && session.lease.expiresAt <= now && session.status === 'active') {
        alerts.push({
          id: `lease-${session.sessionId}`,
          severity: 'warning',
          title: '写权租约已过期',
          detail: `会话 ${session.sessionId} 的租约已过期，等待接管。`,
          link: '#/sessions',
        })
      }
    }
    if (contractBlocked) {
      alerts.push({
        id: 'contract-blocked',
        severity: 'info',
        title: 'DSH 升级被契约测试阻止',
        detail: '存在失败的候选版本；升级动作会被拒绝。',
        link: '#/system',
      })
    }

    return {
      generatedAt: nowIso(this.clock),
      degraded: state.system.degraded,
      dshVersion: state.system.dshVersion,
      sessions: {
        total: sessions.length,
        active: sessions.filter((session) => session.status === 'active').length,
        archived: sessions.filter((session) => session.status === 'archived').length,
        managed: managed.length,
        local: sessions.length - managed.length,
        highCompliance: highCompliance.length,
        waiting: sessions.filter((session) => session.waiting !== null).length,
        pendingTasks: sessions.reduce((sum, session) => sum + session.pendingTasks.total, 0),
      },
      khs: {
        instanceId: `cp-${process.pid}`,
        activeSessions: this.options.kernel?.activeCount ?? 0,
        maxActiveSessions: this.options.kernel?.maxActiveSessions ?? 0,
        healthy: state.system.degraded !== 'read-only',
        lastHeartbeatAt: nowIso(this.clock),
      },
      workers: {
        pools,
        total: state.workers.length,
        online: state.workers.filter((worker) => worker.status === 'online').length,
        accepting: state.workers.filter(
          (worker) => worker.status === 'online' && worker.contractStatus === 'passed' && !worker.kernelLoaded,
        ).length,
        contractBlocked: state.workers.filter((worker) => worker.contractStatus !== 'passed').length,
        queue: sessions.filter((session) => session.waiting !== null).length,
      },
      approvals: { pending: pendingApprovals.length, oldestAgeSeconds: oldestPending },
      quotas,
      topConsumers,
      auditGrades: {
        strong: managed.length,
        weak: sessions.filter((session) => session.auditGrade === 'weak').length,
        untrusted: sessions.filter((session) => session.mode === 'local').length,
      },
      egress: {
        denied24h: egressDenials.length,
        lastTargets: egressDenials.slice(0, 5).map((event) => lastEgressTarget([event])).filter((item) => item !== null),
      },
      contracts: {
        latest: state.contractTests[state.contractTests.length - 1] ?? null,
        blocked: contractBlocked,
      },
      providers: {
        total: state.providers.length,
        unhealthy: state.providers.filter(
          (provider) => !this.providerReadiness(state, provider.id).ready || provider.health === 'degraded',
        ).length,
      },
      alerts,
      quotaChecks: state.quotas.length,
    }
  }

  // ── 组织、成员与设备 ──────────────────────────────────────────────────

  listMembers(): Record<string, unknown> {
    const state = this.store.state
    return {
      members: state.members.map((member) => this.memberView(member)),
      roles: state.members.reduce<Record<string, number>>((out, member) => {
        out[member.role] = (out[member.role] ?? 0) + 1
        return out
      }, {}),
      identity: state.identity,
    }
  }

  async createMember(
    ctx: RequestContext,
    input: { name: string; email: string; role: AdminRole },
  ): Promise<{ member: Record<string, unknown>; token: string }> {
    assertCan(ctx.principal.role, 'members:write')
    if (!isRole(input.role)) throw new PobuddyError('BAD_REQUEST', 'invalid role')
    if (input.role === 'owner' && ctx.principal.role !== 'owner') {
      throw new PobuddyError('ADMIN_FORBIDDEN', 'only owner can grant owner role')
    }
    if (input.name.trim().length === 0 || !input.email.includes('@')) {
      throw new PobuddyError('BAD_REQUEST', 'name and email are required')
    }
    const token = randomToken()
    const now = nowIso(this.clock)
    const member: Member = {
      id: newId('u'),
      name: input.name.trim(),
      email: input.email.trim(),
      role: input.role,
      status: 'active',
      tokenHash: sha256(token),
      tokenHint: `${token.slice(0, 7)}…${token.slice(-4)}`,
      origin: 'api',
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    }
    await this.store.mutate((state) => {
      state.members.push(member)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'member.create',
      targetType: 'member',
      targetId: member.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `新增成员 ${member.name}（${member.role}）`,
      detail: { role: member.role, email: member.email },
    })
    return { member: this.memberView(member), token }
  }

  async updateMember(
    ctx: RequestContext,
    memberId: string,
    patch: { role?: AdminRole; status?: 'active' | 'disabled' },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'members:write')
    const member = this.requireMember(memberId)
    if (patch.role !== undefined && !isRole(patch.role)) throw new PobuddyError('BAD_REQUEST', 'invalid role')
    if (patch.role === 'owner' && ctx.principal.role !== 'owner') {
      throw new PobuddyError('ADMIN_FORBIDDEN', 'only owner can grant owner role')
    }
    if (member.role === 'owner' && (patch.role !== undefined && patch.role !== 'owner' || patch.status === 'disabled')) {
      const activeOwners = this.store.state.members.filter((item) => item.role === 'owner' && item.status === 'active')
      if (activeOwners.length <= 1) {
        throw new PobuddyError('ADMIN_CONFLICT', 'cannot demote or disable the last active owner')
      }
    }
    const before = { role: member.role, status: member.status }
    const updated = await this.store.mutate((state) => {
      const index = state.members.findIndex((item) => item.id === memberId)
      const current = state.members[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `member ${memberId} not found`)
      const next: Member = {
        ...current,
        ...(patch.role === undefined ? {} : { role: patch.role }),
        ...(patch.status === undefined ? {} : { status: patch.status }),
        updatedAt: nowIso(this.clock),
      }
      state.members[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'member.update',
      targetType: 'member',
      targetId: memberId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `成员 ${member.name} 变更角色/状态：${before.role}/${before.status} → ${updated.role}/${updated.status}`,
      detail: { before, after: { role: updated.role, status: updated.status } },
    })
    return this.memberView(updated)
  }

  async updateIdentity(
    ctx: RequestContext,
    patch: Partial<{
      oidcIssuer: string
      oidcClientId: string
      oidcClientSecretSet: boolean
      redirectUri: string
      allowedEmailDomains: string[]
      mfaRequired: boolean
      passwordLoginEnabled: boolean
      sessionTtlMinutes: number
    }>,
  ): Promise<IdentityConfig> {
    assertCan(ctx.principal.role, 'members:write')
    const updated = await this.store.mutate((state) => {
      state.identity = {
        ...state.identity,
        ...patch,
        updatedAt: nowIso(this.clock),
      }
      return state.identity
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'identity.update',
      targetType: 'identity',
      targetId: 'oidc',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '更新身份与登录会话策略',
      detail: {
        issuer: updated.oidcIssuer,
        mfaRequired: updated.mfaRequired,
        sessionTtlMinutes: updated.sessionTtlMinutes,
      },
    })
    return updated
  }

  listDevices(query: { status?: string; version?: string } = {}): Record<string, unknown> {
    const state = this.store.state
    const devices = state.devices.filter((device) => {
      if (query.status !== undefined && query.status.length > 0 && device.status !== query.status) return false
      if (query.version !== undefined && query.version.length > 0 && device.version !== query.version) return false
      return true
    })
    const versions = state.devices.reduce<Record<string, number>>((out, device) => {
      out[device.version] = (out[device.version] ?? 0) + 1
      return out
    }, {})
    return {
      devices: devices.map((device) => ({ ...device, memberName: this.memberName(device.memberId) })),
      enrollments: state.enrollments,
      versions,
      online: state.devices.filter((device) => device.status === 'online').length,
    }
  }

  async createEnrollment(
    ctx: RequestContext,
    input: { memberId: string; name: string; kind: Device['kind'] },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'devices:write')
    this.requireMember(input.memberId)
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'device name is required')
    if (input.kind !== 'desktop' && input.kind !== 'headless' && input.kind !== 'ssh') {
      throw new PobuddyError('BAD_REQUEST', 'invalid device kind')
    }
    const now = this.clock()
    const enrollment = {
      code: `DEV-${sha256(`${input.memberId}:${input.name}:${now}:${Math.random()}`).slice(0, 8).toUpperCase()}`,
      memberId: input.memberId,
      name: input.name.trim(),
      kind: input.kind,
      status: 'pending' as const,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * 60_000).toISOString(),
      decidedAt: null,
      decidedBy: null,
    }
    await this.store.mutate((state) => {
      state.enrollments.push(enrollment)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'device.enrollment.create',
      targetType: 'device-enrollment',
      targetId: enrollment.code,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `创建设备授权码 ${enrollment.code}（成员 ${this.memberName(input.memberId)}）`,
      detail: { memberId: input.memberId, kind: input.kind },
    })
    return enrollment
  }

  async decideEnrollment(ctx: RequestContext, code: string, approve: boolean): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'devices:write')
    const enrollment = this.store.state.enrollments.find((item) => item.code === code)
    if (enrollment === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `enrollment ${code} not found`)
    if (enrollment.status !== 'pending') throw new PobuddyError('ADMIN_CONFLICT', `enrollment is ${enrollment.status}`)
    const now = this.clock()
    if (Date.parse(enrollment.expiresAt) <= now) {
      await this.store.mutate((state) => {
        const index = state.enrollments.findIndex((item) => item.code === code)
        const current = state.enrollments[index]
        if (current !== undefined) state.enrollments[index] = { ...current, status: 'expired' }
      })
      throw new PobuddyError('ADMIN_CONFLICT', 'enrollment code expired')
    }
    let device: Device | null = null
    await this.store.mutate((state) => {
      const index = state.enrollments.findIndex((item) => item.code === code)
      const current = state.enrollments[index]
      if (current === undefined) return
      state.enrollments[index] = {
        ...current,
        status: approve ? 'approved' : 'denied',
        decidedAt: new Date(now).toISOString(),
        decidedBy: ctx.principal.id,
      }
      if (approve) {
        device = {
          id: newId('dev'),
          name: current.name,
          kind: current.kind,
          status: 'offline',
          version: '0.0.0',
          os: 'unknown',
          memberId: current.memberId,
          lastSeenAt: null,
          certificateFingerprint: `SHA256:${sha256(code).slice(0, 16)}…`,
          createdAt: new Date(now).toISOString(),
          revokedAt: null,
          origin: 'api',
        }
        state.devices.push(device)
      }
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: approve ? 'device.enrollment.approve' : 'device.enrollment.deny',
      targetType: 'device-enrollment',
      targetId: code,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: approve ? `批准设备接入 ${enrollment.name}` : `拒绝设备接入 ${enrollment.name}`,
      detail: { memberId: enrollment.memberId, deviceId: device === null ? null : (device as Device).id },
    })
    return { approved: approve, device }
  }

  async revokeDevice(ctx: RequestContext, deviceId: string): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'devices:write')
    const updated = await this.store.mutate((state) => {
      const index = state.devices.findIndex((item) => item.id === deviceId)
      const device = state.devices[index]
      if (device === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `device ${deviceId} not found`)
      const next: Device = {
        ...device,
        status: 'revoked',
        revokedAt: nowIso(this.clock),
        lastSeenAt: device.lastSeenAt,
      }
      state.devices[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'device.revoke',
      targetType: 'device',
      targetId: deviceId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `吊销设备 ${updated.name}（强制下线）`,
      detail: { memberId: updated.memberId, certificate: updated.certificateFingerprint },
    })
    return { ...updated, note: '吊销后设备强制下线，重新接入必须重新审批' }
  }

  // ── Worker 池 ─────────────────────────────────────────────────────────

  async listWorkers(): Promise<Record<string, unknown>> {
    const state = this.store.state
    const sessions = await this.buildSessionViews()
    const waiting = sessions.filter((session) => session.waiting !== null)
    const pools = state.pools.map((pool) => {
      const workers = state.workers.filter((worker) => worker.poolId === pool.id)
      const capacity = workers.reduce((sum, worker) => sum + worker.capacity, 0)
      const used = workers.reduce((sum, worker) => sum + worker.used, 0)
      return {
        ...pool,
        workers: workers.length,
        onlineWorkers: workers.filter(
          (worker) => worker.status === 'online' && worker.contractStatus === 'passed' && !worker.kernelLoaded,
        ).length,
        capacity,
        used,
        queue: waiting.filter((session) => session.waiting?.targetPool === pool.id).length,
      }
    })
    return {
      workers: state.workers.map((worker) => this.workerView(worker)),
      pools,
      waiting: waiting.map((session) => ({
        sessionId: session.sessionId,
        owner: session.owner,
        reason: session.waiting?.reason ?? '',
        targetPool: session.waiting?.targetPool ?? null,
        pendingTasks: session.pendingTasks,
      })),
    }
  }

  async registerWorker(
    ctx: RequestContext,
    input: {
      name: string
      kind: WorkerRecord['kind']
      poolId: string
      tags?: string[]
      capabilities?: string[]
      capacity?: number
      version?: string
      dshVersion?: string
      contractStatus?: WorkerRecord['contractStatus']
      kernelLoaded?: boolean
    },
  ): Promise<WorkerView> {
    assertCan(ctx.principal.role, 'workers:write')
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'worker name is required')
    if (!this.store.state.pools.some((pool) => pool.id === input.poolId)) {
      throw new PobuddyError('BAD_REQUEST', `pool ${input.poolId} not found`)
    }
    const now = nowIso(this.clock)
    const worker: WorkerRecord = {
      id: newId('w'),
      name: input.name.trim(),
      kind: input.kind,
      poolId: input.poolId,
      tags: input.tags ?? [],
      capabilities: input.capabilities ?? [],
      version: input.version ?? '0.0.0',
      capacity: input.capacity ?? 1,
      used: 0,
      pendingCalls: 0,
      leases: 0,
      status: 'offline',
      contractStatus: input.contractStatus ?? 'pending',
      contractCheckedAt: null,
      kernelLoaded: input.kernelLoaded ?? false,
      dshVersion: input.dshVersion ?? this.store.state.system.dshVersion,
      lastHeartbeatAt: null,
      origin: 'api',
      createdAt: now,
    }
    await this.store.mutate((state) => {
      state.workers.push(worker)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'worker.register',
      targetType: 'worker',
      targetId: worker.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `登记 Worker ${worker.name}（${worker.kind}/${worker.poolId}）`,
      detail: { poolId: worker.poolId, capacity: worker.capacity },
    })
    return this.workerView(worker)
  }

  async updateWorker(
    ctx: RequestContext,
    workerId: string,
    patch: Partial<{
      tags: string[]
      capabilities: string[]
      capacity: number
      status: WorkerRecord['status']
      contractStatus: WorkerRecord['contractStatus']
      kernelLoaded: boolean
      version: string
      pendingCalls: number
      used: number
      leases: number
    }>,
  ): Promise<WorkerView> {
    assertCan(ctx.principal.role, 'workers:write')
    const updated = await this.store.mutate((state) => {
      const index = state.workers.findIndex((item) => item.id === workerId)
      const worker = state.workers[index]
      if (worker === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `worker ${workerId} not found`)
      const next: WorkerRecord = {
        ...worker,
        ...patch,
        ...(patch.contractStatus === undefined ? {} : { contractCheckedAt: nowIso(this.clock) }),
      }
      state.workers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'worker.update',
      targetType: 'worker',
      targetId: workerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新 Worker ${updated.name}（契约 ${updated.contractStatus}，容量 ${updated.capacity}）`,
      detail: { patch: toJson(patch) },
    })
    return this.workerView(updated)
  }

  async setWorkerDrain(ctx: RequestContext, workerId: string, drain: boolean): Promise<WorkerView> {
    assertCan(ctx.principal.role, 'workers:write')
    const updated = await this.store.mutate((state) => {
      const index = state.workers.findIndex((item) => item.id === workerId)
      const worker = state.workers[index]
      if (worker === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `worker ${workerId} not found`)
      if (drain && worker.status === 'offline') {
        throw new PobuddyError('ADMIN_CONFLICT', 'worker is offline; nothing to drain')
      }
      const next: WorkerRecord = { ...worker, status: drain ? 'draining' : 'online' }
      state.workers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: drain ? 'worker.drain' : 'worker.resume',
      targetType: 'worker',
      targetId: workerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: drain ? `Worker ${updated.name} 进入 drain，不再接新单` : `Worker ${updated.name} 恢复接单`,
      detail: { pendingCalls: updated.pendingCalls, leases: updated.leases },
    })
    return this.workerView(updated)
  }

  async decommissionWorker(ctx: RequestContext, workerId: string): Promise<WorkerView> {
    assertCan(ctx.principal.role, 'workers:write')
    const worker = this.store.state.workers.find((item) => item.id === workerId)
    if (worker === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `worker ${workerId} not found`)
    if (worker.pendingCalls > 0 || worker.leases > 0 || worker.used > 0) {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'worker.decommission',
        targetType: 'worker',
        targetId: workerId,
        sessionId: null,
        result: 'denied',
        evidence: 'strong',
        summary: `拒绝下线 Worker ${worker.name}：drain 未完成`,
        detail: { pendingCalls: worker.pendingCalls, leases: worker.leases, used: worker.used },
      })
      throw new PobuddyError('ADMIN_CONFLICT', 'drain is not complete: pending calls or leases remain')
    }
    const updated = await this.store.mutate((state) => {
      const index = state.workers.findIndex((item) => item.id === workerId)
      const current = state.workers[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `worker ${workerId} not found`)
      const next: WorkerRecord = { ...current, status: 'offline' }
      state.workers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'worker.decommission',
      targetType: 'worker',
      targetId: workerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `Worker ${updated.name} 已下线`,
      detail: null,
    })
    return this.workerView(updated)
  }

  async createPool(
    ctx: RequestContext,
    input: {
      name: string
      kind: WorkerRecord['kind']
      maxConcurrency: number
      queueLimit?: number
      queueTimeoutSeconds?: number
      fairness?: string
      egressAllowlist?: string[]
      imagePolicy?: string | null
      recycleAfterCalls?: number | null
    },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'workers:write')
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'pool name is required')
    if (!isWorkerKind(input.kind)) throw new PobuddyError('BAD_REQUEST', 'invalid pool kind')
    if (!Number.isFinite(input.maxConcurrency) || input.maxConcurrency <= 0) {
      throw new PobuddyError('BAD_REQUEST', 'maxConcurrency must be positive')
    }
    if (input.egressAllowlist !== undefined) {
      this.assertEgressHosts(input.egressAllowlist)
    }
    const now = nowIso(this.clock)
    const pool = {
      id: newId('pool'),
      name: input.name.trim(),
      kind: input.kind,
      maxConcurrency: Math.floor(input.maxConcurrency),
      queueLimit: Math.floor(input.queueLimit ?? 20),
      queueTimeoutSeconds: Math.floor(input.queueTimeoutSeconds ?? 120),
      fairness: normalizeFairness(input.fairness),
      egressAllowlist: input.egressAllowlist ?? [],
      imagePolicy: input.imagePolicy ?? null,
      recycleAfterCalls: input.recycleAfterCalls ?? null,
      draining: false,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.mutate((state) => {
      state.pools.push(pool)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'pool.create',
      targetType: 'worker-pool',
      targetId: pool.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `新建执行池 ${pool.name}（${pool.kind}，并发 ${pool.maxConcurrency}）`,
      detail: { egressAllowlist: toJson(pool.egressAllowlist) },
    })
    return pool
  }

  async updatePool(
    ctx: RequestContext,
    poolId: string,
    patch: Partial<{
      maxConcurrency: number
      queueLimit: number
      queueTimeoutSeconds: number
      fairness: string
      egressAllowlist: string[]
      imagePolicy: string | null
      recycleAfterCalls: number | null
      draining: boolean
    }>,
  ): Promise<WorkerPool> {
    assertCan(ctx.principal.role, 'workers:write')
    if (patch.egressAllowlist !== undefined) this.assertEgressHosts(patch.egressAllowlist)
    const updated = await this.store.mutate((state) => {
      const index = state.pools.findIndex((item) => item.id === poolId)
      const pool = state.pools[index]
      if (pool === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `pool ${poolId} not found`)
      const next: WorkerPool = {
        ...pool,
        maxConcurrency: patch.maxConcurrency ?? pool.maxConcurrency,
        queueLimit: patch.queueLimit ?? pool.queueLimit,
        queueTimeoutSeconds: patch.queueTimeoutSeconds ?? pool.queueTimeoutSeconds,
        fairness: patch.fairness === undefined ? pool.fairness : normalizeFairness(patch.fairness),
        egressAllowlist: patch.egressAllowlist ?? pool.egressAllowlist,
        imagePolicy: patch.imagePolicy === undefined ? pool.imagePolicy : patch.imagePolicy,
        recycleAfterCalls: patch.recycleAfterCalls === undefined ? pool.recycleAfterCalls : patch.recycleAfterCalls,
        draining: patch.draining ?? pool.draining,
        updatedAt: nowIso(this.clock),
      }
      state.pools[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'pool.update',
      targetType: 'worker-pool',
      targetId: poolId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新执行池 ${updated.name}（并发 ${updated.maxConcurrency}，队列 ${updated.queueLimit}）`,
      detail: { patch: toJson(patch) },
    })
    return updated
  }

  // ── 能力注册表与路由 ──────────────────────────────────────────────────

  listCapabilities(): Record<string, unknown> {
    const state = this.store.state
    const tools = this.options.toolCatalog?.names?.() ?? []
    const registered = new Set(state.capabilities.map((capability) => capability.name))
    return {
      capabilities: state.capabilities,
      /** 部署侧登记的工具目录（POBUDDY_TOOLS / 连接器）；缺目录时为空。 */
      tools,
      /** 部署侧已登记、治理侧未登记能力的工具：写进会话就会 fail-closed。 */
      unregisteredTools: tools.filter((tool) => !registered.has(tool)),
      pools: state.pools.map((pool) => ({ id: pool.id, name: pool.name, kind: pool.kind, draining: pool.draining })),
      members: state.members
        .filter((member) => member.status === 'active')
        .map((member) => ({ id: member.id, name: member.name, role: member.role })),
      policyVersion: state.policyVersions.length,
      routing: state.policies.routing,
      personal: state.policies.personal,
    }
  }

  async upsertCapability(
    ctx: RequestContext,
    input: {
      name: string
      version?: string
      trustLevel: TrustLevel
      allowedPools?: string[]
      allowDesktop?: boolean
      allowSsh?: boolean
      defaultPool?: string | null
      enabled?: boolean
      denyReason?: string | null
    },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'capabilities:write')
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'capability name is required')
    if (!isTrustLevel(input.trustLevel)) throw new PobuddyError('BAD_REQUEST', 'invalid trust level')
    for (const poolId of input.allowedPools ?? []) {
      if (!this.store.state.pools.some((pool) => pool.id === poolId)) {
        throw new PobuddyError('BAD_REQUEST', `pool ${poolId} not found`)
      }
    }
    if (input.defaultPool !== undefined && input.defaultPool !== null) {
      if (!this.store.state.pools.some((pool) => pool.id === input.defaultPool)) {
        throw new PobuddyError('BAD_REQUEST', `pool ${input.defaultPool} not found`)
      }
    }
    const now = nowIso(this.clock)
    const capability: Capability = {
      name: input.name.trim(),
      version: input.version ?? '1.0.0',
      trustLevel: input.trustLevel,
      allowedPools: input.allowedPools ?? (input.trustLevel === 'code' ? ['pool-container'] : []),
      allowDesktop: input.allowDesktop ?? false,
      allowSsh: input.allowSsh ?? false,
      defaultPool:
        input.defaultPool === undefined
          ? input.trustLevel === 'code'
            ? 'pool-container'
            : null
          : input.defaultPool,
      enabled: input.enabled ?? true,
      denyReason: input.denyReason ?? null,
      updatedAt: now,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      const index = state.capabilities.findIndex((item) => item.name === capability.name)
      if (index === -1) state.capabilities.push(capability)
      else state.capabilities[index] = { ...capability, origin: state.capabilities[index]?.origin ?? 'api' }
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'capability.upsert',
      targetType: 'capability',
      targetId: capability.name,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `登记能力 ${capability.name}（${capability.trustLevel}）`,
      detail: {
        allowedPools: toJson(capability.allowedPools),
        allowDesktop: capability.allowDesktop,
        enabled: capability.enabled,
      },
    })
    return { ...capability, policyVersion: this.store.state.policyVersions.length }
  }

  async simulateRoute(ctx: RequestContext, capabilityName: string, routeContext: RouteContext): Promise<RouteDecision> {
    assertCan(ctx.principal.role, 'capabilities:read')
    const state = this.store.state
    const capability = state.capabilities.find((item) => item.name === capabilityName)
    const checks: { check: string; ok: boolean; detail: string }[] = []
    const deny = (reason: string, check = 'policy'): RouteDecision => ({
      allowed: false,
      decisions: [...checks, { check, ok: false, detail: reason }],
      reason,
      target: { kind: 'none', workerId: null, poolId: null },
      policyVersion: state.policyVersions.length,
      agentTrust: capability?.trustLevel ?? null,
    })

    if (capability === undefined) {
      const decision = deny('未注册能力，fail-closed 拒绝', 'capability-registered')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    checks.push({ check: 'capability-registered', ok: true, detail: `已注册，信任级别 ${capability.trustLevel}` })
    if (!capability.enabled) {
      const decision = deny(capability.denyReason ?? '能力已禁用', 'capability-enabled')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    checks.push({ check: 'capability-enabled', ok: true, detail: '能力启用中' })

    if (routeContext.mode === 'local') {
      const decision = deny('local 模式不参与控制面路由，且属于弱审计', 'local-mode')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    checks.push({ check: 'local-mode', ok: true, detail: 'managed 模式由控制面路由' })

    if (routeContext.complianceTier === 'high') {
      const high = state.policies.routing.highCompliance
      if (capability.trustLevel === 'device') {
        const allowed =
          (high.allowDesktop && routeContext.pool === 'pool-desktop') ||
          (high.allowSsh && routeContext.pool === 'pool-ssh')
        if (!allowed || high.forceContainer) {
          const decision = deny('高合规会话禁止桌面/SSH/local 承接，必须容器化', 'high-compliance')
          await this.auditRoute(ctx, capabilityName, routeContext, decision)
          return decision
        }
      }
      if (capability.trustLevel === 'code' && !high.forceContainer) {
        const decision = deny('高合规要求 code 能力强制容器', 'high-compliance')
        await this.auditRoute(ctx, capabilityName, routeContext, decision)
        return decision
      }
      checks.push({ check: 'high-compliance', ok: true, detail: '高合规档位约束满足（容器或强审计进程内）' })
    }

    if (capability.trustLevel === 'trusted') {
      const decision: RouteDecision = {
        allowed: true,
        decisions: [...checks, { check: 'placement', ok: true, detail: '在控制面进程内执行（强审计）' }],
        reason: '可信能力路由到 InProcessExecHost',
        target: { kind: 'in-process', workerId: null, poolId: null },
        policyVersion: state.policyVersions.length,
        agentTrust: capability.trustLevel,
      }
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }

    if (capability.trustLevel === 'code') {
      const poolId = routeContext.pool ?? capability.defaultPool ?? 'pool-container'
      const pool = state.pools.find((item) => item.id === poolId)
      if (pool === undefined || pool.kind !== 'container') {
        const decision = deny(`code 能力必须落到容器池，目标 ${poolId} 不满足`, 'placement')
        await this.auditRoute(ctx, capabilityName, routeContext, decision)
        return decision
      }
      if (pool.draining) {
        const decision = deny(`容器池 ${poolId} 正在 drain`, 'pool-accepting')
        await this.auditRoute(ctx, capabilityName, routeContext, decision)
        return decision
      }
      if (
        routeContext.complianceTier === 'high' &&
        state.policies.routing.highCompliance.egressAllowlist &&
        pool.egressAllowlist.length === 0
      ) {
        const decision = deny(`容器池 ${poolId} 未配置 egress 白名单，高合规拒绝承接`, 'egress-allowlist')
        await this.auditRoute(ctx, capabilityName, routeContext, decision)
        return decision
      }
      const eligible = state.workers.filter(
        (worker) =>
          worker.poolId === poolId &&
          worker.status === 'online' &&
          worker.contractStatus === 'passed' &&
          !worker.kernelLoaded &&
          worker.used < worker.capacity,
      )
      if (eligible.length === 0) {
        const decision = deny(`容器池 ${poolId} 无可用 worker（契约/容量/在线）`, 'worker-eligible')
        await this.auditRoute(ctx, capabilityName, routeContext, decision)
        return decision
      }
      const worker = eligible[0] as WorkerRecord
      const decision: RouteDecision = {
        allowed: true,
        decisions: [...checks, { check: 'placement', ok: true, detail: `落到容器池 ${poolId}，worker ${worker.id}` }],
        reason: 'code 能力路由到 ContainerExecHost',
        target: { kind: 'container', workerId: worker.id, poolId },
        policyVersion: state.policyVersions.length,
        agentTrust: capability.trustLevel,
      }
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }

    // device：放置标签解析
    const poolId = routeContext.pool ?? capability.defaultPool
    if (poolId === null || poolId === undefined) {
      const decision = deny('device 能力必须声明放置池', 'placement')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    if (!capability.allowedPools.includes(poolId)) {
      const decision = deny(`放置池 ${poolId} 不在能力允许范围 ${capability.allowedPools.join(',') || '(空)'}`, 'placement')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    const pool = state.pools.find((item) => item.id === poolId)
    if (pool === undefined) {
      const decision = deny(`放置池 ${poolId} 不存在`, 'placement')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    if (pool.kind === 'desktop' && !capability.allowDesktop) {
      const decision = deny('能力不允许桌面执行端承接', 'placement')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    if (pool.kind === 'ssh' && !capability.allowSsh) {
      const decision = deny('能力不允许 SSH 主机承接', 'placement')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    if (pool.draining) {
      const decision = deny(`执行池 ${poolId} 正在 drain`, 'pool-accepting')
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    const eligible = state.workers.filter((worker) => {
      if (worker.poolId !== poolId) return false
      if (worker.status !== 'online' || worker.contractStatus !== 'passed' || worker.kernelLoaded) return false
      if (worker.used >= worker.capacity) return false
      if (routeContext.desktop !== undefined) {
        if (worker.kind !== 'desktop' || !worker.tags.includes(`user:${routeContext.desktop}`)) return false
      }
      return capabilityMatchesWorker(capability.name, worker)
    })
    if (eligible.length === 0) {
      const decision = deny(
        routeContext.desktop === undefined
          ? `执行池 ${poolId} 无满足契约与容量的在线 worker`
          : `成员 ${routeContext.desktop} 没有在线且满足契约的桌面执行端`,
        'worker-eligible',
      )
      await this.auditRoute(ctx, capabilityName, routeContext, decision)
      return decision
    }
    const worker = eligible[0] as WorkerRecord
    const decision: RouteDecision = {
      allowed: true,
      decisions: [...checks, { check: 'placement', ok: true, detail: `落到 ${poolId} 的 worker ${worker.name}` }],
      reason: 'device 能力路由到 ManagedWorkerExecHost',
      target: { kind: 'worker', workerId: worker.id, poolId },
      policyVersion: state.policyVersions.length,
      agentTrust: capability.trustLevel,
    }
    await this.auditRoute(ctx, capabilityName, routeContext, decision)
    return decision
  }

  // ── 策略与 PEP ────────────────────────────────────────────────────────

  listPolicies(): Record<string, unknown> {
    const state = this.store.state
    return {
      policies: state.policies,
      versions: state.policyVersions.map((version) => ({
        version: version.version,
        checksum: version.checksum,
        message: version.message,
        createdAt: version.createdAt,
        createdBy: version.createdBy,
        active: version.version === state.policyVersions.length,
      })),
      members: state.members.map((member) => ({ id: member.id, name: member.name, role: member.role })),
    }
  }

  async addDlpRule(
    ctx: RequestContext,
    input: { name: string; scope: DlpRule['scope']; pattern: string; action: DlpRule['action']; severity?: DlpRule['severity'] },
  ): Promise<DlpRule> {
    assertCan(ctx.principal.role, 'policies:write')
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'rule name is required')
    if (input.scope !== 'context-pre' && input.scope !== 'tool-output') throw new PobuddyError('BAD_REQUEST', 'invalid scope')
    if (input.action !== 'block' && input.action !== 'redact') throw new PobuddyError('BAD_REQUEST', 'invalid action')
    assertRegex(input.pattern)
    const rule: DlpRule = {
      id: newId('dlp'),
      name: input.name.trim(),
      scope: input.scope,
      pattern: input.pattern,
      action: input.action,
      severity: input.severity ?? 'medium',
      enabled: true,
      falsePositiveAppeal: input.action === 'redact',
      updatedAt: nowIso(this.clock),
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, dlp: [...bundle.dlp, rule] }), `新增 DLP 规则 ${rule.name}`)
    return rule
  }

  async updateDlpRule(ctx: RequestContext, ruleId: string, patch: Partial<DlpRule>): Promise<DlpRule> {
    assertCan(ctx.principal.role, 'policies:write')
    const existing = this.store.state.policies.dlp.find((rule) => rule.id === ruleId)
    if (existing === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `dlp rule ${ruleId} not found`)
    if (patch.pattern !== undefined) assertRegex(patch.pattern)
    const updated: DlpRule = { ...existing, ...patch, id: ruleId, updatedAt: nowIso(this.clock) }
    await this.commitPolicy(
      ctx,
      (bundle) => ({ ...bundle, dlp: bundle.dlp.map((rule) => (rule.id === ruleId ? updated : rule)) }),
      `更新 DLP 规则 ${updated.name}`,
    )
    return updated
  }

  async deleteDlpRule(ctx: RequestContext, ruleId: string): Promise<{ deleted: boolean }> {
    assertCan(ctx.principal.role, 'policies:write')
    if (!this.store.state.policies.dlp.some((rule) => rule.id === ruleId)) {
      throw new PobuddyError('ADMIN_NOT_FOUND', `dlp rule ${ruleId} not found`)
    }
    await this.commitPolicy(
      ctx,
      (bundle) => ({ ...bundle, dlp: bundle.dlp.filter((rule) => rule.id !== ruleId) }),
      `删除 DLP 规则 ${ruleId}`,
    )
    return { deleted: true }
  }

  async updateApprovalPolicy(ctx: RequestContext, patch: Partial<ApprovalPolicy>): Promise<ApprovalPolicy> {
    assertCan(ctx.principal.role, 'policies:write')
    const current = this.store.state.policies.approval
    const next: ApprovalPolicy = { ...current, ...patch, timeoutAction: 'deny', updatedAt: nowIso(this.clock) }
    if (next.timeoutSeconds < 30) throw new PobuddyError('BAD_REQUEST', 'timeoutSeconds must be >= 30')
    for (const memberId of next.approvers) this.requireMember(memberId)
    for (const [memberId, delegates] of Object.entries(next.delegates)) {
      this.requireMember(memberId)
      for (const delegate of delegates) this.requireMember(delegate)
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, approval: next }), '更新工具审批策略')
    return next
  }

  async updateRoutingPolicy(ctx: RequestContext, patch: Partial<RoutingPolicy>): Promise<RoutingPolicy> {
    assertCan(ctx.principal.role, 'policies:write')
    const current = this.store.state.policies.routing
    const next: RoutingPolicy = {
      ...current,
      ...patch,
      failClosed: true,
      defaultDeny: true,
      highCompliance: { ...current.highCompliance, ...(patch.highCompliance ?? {}) },
      updatedAt: nowIso(this.clock),
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, routing: next }), '更新路由策略')
    return next
  }

  async updateEgressPolicy(
    ctx: RequestContext,
    patch: Partial<Pick<EgressPolicy, 'containerAllowlist'>>,
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'policies:write')
    if (patch.containerAllowlist !== undefined) this.assertEgressHosts(patch.containerAllowlist)
    const current = this.store.state.policies.egress
    const next = {
      ...current,
      ...(patch.containerAllowlist === undefined ? {} : { containerAllowlist: patch.containerAllowlist }),
      updatedAt: nowIso(this.clock),
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, egress: next }), '更新出网策略')
    return next
  }

  async updatePersonalPolicy(
    ctx: RequestContext,
    patch: Partial<{ enabled: boolean; allowedMembers: string[]; requiresOwnDevice: boolean }>,
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'policies:write')
    for (const memberId of patch.allowedMembers ?? []) this.requireMember(memberId)
    const current = this.store.state.policies.personal
    const next = {
      ...current,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.allowedMembers === undefined ? {} : { allowedMembers: patch.allowedMembers }),
      ...(patch.requiresOwnDevice === undefined ? {} : { requiresOwnDevice: patch.requiresOwnDevice }),
      updatedAt: nowIso(this.clock),
    }
    await this.commitPolicy(ctx, (bundle) => ({ ...bundle, personal: next }), '更新个人模式治理策略')
    return next
  }

  async rollbackPolicy(ctx: RequestContext, version: number): Promise<PolicyRollbackResult> {
    assertCan(ctx.principal.role, 'policies:rollback')
    const target = this.store.state.policyVersions.find((item) => item.version === version)
    if (target === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `policy version ${version} not found`)
    const from = this.store.state.policyVersions.length
    await this.commitPolicy(ctx, () => structuredClone(target.bundle), `回滚策略到 v${version}`, `rollback from v${from}`)
    return { activeVersion: this.store.state.policyVersions.length, fromVersion: from, targetVersion: version }
  }

  testDlp(text: string, scope: DlpRule['scope']): DlpTestResult {
    const rules = this.store.state.policies.dlp.filter((rule) => rule.enabled && rule.scope === scope)
    const matches: { id: string; name: string; action: string; severity: string }[] = []
    let redacted = text
    let blocked = false
    for (const rule of rules) {
      let regex: RegExp
      try {
        regex = new RegExp(rule.pattern, 'gi')
      } catch {
        continue
      }
      if (!regex.test(text)) continue
      matches.push({ id: rule.id, name: rule.name, action: rule.action, severity: rule.severity })
      if (rule.action === 'block') blocked = true
      else redacted = redacted.replace(regex, `[已脱敏:${rule.name}]`)
    }
    return {
      blocked,
      matches,
      originalLength: text.length,
      redacted: maskLocalPaths(redacted),
      note: blocked ? '命中 block 规则：内容不得进入模型上下文' : '未命中阻断规则',
    }
  }

  async checkEgress(ctx: RequestContext, host: string, poolId?: string): Promise<EgressCheckResult> {
    assertCan(ctx.principal.role, 'policies:read')
    const policy = this.store.state.policies.egress
    const normalized = host.trim().toLowerCase()
    const privateHost = isPrivateHost(normalized)
    const allowed = !privateHost && hostMatches(normalized, policy.containerAllowlist)
    const result = {
      host: normalized,
      poolId: poolId ?? 'pool-container',
      allowed,
      privateHost,
      matchedAllowlist: allowed,
      note: privateHost
        ? '私网/回环目标一律拒绝（fail-closed）'
        : allowed
          ? '命中容器 egress 白名单'
          : '未命中白名单，拒绝出网',
    }
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'egress',
      action: 'egress.check',
      targetType: 'egress-host',
      targetId: normalized,
      sessionId: null,
      result: allowed ? 'allowed' : 'denied',
      evidence: 'strong',
      summary: allowed ? `出网探测放行 ${normalized}` : `出网探测拒绝 ${normalized}`,
      detail: { ...result, allowlist: toJson(policy.containerAllowlist) },
    })
    return result
  }

  // ── 模型网关与配额 ────────────────────────────────────────────────────

  listGateway(): Record<string, unknown> {
    const state = this.store.state
    return {
      providers: state.providers.map((provider) => this.providerView(provider)),
      models: state.models.map((model) => this.modelView(model)),
      quotas: state.quotas.map((policy) => ({
        ...policy,
        usage: this.quota.snapshot([policy])[0] ?? null,
        ...this.quotaOrphanNote(policy),
      })),
      archivePolicy: state.archivePolicy,
      gatewayUrl: this.options.gatewayUrl ?? null,
      secretStore: this.secrets.kind,
      members: state.members.map((member) => ({ id: member.id, name: member.name, role: member.role })),
    }
  }

  listProviders(): ProviderView[] {
    return this.store.state.providers.map((provider) => this.providerView(provider))
  }

  providerView(provider: ProviderRecord): ProviderView {
    const modelCount = this.store.state.models.filter((model) => model.providerId === provider.id).length
    const readiness = this.providerReadiness(this.store.state, provider.id)
    return { ...provider, modelCount, ready: readiness.ready, readyNote: readiness.reason }
  }

  modelView(model: ModelEntry): ModelView {
    const state = this.store.state
    const provider = state.providers.find((item) => item.id === model.providerId)
    const providerReady = this.providerReadiness(state, model.providerId)
    const ready = model.status === 'enabled' && providerReady.ready
    return {
      ...model,
      providerName: provider?.name ?? '（Provider 已删除）',
      ready,
      readyNote: model.status === 'enabled' ? providerReady.reason : `模型${model.status === 'disabled' ? '已停用' : '已弃用'}`,
      visibleMemberCount: model.visibility.allMembers ? null : model.visibility.memberIds.length,
    }
  }

  async createProvider(
    ctx: RequestContext,
    input: {
      name: string
      baseUrl: string
      apiKey?: string
      timeoutMs?: number
      maxRetries?: number
    },
  ): Promise<ProviderView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const name = input.name.trim()
    const baseUrl = normalizeBaseUrl(input.baseUrl)
    const timeoutMs = clampInteger(input.timeoutMs ?? 120_000, 30_000, 600_000, 'timeoutMs')
    const maxRetries = clampInteger(input.maxRetries ?? 1, 0, 3, 'maxRetries')
    const existing = this.store.state.providers.find((item) => item.name.trim().toLowerCase() === name.toLowerCase())
    if (existing !== undefined) {
      throw new PobuddyError('ADMIN_CONFLICT', `provider name ${name} already exists`, { detail: { id: existing.id } })
    }
    const now = nowIso(this.clock)
    const provider: ProviderRecord = {
      id: newId('prov'),
      name,
      vendor: 'openai-compatible',
      baseUrl,
      status: 'enabled',
      hasApiKey: false,
      apiKeyHint: null,
      apiKeyUpdatedAt: null,
      timeoutMs,
      maxRetries,
      health: 'unknown',
      lastCheckedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.providers.push(provider)
    })
    let saved = provider
    if (input.apiKey !== undefined && input.apiKey.trim().length > 0) {
      saved = await this.writeProviderSecret(provider.id, input.apiKey)
    }
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.create',
      targetType: 'provider',
      targetId: provider.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `新建 Provider ${provider.name}`,
      detail: { host: hostOf(provider.baseUrl), vendor: provider.vendor, hasApiKey: saved.hasApiKey },
    })
    return this.providerView(saved)
  }

  async updateProvider(
    ctx: RequestContext,
    providerId: string,
    patch: Partial<Pick<ProviderRecord, 'name' | 'baseUrl' | 'timeoutMs' | 'maxRetries'>>,
  ): Promise<ProviderView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const name = patch.name === undefined ? undefined : patch.name.trim()
    const baseUrl = patch.baseUrl === undefined ? undefined : normalizeBaseUrl(patch.baseUrl)
    const timeoutMs =
      patch.timeoutMs === undefined ? undefined : clampInteger(patch.timeoutMs, 30_000, 600_000, 'timeoutMs')
    const maxRetries =
      patch.maxRetries === undefined ? undefined : clampInteger(patch.maxRetries, 0, 3, 'maxRetries')
    const changed: string[] = []
    const updated = await this.store.mutate((state) => {
      const index = state.providers.findIndex((item) => item.id === providerId)
      const provider = state.providers[index]
      if (provider === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
      if (name !== undefined && name.toLowerCase() !== provider.name.toLowerCase()) {
        const clash = state.providers.some(
          (item) => item.id !== providerId && item.name.trim().toLowerCase() === name.toLowerCase(),
        )
        if (clash) throw new PobuddyError('ADMIN_CONFLICT', `provider name ${name} already exists`)
        changed.push('name')
      }
      if (baseUrl !== undefined && baseUrl !== provider.baseUrl) changed.push('baseUrl')
      if (timeoutMs !== undefined && timeoutMs !== provider.timeoutMs) changed.push('timeoutMs')
      if (maxRetries !== undefined && maxRetries !== provider.maxRetries) changed.push('maxRetries')
      const next: ProviderRecord = {
        ...provider,
        ...(name === undefined ? {} : { name }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        updatedAt: nowIso(this.clock),
      }
      state.providers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.update',
      targetType: 'provider',
      targetId: providerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新 Provider ${updated.name}（${changed.length === 0 ? '无字段变化' : changed.join(', ')}）`,
      detail: { host: hostOf(updated.baseUrl), fields: changed },
    })
    return this.providerView(updated)
  }

  /** 密钥只写不读：入参是明文，返回值只带末 4 位提示。 */
  async setProviderSecret(ctx: RequestContext, providerId: string, apiKey: string): Promise<ProviderView> {
    assertCan(ctx.principal.role, 'gateway:write')
    if (apiKey.trim().length < 8) throw new PobuddyError('BAD_REQUEST', 'api key is too short')
    const provider = this.requireProvider(providerId)
    const updated = await this.writeProviderSecret(provider.id, apiKey)
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.secret.rotate',
      targetType: 'provider',
      targetId: providerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `轮换 Provider ${provider.name} 密钥`,
      detail: { hint: updated.apiKeyHint },
    })
    return this.providerView(updated)
  }

  async disableProvider(ctx: RequestContext, providerId: string): Promise<{ provider: ProviderView; affectedSessions: readonly string[] }> {
    assertCan(ctx.principal.role, 'gateway:write')
    const provider = this.requireProvider(providerId)
    const affected = await this.activeSessionsForModels(
      this.store.state.models.filter((model) => model.providerId === providerId).map((model) => model.id),
    )
    const updated = await this.store.mutate((state) => {
      const index = state.providers.findIndex((item) => item.id === providerId)
      const current = state.providers[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
      const next: ProviderRecord = { ...current, status: 'disabled', updatedAt: nowIso(this.clock) }
      state.providers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.disable',
      targetType: 'provider',
      targetId: providerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `停用 Provider ${provider.name}（影响 ${affected.length} 个活跃会话）`,
      detail: { affectedSessions: toJson(affected) },
    })
    return { provider: this.providerView(updated), affectedSessions: affected }
  }

  async enableProvider(ctx: RequestContext, providerId: string): Promise<ProviderView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const provider = this.requireProvider(providerId)
    const updated = await this.store.mutate((state) => {
      const index = state.providers.findIndex((item) => item.id === providerId)
      const current = state.providers[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
      const next: ProviderRecord = { ...current, status: 'enabled', updatedAt: nowIso(this.clock) }
      state.providers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.enable',
      targetType: 'provider',
      targetId: providerId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `恢复 Provider ${provider.name}`,
      detail: {},
    })
    return this.providerView(updated)
  }

  /**
   * 测试连接：探测「地址可达 + 密钥可用 + 已配置模型 ID 在上游列表内」，不修改配置、不影响进行中的会话。
   * 密钥无效、地址不可达与模型 ID 不在上游列表分开返回，便于界面给出不同处置建议。
   */
  async checkProvider(
    ctx: RequestContext,
    providerId: string,
  ): Promise<{
    provider: ProviderView
    result: {
      ok: boolean
      category: 'ok' | 'unauthorized' | 'unreachable' | 'timeout' | 'no-key' | 'model-id-invalid'
      status: number | null
      detail: string
      latencyMs: number
      supportedModels: readonly string[]
      invalidModels: readonly string[]
    }
  }> {
    assertCan(ctx.principal.role, 'gateway:write')
    const provider = this.requireProvider(providerId)
    const started = Date.now()
    let category: 'ok' | 'unauthorized' | 'unreachable' | 'timeout' | 'no-key' | 'model-id-invalid' = 'no-key'
    let status: number | null = null
    let detail = '未配置密钥'
    let supportedModels: readonly string[] = []
    let invalidModels: readonly string[] = []
    if (provider.baseUrl.trim().length === 0) {
      category = 'unreachable'
      detail = '未录入接入地址'
    } else if (provider.hasApiKey) {
      const apiKey = await this.secrets.get(secretRef(provider.id))
      if (apiKey === undefined) {
        detail = '密钥存储中找不到该 Provider 的密钥'
      } else {
        try {
          const response = await this.fetchImpl(`${provider.baseUrl.replace(/\/+$/, '')}/models`, {
            headers: { authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(Math.min(provider.timeoutMs, 5_000)),
          })
          status = response.status
          if (response.ok) {
            supportedModels = parseUpstreamModelIds(await response.json().catch(() => null)) ?? []
            if (supportedModels.length > 0) {
              const configured = [
                ...new Set(
                  this.store.state.models
                    .filter((model) => model.providerId === provider.id)
                    .map((model) => model.modelId),
                ),
              ]
              invalidModels = configured.filter((modelId) => !supportedModels.includes(modelId))
            }
            if (invalidModels.length > 0) {
              category = 'model-id-invalid'
              detail = upstreamModelIdHint(invalidModels, supportedModels)
            } else {
              category = 'ok'
              detail = `上游 /models 返回 ${response.status}`
            }
          } else if (response.status === 401 || response.status === 403) {
            category = 'unauthorized'
            detail = 'Provider 密钥无效'
          } else {
            category = 'unreachable'
            detail = `上游返回 ${response.status}`
          }
        } catch (error) {
          const name = error instanceof Error ? error.name : ''
          category = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable'
          detail =
            category === 'timeout'
              ? `连接超时（${Math.min(provider.timeoutMs, 5_000)}ms）`
              : `服务不可达：${error instanceof Error ? error.message : String(error)}`
        }
      }
    } else {
      detail = '未配置密钥，暂不可用'
    }
    const latencyMs = Date.now() - started
    const health: ProviderRecord['health'] =
      category === 'ok' ? 'ok' : category === 'no-key' ? 'unknown' : 'degraded'
    const updated = await this.store.mutate((state) => {
      const index = state.providers.findIndex((item) => item.id === providerId)
      const current = state.providers[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
      const next: ProviderRecord = {
        ...current,
        health,
        lastCheckedAt: nowIso(this.clock),
        lastError: category === 'ok' ? null : truncate(detail, 300),
        updatedAt: nowIso(this.clock),
      }
      state.providers[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'provider.check',
      targetType: 'provider',
      targetId: providerId,
      sessionId: null,
      result: category === 'ok' ? 'success' : 'failure',
      evidence: 'strong',
      summary: `Provider ${provider.name} 测试连接：${category}`,
      detail: { category, status, latencyMs, detail: truncate(detail, 300) },
    })
    return {
      provider: this.providerView(updated),
      result: { ok: category === 'ok', category, status, detail, latencyMs, supportedModels, invalidModels },
    }
  }

  // ── 模型目录 ──────────────────────────────────────────────────────────

  listModels(): ModelView[] {
    return this.store.state.models.map((model) => this.modelView(model))
  }

  async createModel(
    ctx: RequestContext,
    input: {
      id?: string
      modelId?: string
      providerId: string
      displayName: string
      contextWindow: number
      maxOutputTokens: number
      defaultMaxTokens?: number
      supportsTools?: boolean
      supportsReasoning?: boolean
      supportsVision?: boolean
    },
  ): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const rawId = (input.id ?? '').trim()
    const provider = this.requireProvider(input.providerId)
    if (provider.status !== 'enabled') {
      throw new PobuddyError('ADMIN_CONFLICT', `provider ${provider.name} is disabled`)
    }
    const modelId = normalizeUpstreamModelId(
      input.modelId === undefined ? (rawId.length > 0 ? rawId : '') : input.modelId,
    )
    // 目录 ID 由 <providerId>/<modelId> 自动拼接；显式传入时仍兼容旧调用。
    const id = rawId.length > 0 ? rawId : `${provider.id}/${modelId}`
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,190}$/.test(id)) {
      throw new PobuddyError('BAD_REQUEST', 'model id may only contain letters, digits and ._:@/+- (max 191)')
    }
    if (this.store.state.models.some((model) => model.id === id)) {
      throw new PobuddyError('ADMIN_CONFLICT', `model id ${id} already exists`)
    }
    const displayName = input.displayName.trim().length === 0 ? id : input.displayName.trim()
    const modelIdCheck = await this.assertUpstreamModelId(provider.id, modelId, displayName)
    const contextWindow = clampInteger(input.contextWindow, 1_024, 10_000_000, 'contextWindow')
    const maxOutputTokens = clampInteger(input.maxOutputTokens, 1, contextWindow, 'maxOutputTokens')
    const defaultMaxTokens =
      input.defaultMaxTokens === undefined
        ? Math.min(4_096, maxOutputTokens)
        : clampInteger(input.defaultMaxTokens, 1, maxOutputTokens, 'defaultMaxTokens')
    const now = nowIso(this.clock)
    const model: ModelEntry = {
      id,
      modelId,
      providerId: provider.id,
      displayName,
      contextWindow,
      maxOutputTokens,
      defaultMaxTokens,
      supportsTools: input.supportsTools ?? true,
      supportsReasoning: input.supportsReasoning ?? false,
      ...(input.supportsVision === undefined ? {} : { supportsVision: input.supportsVision }),
      visibility: { allMembers: false, memberIds: [], updatedAt: now },
      status: 'enabled',
      createdAt: now,
      updatedAt: now,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.models.push(model)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'model.create',
      targetType: 'model',
      targetId: model.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `新建模型 ${model.id}（provider=${provider.name}，model=${model.modelId}，context=${contextWindow}）`,
      detail: {
        modelId: model.modelId,
        providerId: provider.id,
        contextWindow,
        maxOutputTokens,
        defaultMaxTokens,
        supportsTools: model.supportsTools,
        supportsReasoning: model.supportsReasoning,
        modelIdVerified: modelIdCheck.verified,
        ...(modelIdCheck.hint === undefined ? {} : { modelIdHint: modelIdCheck.hint }),
      },
    })
    return this.modelView(model)
  }

  async updateModel(
    ctx: RequestContext,
    modelId: string,
    patch: Partial<
      Pick<
        ModelEntry,
        | 'displayName'
        | 'modelId'
        | 'providerId'
        | 'contextWindow'
        | 'maxOutputTokens'
        | 'defaultMaxTokens'
        | 'supportsTools'
        | 'supportsReasoning'
        | 'supportsVision'
      >
    >,
  ): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const current = this.store.state.models.find((item) => item.id === modelId)
    if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
    const targetModelId =
      patch.modelId === undefined ? current.modelId : normalizeUpstreamModelId(patch.modelId)
    const targetProviderId = patch.providerId ?? current.providerId
    const modelIdCheck = await this.assertUpstreamModelId(targetProviderId, targetModelId, patch.displayName)
    const changed: string[] = []
    const updated = await this.store.mutate((state) => {
      const index = state.models.findIndex((item) => item.id === modelId)
      const model = state.models[index]
      if (model === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
      const upstreamModelId = targetModelId
      if (upstreamModelId !== model.modelId) changed.push('modelId')
      const providerId = targetProviderId
      if (patch.providerId !== undefined && patch.providerId !== model.providerId) {
        const provider = state.providers.find((item) => item.id === patch.providerId)
        if (provider === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${patch.providerId} not found`)
        if (provider.status !== 'enabled') {
          throw new PobuddyError('ADMIN_CONFLICT', `provider ${provider.name} is disabled`)
        }
        changed.push('providerId')
      }
      const contextWindow =
        patch.contextWindow === undefined
          ? model.contextWindow
          : clampInteger(patch.contextWindow, 1_024, 10_000_000, 'contextWindow')
      const maxOutputTokens =
        patch.maxOutputTokens === undefined
          ? model.maxOutputTokens
          : clampInteger(patch.maxOutputTokens, 1, contextWindow, 'maxOutputTokens')
      if (maxOutputTokens > contextWindow) {
        throw new PobuddyError('BAD_REQUEST', 'maxOutputTokens cannot exceed contextWindow')
      }
      const defaultMaxTokens =
        patch.defaultMaxTokens === undefined
          ? Math.min(model.defaultMaxTokens, maxOutputTokens)
          : clampInteger(patch.defaultMaxTokens, 1, maxOutputTokens, 'defaultMaxTokens')
      if (patch.displayName !== undefined && patch.displayName !== model.displayName) changed.push('displayName')
      if (contextWindow !== model.contextWindow) changed.push('contextWindow')
      if (maxOutputTokens !== model.maxOutputTokens) changed.push('maxOutputTokens')
      if (defaultMaxTokens !== model.defaultMaxTokens) changed.push('defaultMaxTokens')
      if (patch.supportsTools !== undefined && patch.supportsTools !== model.supportsTools) changed.push('supportsTools')
      if (patch.supportsReasoning !== undefined && patch.supportsReasoning !== model.supportsReasoning) {
        changed.push('supportsReasoning')
      }
      if (patch.supportsVision !== undefined && patch.supportsVision !== (model.supportsVision === true)) {
        changed.push('supportsVision')
      }
      const next: ModelEntry = {
        ...model,
        ...(patch.displayName === undefined ? {} : { displayName: patch.displayName.trim() || model.id }),
        modelId: upstreamModelId,
        providerId,
        contextWindow,
        maxOutputTokens,
        defaultMaxTokens,
        ...(patch.supportsTools === undefined ? {} : { supportsTools: patch.supportsTools }),
        ...(patch.supportsReasoning === undefined ? {} : { supportsReasoning: patch.supportsReasoning }),
        ...(patch.supportsVision === undefined ? {} : { supportsVision: patch.supportsVision }),
        updatedAt: nowIso(this.clock),
      }
      state.models[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'model.update',
      targetType: 'model',
      targetId: modelId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新模型 ${modelId}（${changed.length === 0 ? '无字段变化' : changed.join(', ')}）`,
      detail: {
        fields: changed,
        modelId: updated.modelId,
        contextWindow: updated.contextWindow,
        maxOutputTokens: updated.maxOutputTokens,
        modelIdVerified: modelIdCheck.verified,
        ...(modelIdCheck.hint === undefined ? {} : { modelIdHint: modelIdCheck.hint }),
      },
    })
    return this.modelView(updated)
  }

  /** 可见性设置：`allMembers` 与 `memberIds` 互斥，成员必须存在。 */
  async setModelVisibility(
    ctx: RequestContext,
    modelId: string,
    input: { allMembers: boolean; memberIds?: readonly string[] },
  ): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const memberIds = [...new Set(input.memberIds ?? [])]
    if (!input.allMembers) {
      for (const memberId of memberIds) this.requireMember(memberId)
    }
    const before = this.store.state.models.find((item) => item.id === modelId)
    if (before === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
    const added = memberIds.filter((id) => !before.visibility.memberIds.includes(id))
    const removed = before.visibility.memberIds.filter((id) => !memberIds.includes(id))
    const updated = await this.store.mutate((state) => {
      const index = state.models.findIndex((item) => item.id === modelId)
      const model = state.models[index]
      if (model === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
      const next: ModelEntry = {
        ...model,
        visibility: {
          allMembers: input.allMembers,
          memberIds: input.allMembers ? [] : memberIds,
          updatedAt: nowIso(this.clock),
        },
        updatedAt: nowIso(this.clock),
      }
      state.models[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'model.visibility.update',
      targetType: 'model',
      targetId: modelId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: input.allMembers
        ? `模型 ${modelId} 改为全员可见（移除 ${removed.length} 个成员授权）`
        : `模型 ${modelId} 授权给 ${memberIds.length} 个成员（新增 ${added.length}、移除 ${removed.length}）`,
      detail: {
        allMembers: input.allMembers,
        before: { allMembers: before.visibility.allMembers, memberIds: toJson(before.visibility.memberIds) },
        after: { allMembers: input.allMembers, memberIds: toJson(input.allMembers ? [] : memberIds) },
      },
    })
    return this.modelView(updated)
  }

  async setModelStatus(ctx: RequestContext, modelId: string, status: ModelStatus): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    if (!['enabled', 'deprecated', 'disabled'].includes(status)) {
      throw new PobuddyError('BAD_REQUEST', 'invalid model status')
    }
    const updated = await this.store.mutate((state) => {
      const index = state.models.findIndex((item) => item.id === modelId)
      const model = state.models[index]
      if (model === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
      const next: ModelEntry = { ...model, status, updatedAt: nowIso(this.clock) }
      state.models[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'model.status.update',
      targetType: 'model',
      targetId: modelId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `模型 ${modelId} 状态改为 ${status}`,
      detail: { status },
    })
    return this.modelView(updated)
  }

  /** 按成员预览：只读核对“这个成员实际能看到哪些模型”。 */
  previewModels(ctx: RequestContext, memberId: string): {
    memberId: string
    memberName: string
    models: MemberModelView[]
    hidden: { id: string; reason: string }[]
  } {
    assertCan(ctx.principal.role, 'gateway:read')
    const member = this.requireMember(memberId)
    const state = this.store.state
    const models: MemberModelView[] = []
    const hidden: { id: string; reason: string }[] = []
    for (const model of state.models) {
      if (!isModelVisible(model, memberId)) {
        hidden.push({ id: model.id, reason: '未被授权' })
        continue
      }
      if (model.status !== 'enabled') {
        hidden.push({ id: model.id, reason: `模型${model.status === 'disabled' ? '已停用' : '已弃用'}` })
        continue
      }
      const readiness = this.providerReadiness(state, model.providerId)
      if (!readiness.ready) {
        hidden.push({ id: model.id, reason: readiness.reason })
        continue
      }
      models.push(this.memberModelView(model))
    }
    return { memberId, memberName: member.name, models, hidden }
  }

  /** 端侧按成员解析身份（M1 开发身份；不是鉴权边界）。 */
  lookupMember(memberId: string): { id: string; name: string; role: AdminRole; status: Member['status'] } | null {
    const member = this.store.state.members.find((item) => item.id === memberId)
    if (member === undefined) return null
    return { id: member.id, name: member.name, role: member.role, status: member.status }
  }

  /** 控制面是否处于全局只读降级。 */
  isReadOnly(): boolean {
    return this.store.state.system.degraded === 'read-only'
  }

  /** 工具执行开关：端侧自动声明工具前先看它，避免功能关闭时建会话失败。 */
  toolExecutionEnabled(): boolean {
    return this.store.state.system.featureFlags['tools.execute'] !== false
  }

  /** 技能加载开关：关闭后不再自动声明 `skill`，避免建会话被门禁拒绝。 */
  skillExecutionEnabled(): boolean {
    return this.store.state.system.featureFlags['skills.execute'] !== false
  }

  /**
   * 内置技能（design/管理端WEB功能详细设计.md §0.2）。
   *
   * 随代码包发布、不属任何成员：不看挂载、不看授权，已发布且有可用内容即对全体成员生效。
   */
  builtinSkills(): SharedResource[] {
    return this.store.state.resources.filter(
      (resource) =>
        resource.kind === 'skill' &&
        resourceScopeOf(resource) === 'builtin' &&
        resource.status === 'published' &&
        resource.invocation?.modelInvocable !== false &&
        this.currentVersionRecord(resource) !== undefined,
    )
  }

  /** WebUI 测试形态的测试账号；仅开发令牌开启时可用。 */
  clientAccounts(): { id: string; name: string; role: AdminRole }[] {
    if (!this.options.devTokens) return []
    return this.store.state.members
      .filter((member) => member.status === 'active')
      .map((member) => ({ id: member.id, name: member.name, role: member.role }))
  }

  /**
   * 端侧模型目录：只包含「启用 + Provider 就绪 + 已授权」的模型。
   * 不返回接入地址、密钥状态或其他成员的授权信息。
   */
  listMemberModels(memberId: string | null): { models: MemberModelView[]; default: string | null; note: string | null } {
    const state = this.store.state
    const models: MemberModelView[] = []
    const visible = state.models
      .filter((model) => model.status === 'enabled')
      .filter((model) => isModelVisible(model, memberId ?? undefined))
      .filter((model) => this.providerReadiness(state, model.providerId).ready)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    for (const model of visible) models.push(this.memberModelView(model))
    return {
      models,
      default: models[0]?.id ?? null,
      note: models.length === 0 ? '暂无可用模型，请联系管理员授权' : null,
    }
  }

  /** 网关配置快照：唯一带明文密钥的出口，供同机网关拉取。 */
  async gatewayConfig(): Promise<GatewayConfigSnapshot> {
    const state = this.store.state
    const models: GatewayConfigModel[] = []
    for (const model of state.models) {
      const provider = state.providers.find((item) => item.id === model.providerId)
      if (provider === undefined) continue
      const usable = model.status !== 'disabled' && provider.status === 'enabled'
      let apiKey: string | null = null
      if (usable && provider.hasApiKey) {
        try {
          apiKey = (await this.secrets.get(secretRef(provider.id))) ?? null
        } catch (error) {
          this.log(`gateway.config.secret_unavailable provider=${provider.id} ${(error as Error).message}`)
        }
      }
      models.push({
        modelId: model.id,
        upstreamModel: model.modelId ?? model.id,
        displayName: model.displayName,
        providerId: provider.id,
        providerName: provider.name,
        baseUrl: provider.baseUrl,
        apiKey,
        timeoutMs: provider.timeoutMs,
        maxRetries: provider.maxRetries,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        defaultMaxTokens: model.defaultMaxTokens,
        supportsTools: model.supportsTools,
        supportsVision: model.supportsVision === true,
        status: model.status,
        providerStatus: provider.status,
      })
    }
    return {
      // 配额也参与 etag：只改配额、不改模型时，网关同样会刷新快照。
      etag: `"${sha256(JSON.stringify({ models, quotas: state.quotas }))}"`,
      generatedAt: nowIso(this.clock),
      models,
      quotas: state.quotas,
    }
  }

  /** 内核启动会话时查询上下文窗口；未登记或已停用的模型返回 undefined（由适配器拒绝）。 */
  modelContext(modelId: string): { contextWindow: number; defaultMaxTokens: number } | undefined {
    const model = this.store.state.models.find((item) => item.id === modelId)
    if (model === undefined || model.status === 'disabled') return undefined
    return { contextWindow: model.contextWindow, defaultMaxTokens: model.defaultMaxTokens }
  }

  /**
   * 模型是否接受图片输入。
   *
   * 未登记、已停用或没有声明能力的模型一律返回 false：图片要么真正送进支持
   * 视觉的上游，要么在请求构建期投影成占位文本，不存在第三种结果。
   */
  modelSupportsVision(modelId: string): boolean {
    const model = this.store.state.models.find((item) => item.id === modelId)
    return model !== undefined && model.status !== 'disabled' && model.supportsVision === true
  }

  /** 部署里是否存在任何可用的视觉模型；端侧据此决定图片入口整体是否出现。 */
  anyModelSupportsVision(): boolean {
    return this.store.state.models.some((model) => model.status !== 'disabled' && model.supportsVision === true)
  }

  private memberModelView(model: ModelEntry): MemberModelView {
    const provider = this.store.state.providers.find((item) => item.id === model.providerId)
    return {
      id: model.id,
      displayName: model.displayName,
      providerId: model.providerId,
      providerName: provider?.name ?? '',
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      defaultMaxTokens: model.defaultMaxTokens,
      supportsTools: model.supportsTools,
      supportsReasoning: model.supportsReasoning,
      supportsVision: model.supportsVision === true,
    }
  }

  private requireProvider(providerId: string): ProviderRecord {
    const provider = this.store.state.providers.find((item) => item.id === providerId)
    if (provider === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
    return provider
  }

  private async writeProviderSecret(providerId: string, apiKey: string): Promise<ProviderRecord> {
    await this.secrets.put(secretRef(providerId), apiKey)
    return this.store.mutate((state) => {
      const index = state.providers.findIndex((item) => item.id === providerId)
      const provider = state.providers[index]
      if (provider === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `provider ${providerId} not found`)
      const now = nowIso(this.clock)
      const next: ProviderRecord = {
        ...provider,
        hasApiKey: true,
        apiKeyHint: maskSecret(apiKey),
        apiKeyUpdatedAt: now,
        updatedAt: now,
        lastError: null,
      }
      state.providers[index] = next
      return next
    })
  }

  private async activeSessionsForModels(modelIds: readonly string[]): Promise<string[]> {
    const sessions = await this.options.sessions.listSessions()
    const wanted = new Set(modelIds)
    return sessions
      .filter((summary) => wanted.has(summary.document.agent.model))
      .filter((summary) => summary.document.status === 'active' || summary.document.status === 'idle')
      .map((summary) => String(summary.sessionId))
  }

  private quotaOrphanNote(policy: QuotaPolicy): { orphan: boolean; orphanNote: string | null } {
    if (policy.scope !== 'model') return { orphan: false, orphanNote: null }
    const model = this.store.state.models.find((item) => item.id === policy.subject)
    if (model === undefined) return { orphan: true, orphanNote: '模型已删除' }
    if (model.status === 'disabled') return { orphan: true, orphanNote: '模型已停用' }
    return { orphan: false, orphanNote: null }
  }

  async upsertQuota(ctx: RequestContext, input: Partial<QuotaPolicy> & { scope: QuotaPolicy['scope']; subject: string }): Promise<QuotaPolicy> {
    assertCan(ctx.principal.role, 'quotas:write')
    if (!['org', 'member', 'session', 'model'].includes(input.scope)) throw new PobuddyError('BAD_REQUEST', 'invalid scope')
    if (input.scope === 'member') this.requireMember(input.subject)
    if (input.scope === 'model') {
      const model = this.store.state.models.find((item) => item.id === input.subject)
      if (model === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${input.subject} not found`)
    }
    const existing = this.store.state.quotas.find((item) => item.scope === input.scope && item.subject === input.subject)
    const policy: QuotaPolicy = {
      id: existing?.id ?? newId('q'),
      scope: input.scope,
      subject: input.subject,
      tokensPerMinute: positive(input.tokensPerMinute ?? existing?.tokensPerMinute ?? 60_000, 'tokensPerMinute'),
      tokensPerDay: positive(input.tokensPerDay ?? existing?.tokensPerDay ?? 1_000_000, 'tokensPerDay'),
      concurrency: positive(input.concurrency ?? existing?.concurrency ?? 8, 'concurrency'),
      requestsPerSecond: positive(input.requestsPerSecond ?? existing?.requestsPerSecond ?? 5, 'requestsPerSecond'),
      onExceed: input.onExceed ?? existing?.onExceed ?? 'reject-429',
      updatedAt: nowIso(this.clock),
    }
    await this.store.mutate((state) => {
      const index = state.quotas.findIndex((item) => item.id === policy.id)
      if (index === -1) state.quotas.push(policy)
      else state.quotas[index] = policy
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'quota.upsert',
      targetType: 'quota',
      targetId: policy.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `设置 ${policy.scope}:${policy.subject} 配额（${policy.tokensPerDay} tokens/日）`,
      detail: { onExceed: policy.onExceed, concurrency: policy.concurrency },
    })
    return policy
  }

  /** 删除配额策略：删除后该范围回落次优先策略或默认放行；审计保留。 */
  async deleteQuota(ctx: RequestContext, quotaId: string): Promise<{ deleted: boolean }> {
    assertCan(ctx.principal.role, 'quotas:write')
    const existing = this.store.state.quotas.find((item) => item.id === quotaId)
    if (existing === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `quota ${quotaId} not found`)
    await this.store.mutate((state) => {
      state.quotas = state.quotas.filter((item) => item.id !== quotaId)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'quota.delete',
      targetType: 'quota',
      targetId: quotaId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `删除 ${existing.scope}:${existing.subject} 配额`,
      detail: {
        tokensPerMinute: existing.tokensPerMinute,
        tokensPerDay: existing.tokensPerDay,
        concurrency: existing.concurrency,
        requestsPerSecond: existing.requestsPerSecond,
      },
    })
    return { deleted: true }
  }

  async checkQuota(
    ctx: RequestContext,
    input: { memberId: string; sessionId: string; model: string; tokens: number; concurrency?: number; commit?: boolean },
  ): Promise<{ decision: QuotaDecision; status: number; retryAfterSeconds: number }> {
    assertCan(ctx.principal.role, 'quota:check')
    const decision = this.quota.check(this.store.state.quotas, input, input.commit === true)
    if (!decision.allowed) {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'quota.check',
        targetType: 'quota',
        targetId: decision.policyId,
        sessionId: null,
        result: 'denied',
        evidence: 'strong',
        summary: `配额拒绝：${decision.reason}`,
        detail: { memberId: input.memberId, model: input.model, tokens: input.tokens, decision: decision.decision },
      })
      throw new PobuddyError('QUOTA_EXCEEDED', decision.reason, {
        detail: {
          decision,
          retryAfterSeconds: decision.retryAfterSeconds,
          note: '超限返回 429，不伪装上下文溢出',
        },
      })
    }
    return { decision, status: 200, retryAfterSeconds: 0 }
  }

  async reconciliation(): Promise<Record<string, unknown>> {
    const state = this.store.state
    const sessions = await this.options.sessions.listSessions()
    const runtime = new Map<string, number>()
    for (const summary of sessions) {
      const model = summary.document.agent.model
      runtime.set(model, (runtime.get(model) ?? 0) + summary.document.usage.inputTokens + summary.document.usage.outputTokens)
    }
    const models = new Set([...runtime.keys(), ...Object.keys(state.gatewayUsage)])
    const rows = [...models].map((model) => {
      const runtimeTokens = runtime.get(model) ?? 0
      const gateway = state.gatewayUsage[model]
      const gatewayTokens = gateway?.tokens ?? 0
      const diff = gatewayTokens - runtimeTokens
      const denominator = Math.max(gatewayTokens, runtimeTokens, 1)
      const diffPct = Math.round((Math.abs(diff) / denominator) * 1000) / 10
      return {
        model,
        runtimeTokens,
        gatewayTokens,
        diff,
        diffPct,
        thresholdPct: state.system.reconciliationThresholdPct,
        alert: diffPct > state.system.reconciliationThresholdPct,
        reportedAt: gateway?.reportedAt ?? null,
      }
    })
    return { rows, thresholdPct: state.system.reconciliationThresholdPct }
  }

  async reportGatewayUsage(
    ctx: RequestContext,
    input: { model: string; tokens: number; requests: number },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'gateway:write')
    if (!Number.isFinite(input.tokens) || input.tokens < 0) throw new PobuddyError('BAD_REQUEST', 'tokens must be >= 0')
    const record = {
      model: input.model,
      tokens: Math.floor(input.tokens),
      requests: Math.floor(input.requests),
      reportedAt: nowIso(this.clock),
    }
    await this.store.mutate((state) => {
      state.gatewayUsage[input.model] = record
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'gateway.usage.report',
      targetType: 'model',
      targetId: input.model,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `网关计数上报：${input.model} ${record.tokens} tokens`,
      detail: { requests: record.requests },
    })
    return record
  }

  async updateArchivePolicy(
    ctx: RequestContext,
    patch: Partial<{ mode: 'metadata' | 'content'; storage: 'vault-encrypted' | 'local-encrypted'; location: string }>,
  ): Promise<ArchivePolicy> {
    assertCan(ctx.principal.role, 'gateway:write')
    if (patch.mode !== undefined && patch.mode !== 'metadata' && patch.mode !== 'content') {
      throw new PobuddyError('BAD_REQUEST', 'invalid archive mode')
    }
    const updated = await this.store.mutate((state) => {
      state.archivePolicy = { ...state.archivePolicy, ...patch, updatedAt: nowIso(this.clock) }
      return state.archivePolicy
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'archive.policy.update',
      targetType: 'archive-policy',
      targetId: 'content',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新内容留档策略（${updated.mode}）`,
      detail: { storage: updated.storage },
    })
    return updated
  }

  // ── 会话监管 ──────────────────────────────────────────────────────────

  async listSessions(query: {
    mode?: string
    status?: string
    auditGrade?: string
    compliance?: string
    waiting?: string
    readonly?: string
    q?: string
  } = {}): Promise<Record<string, unknown>> {
    const views = await this.buildSessionViews()
    const sessions = views.filter((session) => {
      if (query.mode !== undefined && query.mode.length > 0 && session.mode !== query.mode) return false
      if (query.status !== undefined && query.status.length > 0 && session.status !== query.status) return false
      if (query.auditGrade !== undefined && query.auditGrade.length > 0 && session.auditGrade !== query.auditGrade) return false
      if (query.compliance !== undefined && query.compliance.length > 0 && session.complianceTier !== query.compliance) return false
      if (query.waiting === '1' && session.waiting === null) return false
      if (query.readonly === '1' && session.readonlyShares === 0) return false
      if (query.q !== undefined && query.q.length > 0) {
        const haystack = `${session.sessionId} ${session.owner} ${session.ownerName} ${session.model}`
        if (!haystack.toLowerCase().includes(query.q.toLowerCase())) return false
      }
      return true
    })
    return {
      sessions,
      counts: {
        total: views.length,
        managed: views.filter((session) => session.mode === 'managed').length,
        local: views.filter((session) => session.mode === 'local').length,
        highCompliance: views.filter((session) => session.complianceTier === 'high').length,
        waiting: views.filter((session) => session.waiting !== null).length,
        archived: views.filter((session) => session.status === 'archived').length,
      },
    }
  }

  async sessionDetail(sessionId: string): Promise<Record<string, unknown>> {
    const id = asSessionId(sessionId)
    const summary = await this.options.sessions.readSummary(id)
    const views = await this.buildSessionViews([summary])
    const view = views[0]
    if (view === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `session ${sessionId} not found`)
    const tasks = await this.options.sessions.scanPendingTasks(id)
    const annotation = this.annotation(id)
    return {
      session: view,
      document: {
        model: summary.document.agent.model,
        tools: summary.document.agent.tools,
        cwdMasked: maskLocalPaths(summary.document.agent.cwd),
        status: summary.document.status,
        executionMode: summary.document.executionMode,
        usage: summary.document.usage,
        createdAt: summary.document.createdAt,
        updatedAt: summary.document.updatedAt,
        placement: summary.document.placement ?? null,
        providerSessionTracked: summary.document.provider?.providerSessionId !== undefined,
      },
      annotation,
      shares: this.store.state.shares.filter((share) => share.sessionId === sessionId),
      mounts: this.store.state.mounts
        .filter((mount) => mount.sessionId === sessionId)
        .map((mount) => ({ ...mount, resourceName: this.resourceName(mount.resourceId) })),
      pendingTasks: tasks.map((task) => ({
        id: task.id,
        kind: task.kind,
        status: task.status,
        attempts: task.attempts,
        maxAttempts: task.maxAttempts,
        tool: task.tool ?? null,
        callId: task.callId ?? null,
        updatedAt: task.updatedAt,
      })),
      takeovers: this.store
        .allAudit()
        .filter((event) => event.sessionId === sessionId && event.action.includes('takeover'))
        .slice(-20),
      boundary: {
        readonly: true,
        note: '管理台对会话只读；不能提交输入、编辑 transcript 或绕过写租约。',
      },
    }
  }

  async sessionProjection(
    sessionId: string,
    limit: number,
  ): Promise<{ grade: Evidence; warning: string | null; entries: Record<string, unknown>[]; headSeq: number; truncated: boolean }> {
    const id = asSessionId(sessionId)
    const document = await this.options.sessions.readDocument(id)
    const boundedLimit = Math.min(Math.max(limit, 1), 500)
    if (document.executionMode === 'local') {
      const summary = await this.options.sessions.readSummary(id)
      return {
        grade: 'weak',
        warning: 'local 会话：控制面只有元数据与弱投影，内容不在控制面留档，不可作为强证据。',
        entries: [],
        headSeq: Number(summary.headSeq),
        truncated: false,
      }
    }
    const page = await this.options.sessions.readEntries(id, asSeq(0), boundedLimit)
    const entries = page.entries.map((entry) => projectEntry(entry))
    return {
      grade: 'strong',
      warning: null,
      entries,
      headSeq: Number(page.headSeq),
      truncated: page.truncated,
    }
  }

  async sessionLease(sessionId: string): Promise<Record<string, unknown>> {
    const id = asSessionId(sessionId)
    const summary = await this.options.sessions.readSummary(id)
    const lease = this.options.sessions.currentLease?.(id) ?? null
    const tasks = await this.options.sessions.scanPendingTasks(id)
    return {
      sessionId,
      headSeq: summary.headSeq,
      lease,
      leaseActive: lease !== null && lease.expiresAt > this.clock(),
      pendingTasks: tasks.map((task) => ({ id: task.id, kind: task.kind, status: task.status, updatedAt: task.updatedAt })),
      commitNote: '最后 commit_seq = headSeq；旧纪元提交被拒绝。',
    }
  }

  async stopSession(ctx: RequestContext, sessionId: string): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    const mode = await this.sessionMode(sessionId)
    await this.options.commands.cancel(asSessionId(sessionId))
    await this.auditSession(ctx, 'session.stop', sessionId, mode, '强制停止会话当前 turn', null)
    return { stopped: true, sessionId }
  }

  async archiveSession(ctx: RequestContext, sessionId: string): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    const mode = await this.sessionMode(sessionId)
    await this.options.commands.archive(asSessionId(sessionId))
    await this.auditSession(ctx, 'session.archive', sessionId, mode, '归档会话并释放运行时', null)
    return { archived: true, sessionId }
  }

  async annotateSession(
    ctx: RequestContext,
    sessionId: string,
    patch: { complianceTier?: 'standard' | 'high'; tags?: string[] },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    if (patch.complianceTier !== undefined && patch.complianceTier !== 'standard' && patch.complianceTier !== 'high') {
      throw new PobuddyError('BAD_REQUEST', 'invalid compliance tier')
    }
    await this.options.sessions.readDocument(asSessionId(sessionId))
    const mode = await this.sessionMode(sessionId)
    const current = this.annotation(sessionId)
    const next = {
      ...current,
      ...(patch.complianceTier === undefined ? {} : { complianceTier: patch.complianceTier }),
      ...(patch.tags === undefined ? {} : { tags: patch.tags }),
      updatedAt: nowIso(this.clock),
    }
    await this.store.mutate((state) => {
      state.annotations[sessionId] = next
    })
    await this.auditSession(
      ctx,
      'session.annotation.update',
      sessionId,
      mode,
      `更新会话标注（合规 ${next.complianceTier}，标签 ${next.tags.join(',')}）`,
      { complianceTier: next.complianceTier, tags: toJson(next.tags) },
    )
    return next
  }

  async revokeShares(ctx: RequestContext, sessionId: string, shareId?: string): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    const mode = await this.sessionMode(sessionId)
    const now = nowIso(this.clock)
    const revoked = await this.store.mutate((state) => {
      const ids: string[] = []
      state.shares = state.shares.map((share) => {
        if (share.sessionId !== sessionId) return share
        if (shareId !== undefined && share.id !== shareId) return share
        if (share.revokedAt !== null) return share
        ids.push(share.id)
        return { ...share, revokedAt: now }
      })
      return ids
    })
    await this.auditSession(ctx, 'session.share.revoke', sessionId, mode, `撤销分享 ${revoked.length} 个`, {
      shareIds: toJson(revoked),
    })
    return { revoked: revoked.length, shareIds: revoked }
  }

  async revokeSessionTokens(ctx: RequestContext, sessionId: string): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    const mode = await this.sessionMode(sessionId)
    const next = await this.store.mutate((state) => {
      const current = state.annotations[sessionId] ?? defaultAnnotation(sessionId, nowIso(this.clock))
      const updated = { ...current, shareTokenGeneration: current.shareTokenGeneration + 1, updatedAt: nowIso(this.clock) }
      state.annotations[sessionId] = updated
      return updated
    })
    await this.auditSession(
      ctx,
      'session.tokens.revoke',
      sessionId,
      mode,
      `吊销会话令牌（generation ${next.shareTokenGeneration}）`,
      { generation: next.shareTokenGeneration },
    )
    return { revoked: true, generation: next.shareTokenGeneration }
  }

  /** 分享登记（协作服务对账入口），管理台只做撤销与留痕。 */
  async reportShare(
    ctx: RequestContext,
    sessionId: string,
    input: { watermark: string; expiresInMinutes?: number },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    await this.options.sessions.readDocument(asSessionId(sessionId))
    const mode = await this.sessionMode(sessionId)
    const now = this.clock()
    const share = {
      id: newId('share'),
      sessionId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (input.expiresInMinutes ?? 60) * 60_000).toISOString(),
      revokedAt: null,
      watermark: input.watermark.trim().length === 0 ? `${ctx.principal.name}@pobuddy` : input.watermark.trim(),
      lastAccessedAt: null,
    }
    await this.store.mutate((state) => {
      state.shares.push(share)
    })
    await this.auditSession(ctx, 'session.share.report', sessionId, mode, '登记只读分享记录', {
      shareId: share.id,
      watermark: share.watermark,
    })
    return share
  }

  async reportTakeover(
    ctx: RequestContext,
    sessionId: string,
    input: { reason: string; direction: 'inbound' | 'outbound'; workspaceCommit?: string },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'sessions:operate')
    await this.options.sessions.readDocument(asSessionId(sessionId))
    const mode = await this.sessionMode(sessionId)
    await this.auditSession(ctx, 'session.takeover', sessionId, mode, `接管上报：${input.reason}`, {
      direction: input.direction,
      workspaceCommit: input.workspaceCommit ?? null,
    })
    return { recorded: true }
  }

  /** 功能清单 §12：不存在的能力/操作必须显式拒绝并留痕。 */
  async denyBoundary(ctx: RequestContext, attempted: string, targetId: string | null): Promise<never> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'boundary.denied',
      targetType: 'boundary',
      targetId,
      sessionId: targetId !== null && attempted.startsWith('sessions.') ? targetId : null,
      result: 'denied',
      evidence: 'strong',
      summary: `管理台拒绝越权操作：${attempted}`,
      detail: { attempted },
    })
    throw new PobuddyError('ADMIN_FORBIDDEN', `operation ${attempted} is not available in the admin console`)
  }

  // ── 审计与合规 ────────────────────────────────────────────────────────

  async audit(query: Record<string, string | undefined>, limit: number, cursor: number): Promise<Record<string, unknown>> {
    const page = await this.store.queryAudit({
      ...(query['source'] === undefined ? {} : { source: query['source'] }),
      ...(query['actor'] === undefined ? {} : { actor: query['actor'] }),
      ...(query['action'] === undefined ? {} : { action: query['action'] }),
      ...(query['target'] === undefined ? {} : { target: query['target'] }),
      ...(query['sessionId'] === undefined ? {} : { sessionId: query['sessionId'] }),
      ...(query['result'] === undefined ? {} : { result: query['result'] }),
      ...(query['evidence'] === undefined ? {} : { evidence: query['evidence'] }),
      ...(query['from'] === undefined ? {} : { from: query['from'] }),
      ...(query['to'] === undefined ? {} : { to: query['to'] }),
      limit,
      cursor,
    })
    return {
      events: page.events,
      total: page.total,
      nextCursor: page.nextCursor,
      note: '审计流 append-only；强/弱证据已逐条标注。',
    }
  }

  approvalChain(callId: string): ApprovalChainResult {
    const approvals = this.store.state.approvals.filter((approval) => approval.callId === callId)
    const events = this.store
      .allAudit()
      .filter((event) => event.detail !== null && JSON.stringify(event.detail).includes(callId))
    if (approvals.length === 0 && events.length === 0) {
      throw new PobuddyError('ADMIN_NOT_FOUND', `no approval chain for callId ${callId}`)
    }
    const steps = [
      ...approvals.map((approval) => ({
        at: approval.createdAt,
        kind: 'approval-request',
        actor: approval.requesterId,
        summary: `${approval.tool} 参数摘要 ${approval.paramsDigest}`,
        status: approval.status,
      })),
      ...approvals
        .filter((approval) => approval.decidedAt !== null)
        .map((approval) => ({
          at: approval.decidedAt ?? '',
          kind: 'approval-decision',
          actor: approval.decidedBy ?? 'system',
          summary: approval.decisionReason ?? approval.status,
          status: approval.status,
        })),
      ...events.map((event) => ({
        at: event.at,
        kind: event.action,
        actor: event.actor.id,
        summary: event.summary,
        status: event.result,
      })),
    ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    const primary = approvals[0]
    return {
      callId,
      chain: steps,
      approval: primary ?? null,
      resultSummary: primary?.resultSummary ?? null,
      complete:
        primary !== undefined &&
        primary.status !== 'pending' &&
        primary.paramsDigest.length > 0 &&
        (primary.status === 'denied' || primary.resultSummary !== null),
      note: primary === undefined ? '仅有审计事件，无审批记录' : '审批链来自审批台账与审计流',
    }
  }

  async createExport(
    ctx: RequestContext,
    filters: Record<string, string | undefined>,
  ): Promise<AuditExport> {
    assertCan(ctx.principal.role, 'audit:export')
    const normalized: Record<string, string> = {}
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value.length > 0) normalized[key] = value
    }
    const query = auditQueryFromFilters(normalized)
    const chunks: string[] = []
    for await (const event of this.store.streamAudit(query)) chunks.push(JSON.stringify(event))
    const count = chunks.length
    const content = count === 0 ? '' : `${chunks.join('\n')}\n`
    const exportRecord = {
      id: newId('export'),
      createdAt: nowIso(this.clock),
      createdBy: ctx.principal.id,
      format: 'ndjson' as const,
      count,
      filters: normalized,
      status: 'ready' as const,
      fileName: `audit-${Date.now()}.ndjson`,
    }
    await this.store.writeExport(exportRecord.id, content)
    await this.store.mutate((state) => {
      state.exports.push(exportRecord)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'audit.export',
      targetType: 'audit-export',
      targetId: exportRecord.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `导出审计 ${count} 条（SIEM NDJSON）`,
      detail: { filters: normalized, pageTotal: count },
    })
    return exportRecord
  }

  listExports(): Record<string, unknown> {
    return { exports: this.store.state.exports }
  }

  async downloadExport(ctx: RequestContext, exportId: string): Promise<{ fileName: string; content: string }> {
    assertCan(ctx.principal.role, 'audit:export')
    const record = this.store.state.exports.find((item) => item.id === exportId)
    if (record === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `export ${exportId} not found`)
    const content = await this.store.readExport(exportId)
    if (content === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', 'export content is no longer available')
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'audit.export.download',
      targetType: 'audit-export',
      targetId: exportId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `下载审计导出 ${exportId}`,
      detail: { count: record.count },
    })
    return { fileName: record.fileName, content }
  }

  async complianceReport(): Promise<Record<string, unknown>> {
    const views = await this.buildSessionViews()
    const high = this.store.state.annotations
    const highSessions = views.filter((session) => session.complianceTier === 'high')
    const highApprovals = this.store.state.approvals.filter((approval) => approval.highCompliance)
    const containerExecutions = highApprovals.filter((approval) => approval.executionTarget?.startsWith('container:') === true)
    const egressEvents = this.store.allAudit().filter((event) => event.source === 'egress')
    const denials = egressEvents.filter((event) => event.result === 'denied')
    return {
      generatedAt: nowIso(this.clock),
      sessions: {
        managed: views.filter((session) => session.mode === 'managed').length,
        highCompliance: highSessions.length,
        annotated: Object.keys(high).length,
      },
      execution: {
        highApprovals: highApprovals.length,
        containerExecutions: containerExecutions.length,
        containerRatio:
          highApprovals.length === 0 ? null : Math.round((containerExecutions.length / highApprovals.length) * 1000) / 10,
        deviceExecutions: highApprovals.filter((approval) => approval.executionTarget?.startsWith('worker:') === true).length,
      },
      egress: {
        probes: egressEvents.length,
        denials: denials.length,
        targets: denials.slice(0, 20).map((event) => ({ at: event.at, host: event.targetId, summary: event.summary })),
      },
      shares: {
        total: this.store.state.shares.length,
        active: this.store.state.shares.filter((share) => share.revokedAt === null).length,
      },
      note: '高合规占比只统计已标注会话；没有容器执行记录时占比显示 null，不以弱证据推算。',
    }
  }

  shareReport(): Record<string, unknown> {
    const shares = this.store.state.shares.map((share) => ({
      ...share,
      sessionKnown: this.store.state.annotations[share.sessionId] !== undefined,
      audit: this.store.allAudit().filter((event) => event.targetId === share.id || event.targetId === share.sessionId).length,
    }))
    return { shares, note: '分享访问与撤销均由审计流留痕；撤权即时生效。' }
  }

  // ── 共享资源 ──────────────────────────────────────────────────────────

  listResources(): Record<string, unknown> {
    const state = this.store.state
    return {
      resources: state.resources.map((resource) => ({
        ...resource,
        mountCount: state.mounts.filter((mount) => mount.resourceId === resource.id).length,
      })),
      mountPolicy: state.mountPolicy,
      mounts: state.mounts.map((mount) => ({
        ...mount,
        resourceName: this.resourceName(mount.resourceId),
      })),
    }
  }

  async upsertResource(
    ctx: RequestContext,
    input: { id?: string; name: string; kind: SharedResource['kind']; version: string; status?: SharedResource['status'] },
  ): Promise<SharedResource> {
    assertCan(ctx.principal.role, 'resources:write')
    if (input.name.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'resource name is required')
    if (!['skill', 'knowledge', 'prompt'].includes(input.kind)) throw new PobuddyError('BAD_REQUEST', 'invalid resource kind')
    // 技能包必须带正文与版本记录；通用登记会覆盖 contentRef/versions，造成内容丢失。
    if (input.kind === 'skill') {
      throw new PobuddyError('BAD_REQUEST', '技能包请通过 /admin/api/skills 登记并附带 SKILL.md 内容')
    }
    const existing = input.id === undefined ? undefined : this.store.state.resources.find((item) => item.id === input.id)
    const resource: SharedResource = {
      id: existing?.id ?? newId('res'),
      name: input.name.trim(),
      kind: input.kind,
      version: input.version,
      status: input.status ?? existing?.status ?? 'published',
      checksum: checksum({ name: input.name, kind: input.kind, version: input.version }).slice(0, 16),
      updatedAt: nowIso(this.clock),
      origin: existing?.origin ?? 'api',
    }
    await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resource.id)
      if (index === -1) state.resources.push(resource)
      else state.resources[index] = resource
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.upsert',
      targetType: 'resource',
      targetId: resource.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `登记共享资源 ${resource.name}@${resource.version}`,
      detail: { kind: resource.kind, status: resource.status },
    })
    return resource
  }

  async updateMountPolicy(
    ctx: RequestContext,
    patch: Partial<{ lockVersionByDefault: boolean; allowFollowLatest: boolean; allowedScopes: 'org' | 'team' }>,
  ): Promise<MountPolicy> {
    assertCan(ctx.principal.role, 'resources:write')
    const updated = await this.store.mutate((state) => {
      state.mountPolicy = { ...state.mountPolicy, ...patch, updatedAt: nowIso(this.clock) }
      return state.mountPolicy
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.mount-policy.update',
      targetType: 'mount-policy',
      targetId: 'org',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '更新资源挂载策略',
      detail: { patch: toJson(patch) },
    })
    return updated
  }

  resourceImpact(resourceId: string): Record<string, unknown> {
    const resource = this.store.state.resources.find((item) => item.id === resourceId)
    if (resource === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `resource ${resourceId} not found`)
    const mounts = this.store.state.mounts.filter((mount) => mount.resourceId === resourceId)
    const sessions = new Set(mounts.map((mount) => mount.sessionId))
    return {
      resource,
      affectedSessions: [...sessions],
      mounts,
      locked: mounts.filter((mount) => mount.mode === 'locked').length,
      followLatest: mounts.filter((mount) => mount.mode === 'follow-latest').length,
      note: '升级会生成审计 entry；锁定版本的会话不随升级变化。',
    }
  }

  async upgradeResource(
    ctx: RequestContext,
    resourceId: string,
    input: { version: string; acknowledge: boolean },
  ): Promise<ResourceUpgradeResult> {
    assertCan(ctx.principal.role, 'resources:write')
    const impact = this.resourceImpact(resourceId) as { affectedSessions: string[]; mounts: ResourceMount[]; resource: SharedResource }
    if (impact.affectedSessions.length > 0 && !input.acknowledge) {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'resource.upgrade',
        targetType: 'resource',
        targetId: resourceId,
        sessionId: null,
        result: 'denied',
        evidence: 'strong',
        summary: `拒绝静默升级：${impact.affectedSessions.length} 个会话受影响`,
        detail: { version: input.version, affectedSessions: toJson(impact.affectedSessions) },
      })
      throw new PobuddyError('ADMIN_CONFLICT', 'upgrade affects active sessions; acknowledge is required', {
        detail: { affectedSessions: impact.affectedSessions },
      })
    }
    const updated = await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resourceId)
      const current = state.resources[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `resource ${resourceId} not found`)
      const next: SharedResource = {
        ...current,
        version: input.version,
        checksum: checksum({ name: current.name, kind: current.kind, version: input.version }).slice(0, 16),
        status: 'published',
        updatedAt: nowIso(this.clock),
      }
      state.resources[index] = next
      state.mounts = state.mounts.map((mount) =>
        mount.resourceId === resourceId && mount.mode === 'locked' ? mount : { ...mount, version: input.version },
      )
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.upgrade',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `资源升级 ${updated.name} → ${input.version}`,
      detail: { affectedSessions: toJson(impact.affectedSessions), acknowledged: input.acknowledge },
    })
    return { resource: updated, affectedSessions: impact.affectedSessions }
  }

  async reportMount(
    ctx: RequestContext,
    resourceId: string,
    input: { sessionId: string; mode?: 'locked' | 'follow-latest' },
  ): Promise<ResourceMount> {
    assertCan(ctx.principal.role, 'resources:write')
    const resource = this.store.state.resources.find((item) => item.id === resourceId)
    if (resource === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `resource ${resourceId} not found`)
    await this.options.sessions.readDocument(asSessionId(input.sessionId))
    const mode = input.mode ?? (this.store.state.mountPolicy.lockVersionByDefault ? 'locked' : 'follow-latest')
    if (mode === 'follow-latest' && !this.store.state.mountPolicy.allowFollowLatest) {
      throw new PobuddyError('ADMIN_POLICY_DENIED', 'follow-latest is disabled by mount policy')
    }
    const mount: ResourceMount = {
      id: newId('mount'),
      resourceId,
      sessionId: input.sessionId,
      version: resource.version,
      mode,
      mountedAt: nowIso(this.clock),
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.mounts.push(mount)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.mount.report',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `登记会话挂载 ${resource.name}@${resource.version}（${mode}）`,
      detail: { sessionId: input.sessionId, mode },
    })
    return mount
  }

  // ── 技能包（S1–S7，契约见 design/TODO-agent-capabilities.md §6）─────────

  /**
   * 首次启动把内置演示技能写入内容存储并登记版本（幂等）。
   * 失败只记录日志：种子技能不可用不应阻塞平台启动。
   */
  async bootstrapSkills(): Promise<void> {
    for (const [name, markdown] of Object.entries(SEED_SKILL_BUNDLES)) {
      const resource = this.store.state.resources.find((item) => item.kind === 'skill' && item.name === name)
      if (resource === undefined) continue
      if ((resource.versions ?? []).length > 0) continue
      try {
        const parsed = parseSkillPackage(
          { markdown },
          resource.displayName === undefined ? {} : { displayName: resource.displayName },
        )
        const stored = await this.skillContent.put(parsed.bundle)
        const version: SkillVersion = {
          version: resource.version,
          checksum: stored.ref,
          signature: signSkillChecksum(stored.ref, await this.signingKeyValue()),
          size: bundleSize(parsed.bundle),
          entry: parsed.bundle.entry,
          files: parsed.files,
          message: '内置演示技能',
          createdAt: nowIso(this.clock),
          createdBy: 'system',
        }
        await this.store.mutate((state) => {
          const index = state.resources.findIndex((item) => item.id === resource.id)
          const current = state.resources[index]
          if (current === undefined) return
          state.resources[index] = {
            ...current,
            checksum: stored.ref,
            contentRef: stored.ref,
            entry: parsed.bundle.entry,
            scripts: parsed.scripts,
            versions: [version],
            stats: current.stats ?? { loads: 0, lastLoadedAt: null },
          }
        })
      } catch (error) {
        this.log(`skill.bootstrap_failed name=${name} ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** 管理端技能列表（S1/S6）：版本、校验和、授权计数与调用统计。 */
  listSkills(): Record<string, unknown> {
    const skills = this.skillResources().map((resource) => this.skillView(resource))
    return {
      skills,
      mountPolicy: this.store.state.mountPolicy,
      stats: {
        total: skills.length,
        published: skills.filter((skill) => skill.status === 'published').length,
        verified: skills.filter((skill) => skill.verified).length,
        loads: skills.reduce((sum, skill) => sum + (skill.stats?.loads ?? 0), 0),
      },
      contentStoreKind: this.skillContent.kind,
      note: '技能正文按内容寻址存储；校验和来自内容本身，加载时重算并验签，篡改不会静默通过。',
    }
  }

  /** 登记技能包：解析 frontmatter、写入内容存储、签名并登记首个版本。 */
  async createSkill(
    ctx: RequestContext,
    input: {
      readonly version: string
      readonly markdown?: string
      readonly files?: Readonly<Record<string, string>>
      readonly displayName?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly status?: 'draft' | 'published'
      readonly visibility?: Partial<ResourceVisibility>
      readonly invocation?: Partial<SkillInvocation>
      readonly message?: string
    },
  ): Promise<SkillView> {
    assertCan(ctx.principal.role, 'resources:write')
    const version = normalizeSkillVersion(input.version)
    const parsed = parseSkillInput(input, this.allowScripts())
    if (this.skillResources().some((item) => item.name === parsed.name)) {
      throw new PobuddyError('ADMIN_CONFLICT', `技能 ${parsed.name} 已存在；新内容请发布新版本`)
    }
    const stored = await this.skillContent.put(parsed.bundle)
    const now = nowIso(this.clock)
    const versionRecord: SkillVersion = {
      version,
      checksum: stored.ref,
      signature: signSkillChecksum(stored.ref, await this.signingKeyValue()),
      size: parsed.size,
      entry: parsed.bundle.entry,
      files: parsed.files,
      message: (input.message ?? '初始版本').trim(),
      createdAt: now,
      createdBy: ctx.principal.id,
    }
    const resource: SharedResource = {
      id: newId('res-skill'),
      name: parsed.name,
      kind: 'skill',
      version,
      status: input.status ?? 'draft',
      checksum: stored.ref,
      updatedAt: now,
      origin: 'api',
      displayName: parsed.displayName,
      description: parsed.description,
      whenToUse: parsed.whenToUse,
      category: parsed.category,
      tags: parsed.tags,
      visibility: normalizeResourceVisibility(input.visibility),
      contentRef: stored.ref,
      entry: parsed.bundle.entry,
      scripts: parsed.scripts,
      invocation: {
        modelInvocable: input.invocation?.modelInvocable !== false,
        userInvocable: input.invocation?.userInvocable !== false,
      },
      versions: [versionRecord],
      stats: { loads: 0, lastLoadedAt: null },
    }
    await this.store.mutate((state) => {
      state.resources.push(resource)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'skill.create',
      targetType: 'resource',
      targetId: resource.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `登记技能 ${resource.name}@${version}（${resource.status}）`,
      detail: { checksum: stored.ref, size: parsed.size, files: parsed.files.length, scripts: parsed.scripts },
    })
    return this.skillView(resource)
  }

  /** 更新技能元数据、状态、授权范围与调用面；发布要求内容已就绪。 */
  async updateSkill(
    ctx: RequestContext,
    resourceId: string,
    patch: {
      readonly displayName?: string
      readonly description?: string
      readonly whenToUse?: string | null
      readonly category?: string | null
      readonly tags?: readonly string[]
      readonly status?: 'draft' | 'published' | 'offline'
      readonly visibility?: Partial<ResourceVisibility>
      readonly invocation?: Partial<SkillInvocation>
    },
  ): Promise<SkillView> {
    assertCan(ctx.principal.role, 'resources:write')
    const resource = this.requireSkill(resourceId)
    const nextStatus = patch.status ?? resource.status
    if (nextStatus === 'published' && (resource.versions ?? []).length === 0) {
      throw new PobuddyError('ADMIN_CONFLICT', '技能还没有可用版本，先发布内容再上线')
    }
    const updated = await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resourceId)
      const current = state.resources[index]
      if (current === undefined) throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
      const next: SharedResource = {
        ...current,
        ...(patch.displayName === undefined ? {} : { displayName: patch.displayName.trim() }),
        ...(patch.description === undefined ? {} : { description: patch.description.trim() }),
        ...(patch.whenToUse === undefined ? {} : { whenToUse: patch.whenToUse === null ? null : patch.whenToUse.trim() }),
        ...(patch.category === undefined ? {} : { category: patch.category === null ? null : patch.category.trim() }),
        ...(patch.tags === undefined ? {} : { tags: patch.tags }),
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.visibility === undefined ? {} : { visibility: normalizeResourceVisibility(patch.visibility) }),
        ...(patch.invocation === undefined
          ? {}
          : {
              invocation: {
                modelInvocable: patch.invocation.modelInvocable ?? current.invocation?.modelInvocable ?? true,
                userInvocable: patch.invocation.userInvocable ?? current.invocation?.userInvocable ?? true,
              },
            }),
        updatedAt: nowIso(this.clock),
      }
      state.resources[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'skill.update',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新技能 ${updated.name}（${updated.status}）`,
      detail: {
        status: updated.status,
        visibility: toJson(updated.visibility ?? { allMembers: false, memberIds: [], teamIds: [] }),
        modelInvocable: updated.invocation?.modelInvocable ?? true,
      },
    })
    return this.skillView(updated)
  }

  /**
   * 发布新版本（S3/S6）：内容寻址 + 验签，锁定版本的挂载不随升级变化；
   * 有受影响会话时必须显式确认，确认后只影响新请求（控制面逐出内核重新激活）。
   */
  async publishSkillVersion(
    ctx: RequestContext,
    resourceId: string,
    input: {
      readonly version: string
      readonly markdown?: string
      readonly files?: Readonly<Record<string, string>>
      readonly message?: string
      readonly acknowledge?: boolean
    },
  ): Promise<SkillUpgradeResult> {
    assertCan(ctx.principal.role, 'resources:write')
    const version = normalizeSkillVersion(input.version)
    const resource = this.requireSkill(resourceId)
    if ((resource.versions ?? []).some((item) => item.version === version)) {
      throw new PobuddyError('ADMIN_CONFLICT', `技能 ${resource.name} 已存在版本 ${version}`)
    }
    const parsed = parseSkillInput(input, this.allowScripts())
    if (parsed.name !== resource.name) {
      throw new PobuddyError('BAD_REQUEST', `技能包名 ${parsed.name} 与已登记技能 ${resource.name} 不一致`)
    }
    const affectedSessions = this.affectedSessions(resourceId)
    if (affectedSessions.length > 0 && input.acknowledge !== true) {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'skill.upgrade',
        targetType: 'resource',
        targetId: resourceId,
        sessionId: null,
        result: 'denied',
        evidence: 'strong',
        summary: `拒绝静默升级技能：${affectedSessions.length} 个会话受影响`,
        detail: { version, affectedSessions: toJson(affectedSessions) },
      })
      throw new PobuddyError('ADMIN_CONFLICT', '技能升级会影响已有会话，需要显式确认', {
        detail: { affectedSessions },
      })
    }
    const stored = await this.skillContent.put(parsed.bundle)
    const record: SkillVersion = {
      version,
      checksum: stored.ref,
      signature: signSkillChecksum(stored.ref, await this.signingKeyValue()),
      size: parsed.size,
      entry: parsed.bundle.entry,
      files: parsed.files,
      message: (input.message ?? `升级到 ${version}`).trim(),
      createdAt: nowIso(this.clock),
      createdBy: ctx.principal.id,
    }
    const updated = await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resourceId)
      const current = state.resources[index]
      if (current === undefined) throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
      const next: SharedResource = {
        ...current,
        version,
        checksum: stored.ref,
        contentRef: stored.ref,
        entry: parsed.bundle.entry,
        scripts: parsed.scripts,
        ...(parsed.tags.length > 0 ? { tags: parsed.tags } : {}),
        versions: [...(current.versions ?? []), record],
        updatedAt: nowIso(this.clock),
      }
      state.resources[index] = next
      state.mounts = state.mounts.map((mount) =>
        mount.resourceId === resourceId && mount.mode === 'follow-latest' ? { ...mount, version } : mount,
      )
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'skill.upgrade',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `技能升级 ${updated.name} → ${version}`,
      detail: {
        checksum: stored.ref,
        size: parsed.size,
        affectedSessions: toJson(affectedSessions),
        acknowledged: input.acknowledge === true,
      },
    })
    this.invalidateSessions(affectedSessions)
    return { skill: this.skillView(updated), affectedSessions }
  }

  /** 回滚到历史版本（S6）：内容不重写，只切换当前版本与 follow-latest 挂载。 */
  async rollbackSkill(
    ctx: RequestContext,
    resourceId: string,
    input: { readonly version: string; readonly acknowledge?: boolean },
  ): Promise<SkillUpgradeResult> {
    assertCan(ctx.principal.role, 'resources:write')
    const resource = this.requireSkill(resourceId)
    const target = this.versionRecord(resource, input.version)
    if (target === undefined) {
      throw new PobuddyError('ADMIN_NOT_FOUND', `技能 ${resource.name} 没有版本 ${input.version}`)
    }
    const affectedSessions = this.affectedSessions(resourceId)
    if (affectedSessions.length > 0 && input.acknowledge !== true) {
      throw new PobuddyError('ADMIN_CONFLICT', '技能回滚会影响已有会话，需要显式确认', {
        detail: { affectedSessions },
      })
    }
    const updated = await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resourceId)
      const current = state.resources[index]
      if (current === undefined) throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
      const next: SharedResource = {
        ...current,
        version: target.version,
        checksum: target.checksum,
        contentRef: target.checksum,
        entry: target.entry,
        updatedAt: nowIso(this.clock),
      }
      state.resources[index] = next
      state.mounts = state.mounts.map((mount) =>
        mount.resourceId === resourceId && mount.mode === 'follow-latest' ? { ...mount, version: target.version } : mount,
      )
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'skill.rollback',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `技能回滚 ${updated.name} → ${target.version}`,
      detail: { affectedSessions: toJson(affectedSessions), checksum: target.checksum },
    })
    this.invalidateSessions(affectedSessions)
    return { skill: this.skillView(updated), affectedSessions }
  }

  /** 校验技能内容与签名（S1）：加载路径复用同一套判定。 */
  async verifySkill(ctx: RequestContext, resourceId: string, version?: string): Promise<SkillVerification> {
    const resource = this.requireSkill(resourceId)
    const record = version === undefined ? this.currentVersionRecord(resource) : this.versionRecord(resource, version)
    if (record === undefined) {
      throw new PobuddyError('ADMIN_NOT_FOUND', `技能 ${resource.name} 没有可校验的版本`)
    }
    const result = await this.inspectSkill(resource, record)
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'skill.verify',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: null,
      result: result.ok ? 'success' : 'failure',
      evidence: 'strong',
      summary: result.ok ? `技能校验通过 ${resource.name}@${record.version}` : `技能校验失败 ${resource.name}@${record.version}`,
      detail: { issues: toJson(result.issues), recomputed: result.recomputed },
    })
    return result
  }

  /**
   * 端侧资源目录（S4/S5）：只返回已发布且被授权的资源；未授权不返回、不占位。
   * 内置技能不看授权（design §0.2），其余资源仍按可见性过滤。
   */
  async listMemberResources(
    memberId: string,
    options: { readonly filter?: 'all' | 'mounted'; readonly sessionId?: string } = {},
  ): Promise<{ resources: MemberResourceView[]; note: string }> {
    const state = this.store.state
    const member = state.members.find((item) => item.id === memberId)
    const sessionIds = new Set<string>()
    if (options.sessionId !== undefined) {
      sessionIds.add(options.sessionId)
    } else {
      for (const summary of await this.options.sessions.listSessions()) {
        if (summary.document.owner === memberId) sessionIds.add(summary.document.sessionId)
      }
    }
    const mounts = state.mounts.filter((mount) => sessionIds.has(mount.sessionId))
    const rows: MemberResourceView[] = []
    for (const resource of state.resources) {
      if (resource.status !== 'published') continue
      if (resource.kind === 'skill' && this.currentVersionRecord(resource) === undefined) continue
      const builtin = resource.kind === 'skill' && resourceScopeOf(resource) === 'builtin'
      if (!builtin && !this.isResourceVisible(resource, member)) continue
      const mount = mounts.find((item) => item.resourceId === resource.id)
      if (options.filter === 'mounted' && mount === undefined) continue
      const effectiveVersion = mount === undefined ? resource.version : mount.mode === 'follow-latest' ? resource.version : mount.version
      rows.push({
        id: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        kind: resource.kind,
        description: resource.description ?? '',
        category: resource.category ?? null,
        tags: resource.tags ?? [],
        version: resource.version,
        status: resource.status,
        source: resourceScopeOf(resource),
        mounted: mount !== undefined,
        mountId: mount?.id ?? null,
        mountMode: mount?.mode ?? null,
        mountedVersion: mount === undefined ? null : effectiveVersion,
        upgradeAvailable: mount !== undefined && mount.mode === 'locked' && mount.version !== resource.version,
        loadCount: resource.stats?.loads ?? 0,
        updatedAt: resource.updatedAt,
      })
    }
    rows.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    return {
      resources: rows,
      note: '内置技能无需挂载即对所有成员可用；其余资源只展示已发布且授权给当前成员的项，锁定版本的挂载不会随升级变化。',
    }
  }

  /** 端侧资源详情：版本历史只读，未授权按“不存在”处理。 */
  memberResourceDetail(
    memberId: string,
    resourceId: string,
    sessionId?: string,
  ): { resource: SharedResource; visibilityNote: string; mounted: boolean } {
    const member = this.store.state.members.find((item) => item.id === memberId)
    const resource = this.store.state.resources.find((item) => item.id === resourceId)
    const builtin = resource !== undefined && resource.kind === 'skill' && resourceScopeOf(resource) === 'builtin'
    if (resource === undefined || resource.status !== 'published' || (!builtin && !this.isResourceVisible(resource, member))) {
      throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
    }
    const mounted = this.store.state.mounts.some(
      (mount) => mount.resourceId === resourceId && (sessionId === undefined || mount.sessionId === sessionId),
    )
    return {
      resource,
      visibilityNote: builtin
        ? '内置技能随包发布，无需挂载与授权即对所有成员可用。'
        : '授权范围：组织 / 团队 / 成员三级，未授权资源不返回。',
      mounted,
    }
  }

  /** 创建会话前解析技能选择：拒绝未授权、未发布或没有内容的技能，并留痕。 */
  async resolveSkillSelection(
    ctx: RequestContext,
    memberId: string,
    selection: readonly string[],
  ): Promise<readonly SharedResource[]> {
    const member = this.store.state.members.find((item) => item.id === memberId)
    const resolved: SharedResource[] = []
    const seen = new Set<string>()
    for (const raw of selection) {
      const key = raw.trim()
      if (key.length === 0) continue
      const resource = this.store.state.resources.find(
        (item) => item.kind === 'skill' && (item.id === key || item.name === key),
      )
      const builtin = resource !== undefined && resourceScopeOf(resource) === 'builtin'
      if (resource === undefined || (!builtin && !this.isResourceVisible(resource, member))) {
        await this.denyResource(ctx, 'resource.mount', key, null, '未授权或不存在')
        throw new PobuddyError('RESOURCE_NOT_AUTHORIZED', `技能 ${key} 未授权或不存在`)
      }
      if (resource.status !== 'published') {
        throw new PobuddyError('RESOURCE_OFFLINE', `技能 ${resource.name} 未发布`)
      }
      if (this.currentVersionRecord(resource) === undefined) {
        throw new PobuddyError('RESOURCE_OFFLINE', `技能 ${resource.name} 还没有可用内容`)
      }
      if (seen.has(resource.id)) continue
      seen.add(resource.id)
      resolved.push(resource)
    }
    return resolved
  }

  /** 创建会话时批量落挂载：可见性在 `resolveSkillSelection` 已校验。 */
  async mountSkillsOnCreate(
    ctx: RequestContext,
    sessionId: string,
    selection: readonly SharedResource[],
    mode?: 'locked' | 'follow-latest',
  ): Promise<ResourceMount[]> {
    if (selection.length === 0) return []
    const effectiveMode = mode ?? (this.store.state.mountPolicy.lockVersionByDefault ? 'locked' : 'follow-latest')
    if (effectiveMode === 'follow-latest' && !this.store.state.mountPolicy.allowFollowLatest) {
      throw new PobuddyError('ADMIN_POLICY_DENIED', 'follow-latest 已被挂载策略禁用')
    }
    const now = nowIso(this.clock)
    if (selection.some((resource) => resource.kind === 'skill')) {
      await this.options.commands.declareTool?.(asSessionId(sessionId), 'skill')
    }
    const mounts: ResourceMount[] = selection.map((resource) => ({
      id: newId('mount'),
      resourceId: resource.id,
      sessionId,
      version: resource.version,
      mode: effectiveMode,
      mountedAt: now,
      origin: 'api',
    }))
    await this.store.mutate((state) => {
      state.mounts.push(...mounts)
    })
    for (const mount of mounts) {
      const resource = selection.find((item) => item.id === mount.resourceId)
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'resource.mount',
        targetType: 'resource',
        targetId: mount.resourceId,
        sessionId,
        result: 'success',
        evidence: 'strong',
        summary: `创建会话时挂载 ${resource?.name ?? mount.resourceId}@${mount.version}（${effectiveMode}）`,
        detail: { sessionId, mode: effectiveMode, via: 'session.create' },
      })
    }
    return mounts
  }

  /** 端侧挂载（S4/S5）：本人会话 + 资源授权双重约束。 */
  async mountResource(
    ctx: RequestContext,
    resourceId: string,
    input: { readonly sessionId: string; readonly mode?: 'locked' | 'follow-latest' },
  ): Promise<MemberResourceView> {
    const document = await this.requireOwnedSession(ctx, input.sessionId)
    const member = this.store.state.members.find((item) => item.id === document.owner)
    const resource = this.store.state.resources.find((item) => item.id === resourceId)
    if (resource === undefined || !this.isResourceVisible(resource, member)) {
      await this.denyResource(ctx, 'resource.mount', resourceId, input.sessionId, '未授权或不存在')
      throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
    }
    if (resource.status !== 'published') {
      await this.denyResource(ctx, 'resource.mount', resourceId, input.sessionId, '资源未发布')
      throw new PobuddyError('RESOURCE_OFFLINE', `资源 ${resource.name} 未发布`)
    }
    if (resource.kind === 'skill' && this.currentVersionRecord(resource) === undefined) {
      throw new PobuddyError('RESOURCE_OFFLINE', `技能 ${resource.name} 还没有可用内容`)
    }
    const mode = input.mode ?? (this.store.state.mountPolicy.lockVersionByDefault ? 'locked' : 'follow-latest')
    if (mode === 'follow-latest' && !this.store.state.mountPolicy.allowFollowLatest) {
      throw new PobuddyError('ADMIN_POLICY_DENIED', 'follow-latest 已被挂载策略禁用')
    }
    // 先补会话工具声明，再落挂载：任何一步失败都不会留下「挂载了但模型看不到」的半成品。
    if (resource.kind === 'skill') {
      await this.options.commands.declareTool?.(asSessionId(input.sessionId), 'skill')
    }
    await this.store.mutate((state) => {
      state.mounts = state.mounts.filter(
        (mount) => !(mount.sessionId === input.sessionId && mount.resourceId === resourceId),
      )
      state.mounts.push({
        id: newId('mount'),
        resourceId,
        sessionId: input.sessionId,
        version: resource.version,
        mode,
        mountedAt: nowIso(this.clock),
        origin: 'api',
      })
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.mount',
      targetType: 'resource',
      targetId: resourceId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `会话挂载 ${resource.name}@${resource.version}（${mode}）`,
      detail: { sessionId: input.sessionId, mode, visibility: toJson(resource.visibility ?? { allMembers: false, memberIds: [], teamIds: [] }) },
    })
    this.invalidateSessions([input.sessionId])
    const rows = await this.listMemberResources(document.owner, { filter: 'all', sessionId: input.sessionId })
    const view = rows.resources.find((item) => item.id === resourceId)
    if (view === undefined) throw new PobuddyError('RESOURCE_NOT_FOUND', `resource ${resourceId} not found`)
    return view
  }

  /** 端侧卸载：只移除挂载关系，不动资源与历史产物。 */
  async unmountResource(ctx: RequestContext, sessionId: string, resourceId: string): Promise<{ removed: number }> {
    await this.requireOwnedSession(ctx, sessionId)
    const removed = await this.store.mutate((state) => {
      const before = state.mounts.length
      state.mounts = state.mounts.filter(
        (mount) => !(mount.sessionId === sessionId && mount.resourceId === resourceId),
      )
      return before - state.mounts.length
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'resource.unmount',
      targetType: 'resource',
      targetId: resourceId,
      sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `会话卸载资源（${removed} 条挂载）`,
      detail: { sessionId, removed },
    })
    if (removed > 0) this.invalidateSessions([sessionId])
    return { removed }
  }

  /** 会话摘要里的资源引用（端侧侧栏）。 */
  sessionResourceRefs(sessionId: string): SessionResourceRef[] {
    const state = this.store.state
    const refs: SessionResourceRef[] = []
    for (const mount of state.mounts.filter((item) => item.sessionId === sessionId)) {
      const resource = state.resources.find((item) => item.id === mount.resourceId)
      if (resource === undefined) continue
      const version = mount.mode === 'follow-latest' ? resource.version : mount.version
      refs.push({
        resourceId: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        type: resource.kind,
        version,
        mountPolicy: mount.mode === 'locked' ? 'pinned' : 'follow-latest',
        upgradeAvailable: mount.mode === 'locked' && mount.version !== resource.version,
      })
    }
    return refs.sort((left, right) => left.name.localeCompare(right.name))
  }

  /**
   * 会话技能目录（S3）：挂载 + 已发布 + 当前仍授权 + 模型可调用，才进入模型可见清单。
   * 取消授权或下线后，即使历史挂载还在也不再返回。
   *
   * 内置技能（design §0.2）不看挂载与授权：已发布且有内容就进入每个会话的目录；
   * 与挂载同名时按 `builtin > mount` 只保留一条，避免模型看到两份正文。
   */
  async sessionSkillCatalog(sessionId: string): Promise<SkillCatalogEntry[]> {
    let owner: string
    try {
      owner = (await this.options.sessions.readDocument(asSessionId(sessionId))).owner
    } catch {
      return []
    }
    const state = this.store.state
    const member = state.members.find((item) => item.id === owner)
    const entries: SkillCatalogEntry[] = []
    const seen = new Set<string>()
    for (const resource of this.builtinSkills()) {
      const record = this.currentVersionRecord(resource)
      if (record === undefined) continue
      entries.push({
        resourceId: resource.id,
        // 内置技能没有挂载记录；用固定前缀区分，端侧不解析该值。
        mountId: `builtin:${resource.id}`,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        description: resource.description ?? '',
        whenToUse: resource.whenToUse ?? null,
        version: record.version,
        checksum: record.checksum,
        mode: 'follow-latest',
      })
      seen.add(resource.name)
    }
    for (const mount of state.mounts.filter((item) => item.sessionId === sessionId)) {
      const resource = state.resources.find((item) => item.id === mount.resourceId)
      if (resource === undefined || resource.kind !== 'skill') continue
      if (resource.status !== 'published') continue
      if (resource.invocation?.modelInvocable === false) continue
      if (!this.isResourceVisible(resource, member)) continue
      if (seen.has(resource.name)) continue
      const version = mount.mode === 'follow-latest' ? resource.version : mount.version
      const record = this.versionRecord(resource, version)
      if (record === undefined) continue
      entries.push({
        resourceId: resource.id,
        mountId: mount.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        description: resource.description ?? '',
        whenToUse: resource.whenToUse ?? null,
        version: record.version,
        checksum: record.checksum,
        mode: mount.mode,
      })
      seen.add(resource.name)
    }
    return entries.sort((left, right) => left.name.localeCompare(right.name))
  }

  /** 技能加载工具的模型描述（S2）：清单进描述与 enum，避免模型猜名字。 */
  async skillToolDescriptor(sessionId: string): Promise<
    | {
        readonly name: 'skill'
        readonly description: string
        readonly parameters: import('@pobuddy/protocol').JsonObject
      }
    | undefined
  > {
    const catalog = await this.sessionSkillCatalog(sessionId)
    if (catalog.length === 0) return undefined
    const lines = catalog.map(
      (entry) => `- ${entry.name}（v${entry.version}）：${entry.description}${entry.whenToUse === null ? '' : ` 适用：${entry.whenToUse}`}`,
    )
    return {
      name: 'skill',
      description: [
        '加载本会话可用的技能说明（内置技能与已挂载技能）。技能是可复用的任务指令集，必须先加载再按正文执行。',
        '可用技能：',
        ...lines,
        '当用户点名技能或任务明显匹配时，调用本工具并传入准确技能名；不要凭摘要臆测正文。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', enum: catalog.map((entry) => entry.name), description: '技能名（kebab-case）' },
        },
        required: ['name'],
        additionalProperties: false,
      },
    }
  }

  /**
   * 加载技能正文（S1/S7）：先定位挂载版本，再重算内容校验和 + 验签；
   * 任一不一致都 fail-closed，并记录失败审计；成功后累计调用统计。
   */
  async loadSessionSkill(sessionId: string, name: string): Promise<SkillContent> {
    const catalog = await this.sessionSkillCatalog(sessionId)
    const entry = catalog.find((item) => item.name === name)
    if (entry === undefined) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'skill.load',
        targetType: 'resource',
        targetId: null,
        sessionId,
        result: 'denied',
        evidence: 'strong',
        summary: `拒绝加载未挂载技能 ${name}`,
        detail: { name, code: 'SKILL_NOT_MOUNTED' },
      })
      throw new PobuddyError('SKILL_NOT_MOUNTED', `技能 ${name} 未挂载到本会话`)
    }
    const resource = this.store.state.resources.find((item) => item.id === entry.resourceId)
    if (resource === undefined) throw new PobuddyError('SKILL_NOT_FOUND', `技能 ${name} 已下线`)
    const record = this.versionRecord(resource, entry.version)
    if (record === undefined) throw new PobuddyError('SKILL_NOT_FOUND', `技能 ${name}@${entry.version} 不存在`)
    await this.store.refresh().catch(() => undefined)
    const inspection = await this.inspectSkill(resource, record)
    if (!inspection.ok) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'skill.load',
        targetType: 'resource',
        targetId: resource.id,
        sessionId,
        result: 'failure',
        evidence: 'strong',
        summary: `技能内容校验失败 ${resource.name}@${record.version}`,
        detail: { issues: toJson(inspection.issues), checksum: record.checksum },
      })
      throw new PobuddyError('SKILL_INTEGRITY_FAILED', `技能 ${name} 内容校验失败：${inspection.issues[0] ?? '未知原因'}`)
    }
    const bundle = await this.skillContent.read(record.checksum)
    if (bundle === undefined) throw new PobuddyError('SKILL_INTEGRITY_FAILED', `技能 ${name} 内容缺失`)
    const now = nowIso(this.clock)
    await this.store.mutate((state) => {
      const index = state.resources.findIndex((item) => item.id === resource.id)
      const current = state.resources[index]
      if (current === undefined) return
      state.resources[index] = {
        ...current,
        stats: { loads: (current.stats?.loads ?? 0) + 1, lastLoadedAt: now },
      }
    })
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'skill.load',
      targetType: 'resource',
      targetId: resource.id,
      sessionId,
      result: 'allowed',
      evidence: 'strong',
      summary: `加载技能 ${resource.name}@${record.version}`,
      detail: { checksum: record.checksum, mode: entry.mode, size: record.size },
    })
    return {
      resourceId: resource.id,
      name: resource.name,
      displayName: resource.displayName ?? resource.name,
      description: resource.description ?? '',
      whenToUse: resource.whenToUse ?? null,
      version: record.version,
      checksum: record.checksum,
      entry: record.entry,
      body: extractSkillBody(bundle),
      files: record.files,
    }
  }

  /** 管理端读取某个版本的正文与文件（预览/二次编辑），不写日志。 */
  async skillVersionContent(
    ctx: RequestContext,
    resourceId: string,
    version: string,
  ): Promise<{
    readonly resourceId: string
    readonly name: string
    readonly version: string
    readonly checksum: string
    readonly entry: string
    readonly size: number
    readonly files: readonly { readonly path: string; readonly size: number; readonly content: string }[]
  }> {
    assertCan(ctx.principal.role, 'resources:read')
    const resource = this.requireSkill(resourceId)
    const record = this.versionRecord(resource, version)
    if (record === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `技能 ${resource.name} 没有版本 ${version}`)
    const bundle = await this.skillContent.read(record.checksum)
    if (bundle === undefined) throw new PobuddyError('RESOURCE_NOT_FOUND', '技能内容不在存储中')
    return {
      resourceId: resource.id,
      name: resource.name,
      version: record.version,
      checksum: record.checksum,
      entry: record.entry,
      size: record.size,
      files: record.files.map((file) => ({
        path: file.path,
        size: file.size,
        content: bundle.files[file.path] ?? '',
      })),
    }
  }

  // ── 技能包内部实现 ───────────────────────────────────────────────────

  private allowScripts(): boolean {
    return this.options.allowSkillScripts === true
  }

  private skillResources(): SharedResource[] {
    return this.store.state.resources.filter((item) => item.kind === 'skill')
  }

  private requireSkill(resourceId: string): SharedResource {
    const resource = this.store.state.resources.find((item) => item.id === resourceId)
    if (resource === undefined || resource.kind !== 'skill') {
      throw new PobuddyError('RESOURCE_NOT_FOUND', `skill ${resourceId} not found`)
    }
    return resource
  }

  private currentVersionRecord(resource: SharedResource): SkillVersion | undefined {
    return this.versionRecord(resource, resource.version)
  }

  private versionRecord(resource: SharedResource, version: string): SkillVersion | undefined {
    return (resource.versions ?? []).find((item) => item.version === version)
  }

  /** 技能内容完整性判定：重算校验和 + 验签 + 逐文件哈希。 */
  private async inspectSkill(resource: SharedResource, record: SkillVersion): Promise<SkillVerification> {
    const bundle = await this.skillContent.read(record.checksum)
    const issues: string[] = []
    let recomputed: string | null = null
    if (bundle === undefined) {
      issues.push('内容存储中找不到该版本（blob 缺失）')
    } else {
      recomputed = skillChecksum(bundle)
      if (recomputed !== record.checksum) issues.push('内容校验和与登记值不一致（可能被篡改）')
      for (const file of record.files) {
        const content = bundle.files[file.path]
        if (content === undefined) {
          issues.push(`缺少文件 ${file.path}`)
          continue
        }
        if (skillFileHash(content) !== file.hash) issues.push(`文件 ${file.path} 哈希不一致`)
      }
    }
    let signatureValid = false
    try {
      signatureValid = verifySkillSignature(record.checksum, record.signature, await this.signingKeyValue())
    } catch {
      signatureValid = false
    }
    if (!signatureValid) issues.push('签名校验失败（内容不是本平台签发）')
    return {
      resourceId: resource.id,
      version: record.version,
      ok: issues.length === 0,
      checksum: record.checksum,
      recomputed,
      signatureValid,
      fileCount: record.files.length,
      size: record.size,
      issues,
    }
  }

  private affectedSessions(resourceId: string): string[] {
    return [...new Set(this.store.state.mounts.filter((mount) => mount.resourceId === resourceId).map((mount) => mount.sessionId))]
  }

  private invalidateSessions(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return
    try {
      this.options.onSessionsInvalidated?.(sessionIds)
    } catch (error) {
      this.log(`skill.invalidate_failed ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private isResourceVisible(resource: SharedResource, member: Member | undefined): boolean {
    const visibility = resource.visibility
    if (visibility === undefined) return member !== undefined && resource.kind !== 'skill'
    if (visibility.allMembers) return true
    if (member === undefined) return false
    if (visibility.memberIds.includes(member.id)) return true
    const teams = member.teams ?? []
    return visibility.teamIds.some((teamId) => teams.includes(teamId))
  }

  private skillView(resource: SharedResource): SkillView {
    const visibility = resource.visibility ?? { allMembers: false, memberIds: [], teamIds: [] }
    let authorizedMemberCount = 0
    for (const member of this.store.state.members) {
      if (member.status !== 'active') continue
      if (this.isResourceVisible({ ...resource, visibility }, member)) authorizedMemberCount += 1
    }
    const current = this.currentVersionRecord(resource)
    return {
      ...resource,
      mountCount: this.store.state.mounts.filter((mount) => mount.resourceId === resource.id).length,
      authorizedMemberCount,
      verified: current !== undefined && current.checksum === resource.checksum,
      latestVersion: (resource.versions ?? []).at(-1)?.version ?? resource.version,
      contentBytes: current?.size ?? 0,
    }
  }

  private async signingKeyValue(): Promise<string> {
    if (this.signingKey !== undefined) return this.signingKey
    const existing = await this.secrets.get('skill-signing-key')
    if (existing !== undefined) {
      this.signingKey = existing
      return existing
    }
    const generated = randomToken()
    await this.secrets.put('skill-signing-key', generated)
    this.signingKey = generated
    return generated
  }

  private async requireOwnedSession(ctx: RequestContext, sessionId: string): Promise<SessionDocument> {
    let document: SessionDocument
    try {
      document = await this.options.sessions.readDocument(asSessionId(sessionId))
    } catch {
      throw new PobuddyError('STORE_SESSION_NOT_FOUND', 'session not found')
    }
    const privileged = ctx.principal.role === 'admin' || ctx.principal.role === 'owner'
    if (document.owner !== ctx.principal.id && !privileged) {
      throw new PobuddyError('STORE_SESSION_NOT_FOUND', 'session not found')
    }
    return document
  }

  private async denyResource(
    ctx: RequestContext,
    action: string,
    resourceId: string,
    sessionId: string | null,
    reason: string,
  ): Promise<void> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action,
      targetType: 'resource',
      targetId: resourceId,
      sessionId,
      result: 'denied',
      evidence: 'strong',
      summary: `资源操作被拒绝：${reason}`,
      detail: { reason },
    })
  }

  // ── 专家 / 自定义 Agent（E1–E8，契约见 design/端侧APP详细设计.md §4.9）──

  /** 管理端专家列表：绑定资源、使用量与版本历史都在服务端拼好。 */
  listExperts(): Record<string, unknown> {
    const state = this.store.state
    const experts = [...state.experts].sort((left, right) => {
      if (left.featured !== right.featured) return left.featured ? -1 : 1
      const byOrder = left.sortOrder - right.sortOrder
      return byOrder !== 0 ? byOrder : left.displayName.localeCompare(right.displayName, 'zh-CN')
    })
    return {
      experts: experts.map((profile) => this.expertView(profile)),
      stats: {
        total: experts.length,
        published: experts.filter((profile) => profile.status === 'published').length,
        offline: experts.filter((profile) => profile.status === 'offline').length,
        draft: experts.filter((profile) => profile.status === 'draft').length,
        sessions: experts.reduce((sum, profile) => sum + profile.stats.sessions, 0),
      },
      categories: [...new Set(experts.map((profile) => profile.category).filter((item) => item.length > 0))],
      members: state.members
        .filter((member) => member.status === 'active')
        .map((member) => ({ id: member.id, name: member.name, role: member.role, teams: member.teams ?? [] })),
      teams: [...new Set(state.members.flatMap((member) => member.teams ?? []))].sort(),
      models: state.models.map((model) => ({ id: model.id, displayName: model.displayName, status: model.status })),
      toolNames: this.options.toolCatalog?.names?.() ?? [],
      skills: this.skillResources()
        .filter((resource) => resource.status === 'published' && this.currentVersionRecord(resource) !== undefined)
        .map((resource) => ({
          id: resource.id,
          name: resource.name,
          displayName: resource.displayName ?? resource.name,
          version: resource.version,
        })),
      knowledge: state.resources
        .filter((resource) => resource.kind !== 'skill' && resource.status === 'published')
        .map((resource) => ({
          id: resource.id,
          name: resource.name,
          displayName: resource.displayName ?? resource.name,
          version: resource.version,
          kind: resource.kind,
        })),
      note: '发布生成不可变版本快照；会话创建时锁定版本，升级与下架只影响新会话。',
    }
  }

  expertView(profile: AgentProfile): ExpertView {
    const state = this.store.state
    const member = state.members.find((item) => item.id === profile.ownerId)
    let authorizedMemberCount = 0
    for (const candidate of state.members) {
      if (candidate.status !== 'active') continue
      if (this.isExpertVisible(profile, candidate)) authorizedMemberCount += 1
    }
    const config = profile.config
    const boundSkills: ExpertSkillRef[] = []
    for (const id of config.skills) {
      const resource = state.resources.find((item) => item.id === id && item.kind === 'skill')
      if (resource === undefined) continue
      boundSkills.push({
        id: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        version: resource.version,
        status: resource.status,
      })
    }
    const boundKnowledge: ExpertSkillRef[] = []
    for (const id of config.knowledge) {
      const resource = state.resources.find((item) => item.id === id && item.kind !== 'skill')
      if (resource === undefined) continue
      boundKnowledge.push({
        id: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        version: resource.version,
        status: resource.status,
      })
    }
    const versionHistory: ExpertVersionView[] = profile.versions.map((version) => ({
      version: version.version,
      message: version.message,
      modelId: version.config.modelId,
      skillCount: version.config.skills.length,
      toolCount: version.config.tools.length,
      createdAt: version.createdAt,
      createdBy: version.createdBy,
      current: version.version === profile.publishedVersion,
    }))
    return {
      ...profile,
      ownerName: member?.name ?? profile.ownerId,
      authorizedMemberCount,
      sessionCount: profile.stats.sessions,
      uniqueMemberCount: profile.stats.memberIds.length,
      boundSkills,
      boundKnowledge,
      modelDisplayName: state.models.find((model) => model.id === config.modelId)?.displayName ?? config.modelId,
      versionHistory: versionHistory.reverse(),
    }
  }

  /** 管理端创建专家：默认草稿，必须显式发布才进入专家广场。 */
  async createExpert(
    ctx: RequestContext,
    input: {
      readonly name?: string
      readonly displayName: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly ownerId?: string
      readonly visibility?: Partial<ExpertVisibility>
      readonly sortOrder?: number
      readonly featured?: boolean
      readonly config: ExpertConfigInput
    },
  ): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:write')
    return this.insertExpert(ctx, input, input.ownerId)
  }

  /** 更新专家：已发布只允许元数据/授权，配置变更必须发布新版本。 */
  async updateExpert(
    ctx: RequestContext,
    expertId: string,
    patch: {
      readonly displayName?: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly visibility?: Partial<ExpertVisibility>
      readonly sortOrder?: number
      readonly featured?: boolean
      readonly config?: ExpertConfigInput
    },
  ): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:write')
    return this.applyExpertPatch(ctx, expertId, patch)
  }

  /**
   * 发布专家（E2/E6）：冻结当前配置为不可变版本。
   *
   * 已有会话绑定的是旧版本快照，不受影响；下架后再发布会产生新版本号。
   */
  async publishExpert(
    ctx: RequestContext,
    expertId: string,
    input: {
      readonly version?: string
      readonly message?: string
      readonly config?: ExpertConfigInput
      readonly visibility?: Partial<ExpertVisibility>
    } = {},
  ): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:publish')
    const profile = this.requireExpert(expertId)
    const config = this.normalizeExpertConfig(input.config ?? profile.config)
    const version = normalizeExpertVersion(input.version ?? nextExpertVersion(profile))
    if (profile.versions.some((item) => item.version === version)) {
      throw new PobuddyError('ADMIN_CONFLICT', `专家 ${profile.name} 已存在版本 ${version}`)
    }
    const now = nowIso(this.clock)
    const record: ExpertVersion = {
      version,
      message: (input.message ?? `发布 ${version}`).trim(),
      config,
      createdAt: now,
      createdBy: ctx.principal.id,
    }
    const updated = await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === expertId)
      const current = state.experts[index]
      if (current === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
      const next: AgentProfile = {
        ...current,
        ...(input.visibility === undefined ? {} : { visibility: normalizeExpertVisibility(input.visibility) }),
        status: 'published',
        version,
        config,
        versions: [...current.versions, record],
        publishedVersion: version,
        publishedAt: now,
        offlineAt: null,
        updatedAt: now,
      }
      state.experts[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.publish',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `发布专家 ${updated.displayName} → ${version}`,
      detail: {
        version,
        modelId: config.modelId,
        tools: toJson(config.tools),
        skills: toJson(config.skills),
        visibility: toJson(updated.visibility),
      },
    })
    return this.expertView(updated)
  }

  /** 下架专家：只影响新会话；已绑定会话继续使用锁定的历史版本。 */
  async offlineExpert(ctx: RequestContext, expertId: string): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:publish')
    const profile = this.requireExpert(expertId)
    if (profile.status === 'offline') return this.expertView(profile)
    const now = nowIso(this.clock)
    const updated = await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === expertId)
      const current = state.experts[index]
      if (current === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
      const next: AgentProfile = { ...current, status: 'offline', offlineAt: now, updatedAt: now }
      state.experts[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.offline',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `下架专家 ${updated.displayName}`,
      detail: { publishedVersion: updated.publishedVersion, sessions: updated.stats.sessions },
    })
    return this.expertView(updated)
  }

  /** 删除：只允许从未发布过的草稿，发布历史必须保留可追溯。 */
  async deleteExpert(ctx: RequestContext, expertId: string): Promise<{ deleted: boolean }> {
    assertCan(ctx.principal.role, 'experts:write')
    const profile = this.requireExpert(expertId)
    if (profile.versions.length > 0 || profile.status !== 'draft') {
      throw new PobuddyError('ADMIN_CONFLICT', '已发布过的专家不能删除；请下架后保留台账')
    }
    await this.store.mutate((state) => {
      state.experts = state.experts.filter((item) => item.id !== expertId)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.delete',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `删除专家草稿 ${profile.displayName}`,
      detail: { name: profile.name },
    })
    return { deleted: true }
  }

  async setExpertVisibility(
    ctx: RequestContext,
    expertId: string,
    visibility: Partial<ExpertVisibility>,
  ): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:write')
    const updated = await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === expertId)
      const current = state.experts[index]
      if (current === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
      const next: AgentProfile = {
        ...current,
        visibility: normalizeExpertVisibility(visibility),
        updatedAt: nowIso(this.clock),
      }
      state.experts[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.visibility',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新专家授权 ${updated.displayName}`,
      detail: { visibility: toJson(updated.visibility) },
    })
    return this.expertView(updated)
  }

  async setExpertOrder(
    ctx: RequestContext,
    expertId: string,
    input: { readonly sortOrder?: number; readonly featured?: boolean },
  ): Promise<ExpertView> {
    assertCan(ctx.principal.role, 'experts:write')
    const updated = await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === expertId)
      const current = state.experts[index]
      if (current === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
      const next: AgentProfile = {
        ...current,
        ...(input.sortOrder === undefined ? {} : { sortOrder: normalizeSortOrder(input.sortOrder) }),
        ...(input.featured === undefined ? {} : { featured: input.featured }),
        updatedAt: nowIso(this.clock),
      }
      state.experts[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.order',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `调整专家排序 ${updated.displayName}`,
      detail: { sortOrder: updated.sortOrder, featured: updated.featured },
    })
    return this.expertView(updated)
  }

  /** 端侧专家目录（E4）：我的 = 本人创建；广场 = 已发布且授权。 */
  async listMemberExperts(
    memberId: string,
    options: {
      readonly filter?: 'mine' | 'all'
      readonly category?: string
      readonly q?: string
      readonly limit?: number
      readonly cursor?: string
    } = {},
  ): Promise<ExpertListPage> {
    const state = this.store.state
    const member = state.members.find((item) => item.id === memberId && item.status === 'active')
    if (member === undefined) {
      return { experts: [], categories: [], nextCursor: null, total: 0, note: '成员不存在或已停用' }
    }
    const filter = options.filter === 'mine' ? 'mine' : 'all'
    const available = state.experts.filter((profile) => {
      if (filter === 'mine') return profile.ownerId === memberId
      return profile.status === 'published' && this.isExpertVisible(profile, member)
    })
    const category = (options.category ?? '').trim()
    const query = (options.q ?? '').trim().toLowerCase()
    const filtered = available
      .filter((profile) => (category.length === 0 ? true : profile.category === category))
      .filter((profile) => {
        if (query.length === 0) return true
        const haystack = [profile.displayName, profile.description, profile.category, profile.name, ...profile.tags]
          .join(' ')
          .toLowerCase()
        return haystack.includes(query)
      })
      .sort((left, right) => {
        if (filter === 'mine') return right.updatedAt.localeCompare(left.updatedAt)
        if (left.featured !== right.featured) return left.featured ? -1 : 1
        const byOrder = left.sortOrder - right.sortOrder
        return byOrder !== 0 ? byOrder : left.displayName.localeCompare(right.displayName, 'zh-CN')
      })
    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)))
    const offset = decodeExpertCursor(options.cursor)
    const page = filtered.slice(offset, offset + limit)
    const mineCounts = await this.expertSessionCounts(memberId, new Set(page.map((profile) => profile.id)))
    const categories = [...new Set(available.map((profile) => profile.category).filter((item) => item.length > 0))].sort(
      (left, right) => left.localeCompare(right, 'zh-CN'),
    )
    return {
      experts: page.map((profile) => this.memberExpertView(profile, memberId, mineCounts.get(profile.id) ?? 0)),
      categories,
      nextCursor: offset + limit < filtered.length ? encodeExpertCursor(offset + limit) : null,
      total: filtered.length,
      note:
        filter === 'mine'
          ? '「我的专家」包含草稿与已下架专家；发布后才会进入专家广场。'
          : '广场只展示已发布且授权给当前成员的专家；下架后不再出现。',
    }
  }

  /** 端侧专家详情：我的连同草稿可看；广场只给已发布且授权的专家。 */
  async memberExpertDetail(
    memberId: string,
    expertId: string,
  ): Promise<{
    expert: MemberExpertView
    systemPrompt: string | null
    versions: readonly ExpertVersionView[]
    visibilityNote: string
  }> {
    const state = this.store.state
    const member = state.members.find((item) => item.id === memberId && item.status === 'active')
    const profile = state.experts.find((item) => item.id === expertId)
    if (member === undefined || profile === undefined) {
      throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
    }
    const mine = profile.ownerId === memberId
    if (!mine && (profile.status !== 'published' || !this.isExpertVisible(profile, member))) {
      throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
    }
    const counts = await this.expertSessionCounts(memberId, new Set([profile.id]))
    const view = this.memberExpertView(profile, memberId, counts.get(profile.id) ?? 0)
    const versions: ExpertVersionView[] = [...profile.versions].reverse().map((version) => ({
      version: version.version,
      message: version.message,
      modelId: version.config.modelId,
      skillCount: version.config.skills.length,
      toolCount: version.config.tools.length,
      createdAt: version.createdAt,
      createdBy: version.createdBy,
      current: version.version === profile.publishedVersion,
    }))
    return {
      expert: view,
      systemPrompt: mine ? profile.config.systemPrompt : null,
      versions,
      visibilityNote:
        profile.visibility.allMembers
          ? '全员可用'
          : mine
            ? '我的专家（未全员发布时仅授权成员可见）'
            : '已被授权使用该专家',
    }
  }

  /**
   * 会话创建前的专家解析（E3/E7/E8）。
   *
   * 一次完成：状态、可见性、发布快照、模型可见性、工具目录、技能授权与配额。
   * 失败都留审计；成功由 `bindExpertOnCreate` 记统计与审计。
   */
  async resolveExpertForSession(
    ctx: RequestContext,
    memberId: string,
    expertId: string,
  ): Promise<ResolvedExpert> {
    const state = this.store.state
    const member = state.members.find((item) => item.id === memberId && item.status === 'active')
    const profile = state.experts.find((item) => item.id === expertId)
    if (member === undefined || profile === undefined) {
      throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
    }
    if (profile.status !== 'published') {
      const reason = profile.status === 'offline' ? '专家已下架，不能创建新会话' : '专家尚未发布，不能创建会话'
      await this.denyExpert(ctx, profile, 'expert.use', reason, {
        status: profile.status,
      })
      throw new PobuddyError(profile.status === 'offline' ? 'EXPERT_OFFLINE' : 'EXPERT_NOT_READY', reason)
    }
    if (!this.isExpertVisible(profile, member)) {
      await this.denyExpert(ctx, profile, 'expert.use', '成员不在专家授权范围内', { memberId })
      throw new PobuddyError('EXPERT_NOT_AUTHORIZED', `expert ${profile.name} is not authorized for ${memberId}`)
    }
    const version =
      profile.versions.find((item) => item.version === profile.publishedVersion) ?? profile.versions.at(-1)
    if (version === undefined) {
      await this.denyExpert(ctx, profile, 'expert.use', '专家没有可用的发布版本', { memberId })
      throw new PobuddyError('EXPERT_NOT_READY', `expert ${profile.name} has no published version`)
    }
    const config = version.config
    const model = state.models.find((item) => item.id === config.modelId)
    if (model === undefined || model.status !== 'enabled') {
      await this.denyExpert(ctx, profile, 'expert.use', '专家绑定的模型不存在或已停用', {
        modelId: config.modelId,
      })
      throw new PobuddyError('MODEL_DISABLED', `model ${config.modelId} is not available`)
    }
    const readiness = this.providerReadiness(state, model.providerId)
    if (!readiness.ready) {
      await this.denyExpert(ctx, profile, 'expert.use', readiness.reason, { modelId: config.modelId })
      throw new PobuddyError('MODEL_DISABLED', `model ${config.modelId} is not ready: ${readiness.reason}`)
    }
    if (!isModelVisible(model, memberId)) {
      await this.denyExpert(ctx, profile, 'expert.use', '成员未被授权专家绑定的模型', {
        modelId: config.modelId,
        memberId,
      })
      throw new PobuddyError('MODEL_NOT_VISIBLE', `model ${config.modelId} is not visible to ${memberId}`)
    }
    const skills: SharedResource[] = []
    for (const skillId of config.skills) {
      const resource = state.resources.find((item) => item.id === skillId && item.kind === 'skill')
      if (
        resource === undefined ||
        resource.status !== 'published' ||
        this.currentVersionRecord(resource) === undefined
      ) {
        await this.denyExpert(ctx, profile, 'expert.use', '专家绑定的技能不可用', { skillId })
        throw new PobuddyError('EXPERT_NOT_READY', `skill ${skillId} is not available`)
      }
      if (!this.isResourceVisible(resource, member)) {
        await this.denyExpert(ctx, profile, 'expert.use', '成员未被授权专家绑定的技能', { skillId, memberId })
        throw new PobuddyError('SKILL_NOT_AUTHORIZED', `skill ${resource.name} is not authorized for ${memberId}`)
      }
      skills.push(resource)
    }
    const knowledge: SharedResource[] = []
    for (const resourceId of config.knowledge) {
      const resource = state.resources.find((item) => item.id === resourceId && item.kind !== 'skill')
      if (resource === undefined || resource.status !== 'published') {
        await this.denyExpert(ctx, profile, 'expert.use', '专家绑定的知识库不可用', { resourceId })
        throw new PobuddyError('EXPERT_NOT_READY', `resource ${resourceId} is not available`)
      }
      knowledge.push(resource)
    }
    const catalog = this.options.toolCatalog
    if (catalog !== undefined) {
      for (const tool of config.tools) {
        if (!catalog.has(tool)) {
          await this.denyExpert(ctx, profile, 'expert.use', '专家绑定的工具不在部署目录中', { tool })
          throw new PobuddyError('EXPERT_NOT_READY', `tool ${tool} is not registered`)
        }
      }
    }
    const quota = this.quota.check(
      state.quotas,
      { memberId, sessionId: `expert:${profile.id}`, model: config.modelId, tokens: 0 },
      false,
    )
    if (!quota.allowed) {
      await this.denyExpert(ctx, profile, 'expert.use', quota.reason, {
        quotaPolicyId: quota.policyId,
        memberId,
      })
      throw new PobuddyError('QUOTA_EXCEEDED', quota.reason, {
        detail: { retryAfterSeconds: quota.retryAfterSeconds },
      })
    }
    return { profile, version, skills, knowledge }
  }

  /** 创建会话后落专家统计、技能挂载与审计（E3/E7）。 */
  async bindExpertOnCreate(
    ctx: RequestContext,
    sessionId: string,
    memberId: string,
    resolved: ResolvedExpert,
  ): Promise<void> {
    if (resolved.skills.length > 0) {
      await this.mountSkillsOnCreate(ctx, sessionId, resolved.skills)
    }
    const now = nowIso(this.clock)
    await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === resolved.profile.id)
      const current = state.experts[index]
      if (current === undefined) return
      const memberIds = current.stats.memberIds.includes(memberId)
        ? current.stats.memberIds
        : [...current.stats.memberIds, memberId]
      state.experts[index] = {
        ...current,
        stats: { sessions: current.stats.sessions + 1, lastUsedAt: now, memberIds },
      }
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.bind',
      targetType: 'expert',
      targetId: resolved.profile.id,
      sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `会话绑定专家 ${resolved.profile.displayName}@${resolved.version.version}`,
      detail: {
        version: resolved.version.version,
        memberId,
        modelId: resolved.version.config.modelId,
        skills: toJson(resolved.skills.map((resource) => resource.id)),
      },
    })
  }

  /** 会话绑定的专家引用（端侧摘要展示用）；未绑定或专家已删除时返回 null。 */
  async sessionExpertRef(sessionId: string): Promise<SessionExpertRef | null> {
    let document: SessionDocument
    try {
      document = await this.options.sessions.readDocument(asSessionId(sessionId))
    } catch {
      return null
    }
    return this.expertRefOf(document.expert)
  }

  /** 同步投影：端侧会话摘要直接复用 Document 上的绑定，避免逐会话再读一次存储。 */
  expertRefOf(binding: { readonly id: string; readonly version: string } | undefined): SessionExpertRef | null {
    if (binding === undefined) return null
    const profile = this.store.state.experts.find((item) => item.id === binding.id)
    return {
      id: binding.id,
      name: profile?.name ?? binding.id,
      displayName: profile?.displayName ?? binding.id,
      version: binding.version,
    }
  }

  /**
   * 对话生成专家草稿（E5）：经模型网关请求一次结构化输出。
   *
   * 只回显不落库；成员必须显式确认后才保存为草稿，且不会自动发布。
   */
  async generateExpertDraft(
    memberId: string,
    input: { readonly description: string; readonly modelId?: string },
  ): Promise<{ draft: ExpertDraft; modelId: string; note: string }> {
    const member = this.store.state.members.find((item) => item.id === memberId && item.status === 'active')
    if (member === undefined) throw new PobuddyError('ADMIN_UNAUTHORIZED', 'unknown or inactive member')
    const description = input.description.trim()
    if (description.length < 5) throw new PobuddyError('BAD_REQUEST', '请至少描述 5 个字的专家需求')
    if (description.length > 4000) throw new PobuddyError('BAD_REQUEST', '描述过长（上限 4000 字）')
    const catalog = this.listMemberModels(memberId)
    const model =
      input.modelId === undefined || input.modelId.length === 0
        ? catalog.models.find((item) => item.id === catalog.default) ?? catalog.models[0]
        : catalog.models.find((item) => item.id === input.modelId)
    if (model === undefined) {
      throw new PobuddyError('EXPERT_GENERATE_FAILED', '没有可用模型，无法生成专家配置')
    }
    const text = await this.generateExpertConfigText(model.id, memberId, description)
    const draft = this.parseExpertDraft(text, model.id)
    return {
      draft,
      modelId: model.id,
      note: '草稿尚未保存；确认内容无误后点击「保存草稿」，保存后不会自动发布。',
    }
  }

  /** 端侧创建自己的专家：默认草稿，由管理员发布后进入广场。 */
  async createMemberExpert(
    ctx: RequestContext,
    input: {
      readonly name?: string
      readonly displayName: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly config: ExpertConfigInput
    },
  ): Promise<MemberExpertView> {
    const view = await this.insertExpert(ctx, input, ctx.principal.id)
    return this.memberExpertView(view, ctx.principal.id, 0)
  }

  /** 端侧编辑自己的专家：仅草稿可改，发布后必须走管理端新版本。 */
  async updateMemberExpert(
    ctx: RequestContext,
    expertId: string,
    patch: {
      readonly displayName?: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly config?: ExpertConfigInput
    },
  ): Promise<MemberExpertView> {
    const profile = this.requireExpert(expertId)
    if (profile.ownerId !== ctx.principal.id) {
      throw new PobuddyError('EXPERT_NOT_AUTHORIZED', '只能编辑自己创建的专家')
    }
    if (profile.status !== 'draft') {
      throw new PobuddyError('ADMIN_CONFLICT', '只有草稿可以编辑；已发布专家请由管理员发布新版本')
    }
    const view = await this.applyExpertPatch(ctx, expertId, patch)
    return this.memberExpertView(view, ctx.principal.id, 0)
  }

  // 专家内部实现

  /** 创建草稿实体（管理端与端侧共用；权限由调用方判定）。 */
  private async insertExpert(
    ctx: RequestContext,
    input: {
      readonly name?: string
      readonly displayName: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly ownerId?: string
      readonly visibility?: Partial<ExpertVisibility>
      readonly sortOrder?: number
      readonly featured?: boolean
      readonly config: ExpertConfigInput
    },
    ownerIdInput: string | undefined,
  ): Promise<ExpertView> {
    const name = this.uniqueExpertName(input.name ?? deriveExpertName(input.displayName))
    const ownerId = (ownerIdInput ?? ctx.principal.id).trim()
    const owner = this.store.state.members.find((member) => member.id === ownerId)
    if (owner === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `member ${ownerId} not found`)
    const config = this.normalizeExpertConfig(input.config)
    const now = nowIso(this.clock)
    const profile: AgentProfile = {
      id: newId('exp'),
      name,
      displayName: clampText(input.displayName, 60, '未命名专家'),
      description: clampText(input.description ?? '', 500, ''),
      whenToUse: clampText(input.whenToUse ?? '', 300, ''),
      category: clampText(input.category ?? '通用', 30, '通用'),
      tags: normalizeTags(input.tags),
      ownerId,
      status: 'draft',
      version: '1.0.0',
      config,
      versions: [],
      publishedVersion: null,
      visibility: normalizeExpertVisibility(input.visibility),
      sortOrder: normalizeSortOrder(input.sortOrder),
      featured: input.featured === true,
      stats: { sessions: 0, lastUsedAt: null, memberIds: [] },
      publishedAt: null,
      offlineAt: null,
      createdAt: now,
      updatedAt: now,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.experts.push(profile)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.create',
      targetType: 'expert',
      targetId: profile.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `创建专家 ${profile.displayName}（草稿）`,
      detail: {
        name: profile.name,
        ownerId,
        modelId: config.modelId,
        skills: toJson(config.skills),
      },
    })
    return this.expertView(profile)
  }

  /** 更新草稿/下架专家（管理端与端侧共用；权限与归属由调用方判定）。 */
  private async applyExpertPatch(
    ctx: RequestContext,
    expertId: string,
    patch: {
      readonly displayName?: string
      readonly description?: string
      readonly whenToUse?: string
      readonly category?: string
      readonly tags?: readonly string[]
      readonly visibility?: Partial<ExpertVisibility>
      readonly sortOrder?: number
      readonly featured?: boolean
      readonly config?: ExpertConfigInput
    },
  ): Promise<ExpertView> {
    const profile = this.requireExpert(expertId)
    if (profile.status === 'published' && patch.config !== undefined) {
      throw new PobuddyError('ADMIN_CONFLICT', '已发布专家修改配置必须发布新版本，不能原地覆盖')
    }
    const config = patch.config === undefined ? undefined : this.normalizeExpertConfig(patch.config)
    const updated = await this.store.mutate((state) => {
      const index = state.experts.findIndex((item) => item.id === expertId)
      const current = state.experts[index]
      if (current === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
      const next: AgentProfile = {
        ...current,
        ...(patch.displayName === undefined ? {} : { displayName: clampText(patch.displayName, 60, current.displayName) }),
        ...(patch.description === undefined ? {} : { description: clampText(patch.description, 500, '') }),
        ...(patch.whenToUse === undefined ? {} : { whenToUse: clampText(patch.whenToUse, 300, '') }),
        ...(patch.category === undefined ? {} : { category: clampText(patch.category, 30, '通用') }),
        ...(patch.tags === undefined ? {} : { tags: normalizeTags(patch.tags) }),
        ...(patch.visibility === undefined ? {} : { visibility: normalizeExpertVisibility(patch.visibility) }),
        ...(patch.sortOrder === undefined ? {} : { sortOrder: normalizeSortOrder(patch.sortOrder) }),
        ...(patch.featured === undefined ? {} : { featured: patch.featured }),
        ...(config === undefined ? {} : { config }),
        updatedAt: nowIso(this.clock),
      }
      state.experts[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'expert.update',
      targetType: 'expert',
      targetId: expertId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新专家 ${updated.displayName}`,
      detail: {
        status: updated.status,
        fields: toJson(Object.keys(patch)),
        visibility: toJson(updated.visibility),
      },
    })
    return this.expertView(updated)
  }

  private requireExpert(expertId: string): AgentProfile {
    const profile = this.store.state.experts.find((item) => item.id === expertId)
    if (profile === undefined) throw new PobuddyError('EXPERT_NOT_FOUND', `expert ${expertId} not found`)
    return profile
  }

  private isExpertVisible(profile: AgentProfile, member: Member | undefined): boolean {
    if (profile.ownerId === member?.id) return true
    const visibility = profile.visibility
    if (visibility.allMembers) return true
    if (member === undefined) return false
    if (visibility.memberIds.includes(member.id)) return true
    const teams = member.teams ?? []
    return visibility.teamIds.some((teamId) => teams.includes(teamId))
  }

  private memberExpertView(profile: AgentProfile, memberId: string, mySessionCount: number): MemberExpertView {
    const state = this.store.state
    const config = profile.config
    const skills: ExpertSkillRef[] = []
    for (const id of config.skills) {
      const resource = state.resources.find((item) => item.id === id && item.kind === 'skill')
      if (resource === undefined) continue
      skills.push({
        id: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        version: resource.version,
      })
    }
    const knowledge: ExpertSkillRef[] = []
    for (const id of config.knowledge) {
      const resource = state.resources.find((item) => item.id === id && item.kind !== 'skill')
      if (resource === undefined) continue
      knowledge.push({
        id: resource.id,
        name: resource.name,
        displayName: resource.displayName ?? resource.name,
        version: resource.version,
      })
    }
    const mine = profile.ownerId === memberId
    return {
      id: profile.id,
      name: profile.name,
      displayName: profile.displayName,
      description: profile.description,
      whenToUse: profile.whenToUse,
      category: profile.category,
      tags: profile.tags,
      ownerId: profile.ownerId,
      ownerName: state.members.find((item) => item.id === profile.ownerId)?.name ?? profile.ownerId,
      status: profile.status,
      version: profile.version,
      publishedVersion: profile.publishedVersion,
      modelId: config.modelId,
      modelDisplayName: state.models.find((model) => model.id === config.modelId)?.displayName ?? config.modelId,
      tools: config.tools,
      skills,
      knowledge,
      starters: config.starters,
      greeting: config.greeting,
      sessionCount: profile.stats.sessions,
      mySessionCount,
      lastUsedAt: profile.stats.lastUsedAt,
      mine,
      canUse: profile.status === 'published',
      canEdit: mine && profile.status === 'draft',
      visibilityNote: profile.visibility.allMembers
        ? '全员可用'
        : mine
          ? '我的专家'
          : '已授权使用',
      publishedAt: profile.publishedAt,
      updatedAt: profile.updatedAt,
    }
  }

  private async expertSessionCounts(memberId: string, expertIds: ReadonlySet<string>): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (expertIds.size === 0) return counts
    let summaries: readonly SessionSummary[]
    try {
      summaries = await this.options.sessions.listSessions()
    } catch {
      return counts
    }
    for (const summary of summaries) {
      const binding = summary.document.expert
      if (binding === undefined || !expertIds.has(binding.id)) continue
      if (summary.document.owner !== memberId) continue
      counts.set(binding.id, (counts.get(binding.id) ?? 0) + 1)
    }
    return counts
  }

  private normalizeExpertConfig(input: ExpertConfigInput): ExpertConfig {
    const state = this.store.state
    const modelId = (input.modelId ?? '').trim()
    const model = state.models.find((item) => item.id === modelId)
    if (model === undefined) {
      throw new PobuddyError('MODEL_NOT_FOUND', `专家绑定的模型 ${modelId || '(空)'} 不在目录中`)
    }
    if (model.status !== 'enabled') {
      throw new PobuddyError('MODEL_DISABLED', `模型 ${modelId} 已停用，不能绑定到专家`)
    }
    const systemPrompt = (input.systemPrompt ?? '').trim()
    if (systemPrompt.length === 0) throw new PobuddyError('BAD_REQUEST', '专家系统提示不能为空')
    if (systemPrompt.length > 8_000) throw new PobuddyError('BAD_REQUEST', '专家系统提示过长（上限 8000 字）')
    const tools = [...new Set((input.tools ?? []).map((item) => String(item).trim()).filter((item) => item.length > 0))]
    const catalog = this.options.toolCatalog
    if (catalog !== undefined) {
      for (const tool of tools) {
        if (!catalog.has(tool)) throw new PobuddyError('BAD_REQUEST', `工具 ${tool} 不在部署工具目录中`)
      }
    }
    const skills = [...new Set((input.skills ?? []).map(String).filter((item) => item.length > 0))]
    for (const skillId of skills) {
      const resource = state.resources.find((item) => item.id === skillId && item.kind === 'skill')
      if (resource === undefined) throw new PobuddyError('BAD_REQUEST', `技能 ${skillId} 不存在`)
      if (resource.status !== 'published' || this.currentVersionRecord(resource) === undefined) {
        throw new PobuddyError('ADMIN_CONFLICT', `技能 ${resource.name} 尚未发布，不能绑定到专家`)
      }
    }
    const knowledge = [...new Set((input.knowledge ?? []).map(String).filter((item) => item.length > 0))]
    for (const resourceId of knowledge) {
      const resource = state.resources.find((item) => item.id === resourceId && item.kind !== 'skill')
      if (resource === undefined) throw new PobuddyError('BAD_REQUEST', `知识资源 ${resourceId} 不存在`)
      if (resource.status !== 'published') {
        throw new PobuddyError('ADMIN_CONFLICT', `知识资源 ${resource.name} 尚未发布`)
      }
    }
    return {
      modelId,
      systemPrompt,
      tools,
      skills,
      knowledge,
      reasoningEffort:
        input.reasoningEffort === undefined || input.reasoningEffort === null
          ? null
          : clampText(input.reasoningEffort, 32, '') || null,
      greeting: clampText(input.greeting ?? '', 300, ''),
      starters: normalizeList(input.starters, 6, 120),
    }
  }

  private async denyExpert(
    ctx: RequestContext,
    profile: AgentProfile,
    action: string,
    reason: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action,
      targetType: 'expert',
      targetId: profile.id,
      sessionId: null,
      result: 'denied',
      evidence: 'strong',
      summary: `专家使用被拒绝：${reason}`,
      detail: { reason, ...detail },
    })
  }

  private uniqueExpertName(raw: string): string {
    const base = normalizeExpertName(raw)
    const existing = new Set(this.store.state.experts.map((profile) => profile.name))
    if (!existing.has(base)) return base
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `${base}-${randomToken().slice(3, 7).toLowerCase()}`
      if (!existing.has(candidate)) return candidate
    }
    throw new PobuddyError('ADMIN_CONFLICT', `专家技术名 ${base} 已存在，请换一个`)
  }

  private parseExpertDraft(text: string, modelId: string): ExpertDraft {
    const payload = extractJsonObject(text)
    if (payload === undefined) {
      throw new PobuddyError('EXPERT_GENERATE_FAILED', '模型未返回可解析的专家配置，请重试或手工填写')
    }
    const displayName = clampText(stringOf(payload['displayName']), 60, '')
    const systemPrompt = clampText(stringOf(payload['systemPrompt']), 8_000, '')
    if (displayName.length === 0 || systemPrompt.length === 0) {
      throw new PobuddyError('EXPERT_GENERATE_FAILED', '模型返回的专家配置缺少名称或系统提示')
    }
    return {
      name: normalizeExpertName(stringOf(payload['name'])) || deriveExpertName(displayName),
      displayName,
      description: clampText(stringOf(payload['description']), 500, ''),
      whenToUse: clampText(stringOf(payload['whenToUse']), 300, ''),
      category: clampText(stringOf(payload['category']), 30, '通用'),
      tags: normalizeList(payload['tags'], 8, 20),
      systemPrompt,
      starters: normalizeList(payload['starters'], 6, 120),
      greeting: clampText(stringOf(payload['greeting']), 300, ''),
      modelId,
      tools: [],
      skills: [],
      knowledge: [],
      reasoningEffort: null,
    }
  }

  /** 经模型网关请求一次结构化专家配置；返回模型原始文本。 */
  private async generateExpertConfigText(modelId: string, memberId: string, description: string): Promise<string> {
    const gatewayUrl = this.options.gatewayUrl
    if (gatewayUrl === undefined || gatewayUrl.trim().length === 0) {
      throw new PobuddyError('EXPERT_GENERATE_FAILED', '模型网关未配置，无法生成专家配置')
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.options.gatewayToken !== undefined) {
      headers['authorization'] = `Bearer ${this.options.gatewayToken}`
    }
    const system = [
      '你是专家配置生成器。根据用户描述输出一个 JSON 对象，不要输出解释或代码块。',
      '字段：name（英文 kebab-case，最多 32 字符）、displayName（中文，最多 20 字）、description（一句话，最多 80 字）、',
      'whenToUse（何时使用，最多 60 字）、category（领域，如 治安管理/案件办理/公文文稿）、tags（字符串数组，最多 5 个）、',
      'systemPrompt（专家系统提示，明确职责、输出结构与禁止事项，200–600 字）、starters（3 个开场提问）、greeting（一句问候）。',
    ].join('')
    let response: Response
    try {
      response = await this.fetchImpl(`${gatewayUrl.replace(/\/+$/, '')}/v1/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: this.options.upstreamProvider ?? 'pobuddy-gateway',
          model: modelId,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: description },
          ],
          maxTokens: 1_500,
          userId: memberId,
        }),
        signal: AbortSignal.timeout(45_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const reason = name === 'TimeoutError' || name === 'AbortError' ? '生成超时' : '模型网关不可达'
      throw new PobuddyError('EXPERT_GENERATE_FAILED', `${reason}，请稍后重试`, {
        detail: { reason: error instanceof Error ? error.message : String(error) },
      })
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new PobuddyError('EXPERT_GENERATE_FAILED', `模型网关返回 ${response.status}`, {
        detail: { response: truncate(detail, 300) },
      })
    }
    const raw = await response.text()
    let collected = ''
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
      if (payload === '[DONE]') break
      let chunk: Record<string, unknown>
      try {
        const parsed = JSON.parse(payload) as unknown
        if (parsed === null || typeof parsed !== 'object') continue
        chunk = parsed as Record<string, unknown>
      } catch {
        continue
      }
      if (chunk['type'] === 'text-delta' && typeof chunk['text'] === 'string') collected += chunk['text']
      if (chunk['type'] === 'error') {
        throw new PobuddyError('EXPERT_GENERATE_FAILED', `生成失败：${stringOf(chunk['message']) || '上游错误'}`)
      }
      if (chunk['type'] === 'finish') break
    }
    if (collected.trim().length === 0) {
      throw new PobuddyError('EXPERT_GENERATE_FAILED', '模型没有返回内容，请重试')
    }
    return collected
  }

  // ── 连接器 / MCP（M2–M7，契约见 design/TODO-agent-capabilities.md §4.1）──

  /** 管理端列表：工具清单、授权计数与运行态；凭证只有 hint。 */
  listConnectors(): Record<string, unknown> {
    const state = this.store.state
    return {
      connectors: state.connectors.map((connector) => this.connectorView(connector)),
      secretStoreKind: this.secrets.kind,
      members: state.members
        .filter((member) => member.status === 'active')
        .map((member) => ({ id: member.id, name: member.name, role: member.role })),
      statuses: this.store.state.connectors.map((connector) => ({
        id: connector.id,
        live: this.options.mcp?.status(connector.id) ?? connector.status,
      })),
      note: '凭证只写不读；探活与连接由控制面运行时执行，失败原因已脱敏。',
    }
  }

  async createConnector(
    ctx: RequestContext,
    input: {
      name: string
      serverName: string
      transport: ConnectorTransport
      command?: string | null
      args?: string[]
      cwd?: string | null
      url?: string | null
      headerNames?: string[]
      toolCallTimeoutMs?: number
      visibility?: Partial<ConnectorVisibility>
    },
  ): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const name = input.name.trim()
    if (name.length === 0) throw new PobuddyError('BAD_REQUEST', 'connector name is required')
    if (this.store.state.connectors.some((item) => item.name === name)) {
      throw new PobuddyError('ADMIN_CONFLICT', `connector ${name} already exists`)
    }
    const serverName = input.serverName.trim()
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
      throw new PobuddyError('BAD_REQUEST', 'serverName must match [A-Za-z0-9_-]{1,32}')
    }
    if (this.store.state.connectors.some((item) => item.serverName === serverName)) {
      throw new PobuddyError('ADMIN_CONFLICT', `serverName ${serverName} already exists`)
    }
    if (input.transport !== 'stdio' && input.transport !== 'streamable-http') {
      throw new PobuddyError('BAD_REQUEST', 'transport must be stdio or streamable-http')
    }
    const endpoint = this.normalizeConnectorEndpoint(input)
    const visibility = this.normalizeConnectorVisibility(input.visibility)
    const now = nowIso(this.clock)
    const connector: McpConnector = {
      id: newId('cnr'),
      name,
      serverName,
      transport: input.transport,
      command: endpoint.command,
      args: endpoint.args,
      cwd: endpoint.cwd,
      url: endpoint.url,
      headerNames: endpoint.headerNames,
      toolCallTimeoutMs: endpoint.toolCallTimeoutMs,
      tools: [],
      status: 'disconnected',
      enabled: true,
      credentialRef: null,
      credentialHint: null,
      credentialUpdatedAt: null,
      visibility,
      revokedMemberIds: [],
      lastProbeAt: null,
      lastProbeResult: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.connectors.push(connector)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.create',
      targetType: 'connector',
      targetId: connector.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `登记连接器 ${connector.name}（${connector.transport}/${connector.serverName}）`,
      detail: { transport: connector.transport, serverName: connector.serverName },
    })
    return this.connectorView(connector)
  }

  async updateConnector(
    ctx: RequestContext,
    connectorId: string,
    patch: {
      name?: string
      serverName?: string
      command?: string | null
      args?: string[]
      cwd?: string | null
      url?: string | null
      headerNames?: string[]
      toolCallTimeoutMs?: number
      enabled?: boolean
      visibility?: Partial<ConnectorVisibility>
    },
  ): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const existing = this.requireConnector(connectorId)
    if (patch.serverName !== undefined && patch.serverName.trim() !== existing.serverName) {
      throw new PobuddyError('BAD_REQUEST', 'serverName is immutable; create a new connector instead')
    }
    if (patch.name !== undefined) {
      const name = patch.name.trim()
      if (name.length === 0) throw new PobuddyError('BAD_REQUEST', 'connector name is required')
      if (this.store.state.connectors.some((item) => item.id !== connectorId && item.name === name)) {
        throw new PobuddyError('ADMIN_CONFLICT', `connector ${name} already exists`)
      }
    }
    const endpoint = this.normalizeConnectorEndpoint({
      transport: existing.transport,
      command: patch.command === undefined ? existing.command : patch.command,
      args: patch.args ?? [...existing.args],
      cwd: patch.cwd === undefined ? existing.cwd : patch.cwd,
      url: patch.url === undefined ? existing.url : patch.url,
      headerNames: patch.headerNames ?? [...existing.headerNames],
      toolCallTimeoutMs: patch.toolCallTimeoutMs ?? existing.toolCallTimeoutMs,
    })
    const visibility = patch.visibility === undefined ? existing.visibility : this.normalizeConnectorVisibility(patch.visibility)
    const disabling = patch.enabled === false && existing.enabled
    const endpointChanged =
      endpoint.command !== existing.command ||
      endpoint.url !== existing.url ||
      endpoint.args.join('\u0000') !== existing.args.join('\u0000') ||
      endpoint.cwd !== existing.cwd
    const mustDisconnect = disabling || (endpointChanged && this.connectorConnected(existing))

    let updated: McpConnector = {
      ...existing,
      ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
      ...endpoint,
      toolCallTimeoutMs: endpoint.toolCallTimeoutMs,
      visibility,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      updatedAt: nowIso(this.clock),
      ...(mustDisconnect ? { status: 'disconnected' as ConnectorStatus } : {}),
      ...(disabling ? { tools: existing.tools.map((tool) => ({ ...tool, enabled: false })) } : {}),
    }
    if (mustDisconnect) await this.portDisconnect(connectorId)
    updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) return updated
      state.connectors[index] = updated
      if (disabling) this.setConnectorCapabilities(state, updated, false, '连接器已停用')
      return updated
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.update',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新连接器 ${updated.name}${mustDisconnect ? '（已断开并下线工具）' : ''}`,
      detail: {
        changed: Object.keys(patch),
        enabled: updated.enabled,
        toolCallTimeoutMs: updated.toolCallTimeoutMs,
      },
    })
    return this.connectorView(updated)
  }

  async deleteConnector(ctx: RequestContext, connectorId: string): Promise<{ deleted: boolean }> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    await this.portDisconnect(connectorId)
    await this.secrets.delete(this.connectorSecretRef(connectorId))
    await this.store.mutate((state) => {
      state.connectors = state.connectors.filter((item) => item.id !== connectorId)
      this.setConnectorCapabilities(state, connector, false, `连接器 ${connector.name} 已删除`)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.delete',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `删除连接器 ${connector.name}（凭证已清除、工具能力已下线）`,
      detail: { serverName: connector.serverName, toolCount: connector.tools.length },
    })
    return { deleted: true }
  }

  /** 只写不读：`token` 与 `headers` 合并加密存一份，记录里只留 hint。 */
  async setConnectorSecret(
    ctx: RequestContext,
    connectorId: string,
    input: { token?: string; headers?: Record<string, string> },
  ): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    const token = input.token?.trim() ?? ''
    const headers = Object.fromEntries(
      Object.entries(input.headers ?? {})
        .map(([key, value]) => [key.trim(), value.trim()] as const)
        .filter(([key, value]) => key.length > 0 && value.length > 0),
    )
    if (token.length === 0 && Object.keys(headers).length === 0) {
      throw new PobuddyError('BAD_REQUEST', 'token or headers is required')
    }
    for (const key of Object.keys(headers)) {
      if (!/^[A-Za-z0-9-]+$/.test(key)) throw new PobuddyError('BAD_REQUEST', `invalid header name ${key}`)
    }
    const ref = this.connectorSecretRef(connectorId)
    await this.secrets.put(ref, JSON.stringify({ token, headers }))
    if (this.connectorConnected(connector)) await this.portDisconnect(connectorId)
    const hint = token.length > 0 ? maskSecret(token) : '••••'
    const now = nowIso(this.clock)
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = {
        ...state.connectors[index]!,
        credentialRef: ref,
        credentialHint: hint,
        credentialUpdatedAt: now,
        headerNames: [...new Set([...state.connectors[index]!.headerNames, ...Object.keys(headers)])],
        status: 'disconnected',
        updatedAt: now,
      }
      state.connectors[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.secret.update',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新连接器 ${connector.name} 凭证（${hint}）`,
      detail: { hint, hasToken: token.length > 0, headerNames: Object.keys(headers) },
    })
    return this.connectorView(updated)
  }

  /** 测试连接：不改 `status`，只更新最近探测结论与工具清单。 */
  async probeConnector(ctx: RequestContext, connectorId: string): Promise<ConnectorProbeResult> {
    assertCan(ctx.principal.role, 'connectors:read')
    const connector = this.requireConnector(connectorId)
    const port = this.requireMcpPort()
    const spec = await this.connectorSpec(connector)
    const result = await port.probe(spec)
    const now = nowIso(this.clock)
    const tools = result.ok ? result.tools.map((tool) => ({ ...tool, enabled: true })) : connector.tools
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = {
        ...state.connectors[index]!,
        ...(result.ok ? { tools } : {}),
        lastProbeAt: now,
        lastProbeResult: result.ok ? `ok (${result.tools.length} tools / ${result.durationMs}ms)` : `failed: ${result.message ?? 'unknown'}`,
        lastError: result.ok ? null : result.message,
        updatedAt: now,
      }
      state.connectors[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.probe',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: result.ok ? 'success' : 'failure',
      evidence: 'strong',
      summary: result.ok
        ? `连接器 ${updated.name} 测试连接通过（${result.tools.length} 个工具，${result.durationMs}ms）`
        : `连接器 ${updated.name} 测试连接失败：${result.message ?? 'unknown'}`,
      detail: { ok: result.ok, toolCount: result.tools.length, durationMs: result.durationMs },
    })
    return {
      ok: result.ok,
      toolCount: result.tools.length,
      tools: result.tools.map((tool) => ({ rawName: tool.rawName, name: tool.name, description: tool.description })),
      serverInfo: result.serverInfo,
      durationMs: result.durationMs,
      message: result.message,
    }
  }

  /** 连接并登记工具能力；失败保留脱敏原因，状态置 `error`。 */
  async connectConnector(ctx: RequestContext, connectorId: string): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    if (!connector.enabled) throw new PobuddyError('CONNECTOR_DISABLED', `连接器 ${connector.name} 已停用`)
    const port = this.requireMcpPort()
    const spec = await this.connectorSpec(connector)
    const result = await port.connect(spec)
    const now = nowIso(this.clock)
    const tools = result.ok ? result.tools.map((tool) => ({ ...tool, enabled: true })) : []
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = {
        ...state.connectors[index]!,
        tools: result.ok ? tools : state.connectors[index]!.tools,
        status: result.ok ? 'connected' : 'error',
        lastProbeAt: now,
        lastProbeResult: result.ok ? `ok (${result.tools.length} tools / ${result.durationMs}ms)` : `failed: ${result.message ?? 'unknown'}`,
        lastError: result.ok ? null : result.message,
        updatedAt: now,
      }
      state.connectors[index] = next
      this.setConnectorCapabilities(state, next, result.ok, result.ok ? null : '连接器连接失败或已断开')
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.connect',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: result.ok ? 'success' : 'failure',
      evidence: 'strong',
      summary: result.ok
        ? `连接器 ${updated.name} 已连接（${result.tools.length} 个工具）`
        : `连接器 ${updated.name} 连接失败：${result.message ?? 'unknown'}`,
      detail: { ok: result.ok, toolCount: result.tools.length, durationMs: result.durationMs },
    })
    if (!result.ok) {
      throw new PobuddyError('CONNECTOR_NOT_CONNECTED', result.message ?? 'MCP 连接失败', {
        detail: { connectorId },
      })
    }
    return this.connectorView(updated)
  }

  async disconnectConnector(ctx: RequestContext, connectorId: string): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    await this.portDisconnect(connectorId)
    // 断开只改运行态：工具清单与能力保留，调用由 toolRoute 以 CONNECTOR_NOT_CONNECTED 拒绝（M5 判据）。
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = {
        ...state.connectors[index]!,
        status: 'disconnected',
        updatedAt: nowIso(this.clock),
      }
      state.connectors[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.disconnect',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `断开连接器 ${connector.name}`,
      detail: { toolCount: connector.tools.length },
    })
    return this.connectorView(updated)
  }

  /** 吊销：断开 + 清空凭证 + 停用；重新启用需重新录入凭证。 */
  async revokeConnector(ctx: RequestContext, connectorId: string): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    await this.portDisconnect(connectorId)
    await this.secrets.delete(this.connectorSecretRef(connectorId))
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = {
        ...state.connectors[index]!,
        status: 'disconnected',
        enabled: false,
        tools: state.connectors[index]!.tools.map((tool) => ({ ...tool, enabled: false })),
        credentialRef: null,
        credentialHint: null,
        credentialUpdatedAt: null,
        lastError: '连接器已吊销，需重新录入凭证并启用',
        updatedAt: nowIso(this.clock),
      }
      state.connectors[index] = next
      this.setConnectorCapabilities(state, next, false, '连接器已吊销')
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.revoke',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `吊销连接器 ${connector.name}（凭证已清除）`,
      detail: { serverName: connector.serverName },
    })
    return this.connectorView(updated)
  }

  async updateConnectorVisibility(
    ctx: RequestContext,
    connectorId: string,
    patch: Partial<ConnectorVisibility>,
  ): Promise<ConnectorView> {
    assertCan(ctx.principal.role, 'connectors:write')
    const connector = this.requireConnector(connectorId)
    const visibility = this.normalizeConnectorVisibility({ ...connector.visibility, ...patch })
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
      const next: McpConnector = { ...state.connectors[index]!, visibility, updatedAt: nowIso(this.clock) }
      state.connectors[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.visibility.update',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `更新连接器 ${connector.name} 授权范围`,
      detail: {
        allMembers: visibility.allMembers,
        memberIds: [...visibility.memberIds],
        teamIds: [...visibility.teamIds],
      },
    })
    return this.connectorView(updated)
  }

  /** 端侧：按成员过滤，未授权按不存在处理；只返回已连接项。 */
  listMemberConnectors(
    memberId: string | null,
    filter: 'all' | 'connected' = 'all',
  ): { connectors: MemberConnectorView[]; note: string } {
    const connectors = this.store.state.connectors
      .filter((connector) => connector.enabled)
      .filter((connector) => this.connectorConnected(connector))
      .filter((connector) => memberId !== null && this.isConnectorAuthorized(connector, memberId))
      .map((connector) => this.memberConnectorView(connector, memberId))
    const filtered = filter === 'connected' ? connectors.filter((item) => item.status === 'connected') : connectors
    return {
      connectors: filtered,
      note: '只展示已连接且已授权的连接器；断开后立即生效，第三方凭证不在端侧保存。',
    }
  }

  /** 端侧：本人断开（成员级），下一次工具受理即拒。 */
  async disconnectMemberConnector(
    ctx: RequestContext,
    connectorId: string,
  ): Promise<MemberConnectorView> {
    const memberId = ctx.principal.id
    const connector = this.store.state.connectors.find(
      (item) => item.id === connectorId && item.enabled && this.connectorConnected(item) && this.isConnectorAuthorized(item, memberId),
    )
    if (connector === undefined) {
      // 不泄露未授权连接器是否存在。
      throw new PobuddyError('CONNECTOR_NOT_FOUND', 'connector not found')
    }
    const updated = await this.store.mutate((state) => {
      const index = state.connectors.findIndex((item) => item.id === connectorId)
      if (index === -1) throw new PobuddyError('CONNECTOR_NOT_FOUND', 'connector not found')
      const current = state.connectors[index]!
      const next: McpConnector = {
        ...current,
        revokedMemberIds: [...new Set([...current.revokedMemberIds, memberId])],
        updatedAt: nowIso(this.clock),
      }
      state.connectors[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'connector.member.disconnect',
      targetType: 'connector',
      targetId: connectorId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `成员 ${ctx.principal.name} 断开连接器 ${connector.name}`,
      detail: { memberId },
    })
    return this.memberConnectorView(updated, memberId)
  }

  /** 工具目录（控制面 `toolProvider` 使用）：只暴露已连接且启用的工具描述符。 */
  connectorToolCatalog(): readonly {
    readonly name: string
    readonly description: string
    readonly parameters: import('@pobuddy/protocol').JsonObject
    readonly connectorId: string
    readonly connectorName: string
  }[] {
    const out: {
      name: string
      description: string
      parameters: import('@pobuddy/protocol').JsonObject
      connectorId: string
      connectorName: string
    }[] = []
    for (const connector of this.store.state.connectors) {
      if (!connector.enabled) continue
      for (const tool of connector.tools) {
        if (!tool.enabled) continue
        out.push({
          name: tool.name,
          description: tool.description.length > 0 ? tool.description : `MCP 工具 ${tool.rawName}（${connector.name}）`,
          parameters: tool.parameters,
          connectorId: connector.id,
          connectorName: connector.name,
        })
      }
    }
    return out
  }

  /** 运行时状态查询：端侧/管理端展示真实连接态。 */
  connectorStatus(connectorId: string): ConnectorStatus {
    return this.options.mcp?.status(connectorId) ?? 'disconnected'
  }

  /** 工具是否属于某个连接器（控制面据此选择 MCP 执行端）。 */
  isConnectorTool(tool: string): boolean {
    return this.connectorForTool(tool) !== undefined
  }

  /**
   * 工具级短期令牌（M3）：执行前签发、执行时一次性消费，只在审计留下 tokenId。
   * 真实凭证始终留在服务端内存，模型与端侧永远看不到。
   */
  issueConnectorToolToken(input: { connectorId: string; sessionId: string; tool: string }): {
    readonly tokenId: string
    readonly expiresAt: string
  } {
    const now = this.clock()
    for (const [id, entry] of this.connectorToolTokens) {
      if (Date.parse(entry.expiresAt) <= now) this.connectorToolTokens.delete(id)
    }
    const tokenId = newId('mcptok')
    const expiresAt = new Date(now + 60_000).toISOString()
    this.connectorToolTokens.set(tokenId, {
      connectorId: input.connectorId,
      sessionId: input.sessionId,
      tool: input.tool,
      expiresAt,
    })
    void this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'connector.tool.token',
      targetType: 'connector',
      targetId: input.connectorId,
      sessionId: input.sessionId,
      result: 'allowed',
      evidence: 'strong',
      summary: `签发工具级短期令牌（${input.tool}）`,
      detail: { tokenId, tool: input.tool, expiresAt },
    })
    return { tokenId, expiresAt }
  }

  /** 消费短期令牌：过期/未知/不匹配一律拒绝（fail-closed）。 */
  consumeConnectorToolToken(tokenId: string, input: { connectorId: string; sessionId: string }): boolean {
    const entry = this.connectorToolTokens.get(tokenId)
    if (entry === undefined) return false
    this.connectorToolTokens.delete(tokenId)
    if (Date.parse(entry.expiresAt) <= this.clock()) return false
    return entry.connectorId === input.connectorId && entry.sessionId === input.sessionId
  }

  private connectorToolTokens = new Map<
    string,
    { connectorId: string; sessionId: string; tool: string; expiresAt: string }
  >()

  private connectorView(connector: McpConnector): ConnectorView {
    return {
      ...connector,
      toolCount: connector.tools.filter((tool) => tool.enabled).length,
      connected: this.connectorConnected(connector),
      authorizedMemberCount: connector.visibility.allMembers
        ? this.store.state.members.filter((member) => member.status === 'active').length
        : connector.visibility.memberIds.length,
    }
  }

  private memberConnectorView(connector: McpConnector, memberId: string | null): MemberConnectorView {
    return {
      id: connector.id,
      name: connector.name,
      transport: connector.transport,
      status: connector.status,
      toolCount: connector.tools.filter((tool) => tool.enabled).length,
      tools: connector.tools
        .filter((tool) => tool.enabled)
        .map((tool) => ({ name: tool.name, title: tool.rawName, description: tool.description })),
      credentialSet: connector.credentialRef !== null,
      lastProbeAt: connector.lastProbeAt,
      authorized: memberId !== null && this.isConnectorAuthorized(connector, memberId),
      disconnectedByMember: memberId !== null && connector.revokedMemberIds.includes(memberId),
    }
  }

  private connectorConnected(connector: McpConnector): boolean {
    if (connector.status !== 'connected') return false
    const live = this.options.mcp?.status(connector.id)
    return live === undefined || live === 'connected'
  }

  private isConnectorAuthorized(connector: McpConnector, memberId: string): boolean {
    if (connector.revokedMemberIds.includes(memberId)) return false
    if (connector.visibility.allMembers) return true
    if (connector.visibility.memberIds.includes(memberId)) return true
    // 团队授权：成员 id 形如 `team:<teamId>` 的会话身份或显式团队成员名单（当前无团队实体，保留契约）。
    return connector.visibility.teamIds.some((teamId) => memberId === `team:${teamId}`)
  }

  /** 工具名反查连接器：`mcp__<serverName>__<raw>` 前缀唯一。 */
  private connectorForTool(tool: string): McpConnector | undefined {
    if (!tool.startsWith('mcp__')) return undefined
    return this.store.state.connectors.find((connector) => tool.startsWith(`mcp__${connector.serverName}__`))
  }

  private requireConnector(connectorId: string): McpConnector {
    const connector = this.store.state.connectors.find((item) => item.id === connectorId)
    if (connector === undefined) throw new PobuddyError('CONNECTOR_NOT_FOUND', `connector ${connectorId} not found`)
    return connector
  }

  private requireMcpPort(): McpConnectorRuntimePort {
    if (this.options.mcp === undefined) {
      throw new PobuddyError('NOT_IMPLEMENTED', 'MCP runtime is not configured on this deployment')
    }
    return this.options.mcp
  }

  private async portDisconnect(connectorId: string): Promise<void> {
    if (this.options.mcp === undefined) return
    try {
      await this.options.mcp.disconnect(connectorId)
    } catch (error) {
      this.log(`connector.disconnect_failed id=${connectorId} ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private connectorSecretRef(connectorId: string): string {
    return `mcp-connector/${connectorId}`
  }

  private async connectorSpec(connector: McpConnector): Promise<McpRunSpec> {
    let token = ''
    let headers: Record<string, string> = {}
    if (connector.credentialRef !== null) {
      const raw = await this.secrets.get(connector.credentialRef)
      if (raw === undefined) {
        throw new PobuddyError('SECRET_STORE_UNAVAILABLE', `connector ${connector.name} 凭证缺失，请重新录入`)
      }
      const parsed = JSON.parse(raw) as { token?: unknown; headers?: unknown }
      token = typeof parsed.token === 'string' ? parsed.token : ''
      if (parsed.headers !== null && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
        for (const [key, value] of Object.entries(parsed.headers as Record<string, unknown>)) {
          if (typeof value === 'string') headers[key] = value
        }
      }
    }
    const merged: Record<string, string> = { ...headers }
    if (token.length > 0) merged['authorization'] = `Bearer ${token}`
    return {
      connectorId: connector.id,
      serverName: connector.serverName,
      transport: connector.transport,
      command: connector.command,
      args: connector.args,
      cwd: connector.cwd,
      url: connector.url,
      headers: merged,
      env: {},
      toolCallTimeoutMs: connector.toolCallTimeoutMs,
    }
  }

  private normalizeConnectorEndpoint(input: {
    transport: ConnectorTransport
    command?: string | null
    args?: string[]
    cwd?: string | null
    url?: string | null
    headerNames?: string[]
    toolCallTimeoutMs?: number
  }): {
    command: string | null
    args: string[]
    cwd: string | null
    url: string | null
    headerNames: string[]
    toolCallTimeoutMs: number
  } {
    const timeout = input.toolCallTimeoutMs ?? 30_000
    if (!Number.isFinite(timeout) || timeout < 1_000 || timeout > 120_000) {
      throw new PobuddyError('BAD_REQUEST', 'toolCallTimeoutMs must be between 1000 and 120000')
    }
    const headerNames = [...new Set((input.headerNames ?? []).map((name) => name.trim()).filter((name) => name.length > 0))]
    for (const name of headerNames) {
      if (!/^[A-Za-z0-9-]+$/.test(name)) throw new PobuddyError('BAD_REQUEST', `invalid header name ${name}`)
    }
    if (input.transport === 'stdio') {
      const command = (input.command ?? '').trim()
      if (command.length === 0) throw new PobuddyError('BAD_REQUEST', 'command is required for stdio transport')
      if (!this.mcpCommandAllowed(command)) {
        throw new PobuddyError('BAD_REQUEST', `command ${command} is not allowed by deployment policy`, {
          detail: { allowed: 'POBUDDY_MCP_ALLOWED_COMMANDS' },
        })
      }
      const cwd = (input.cwd ?? '').trim()
      if (cwd.length > 0 && !cwd.startsWith('/')) {
        throw new PobuddyError('BAD_REQUEST', 'cwd must be an absolute path')
      }
      return {
        command,
        args: (input.args ?? []).map(String),
        cwd: cwd.length === 0 ? null : cwd,
        url: null,
        headerNames,
        toolCallTimeoutMs: Math.trunc(timeout),
      }
    }
    const url = (input.url ?? '').trim()
    const parsed = URL.parse(url)
    if (parsed === null) throw new PobuddyError('BAD_REQUEST', 'url must be a valid absolute URL')
    const localHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !localHttp) {
      throw new PobuddyError('BAD_REQUEST', 'streamable-http url must use https (http is allowed only for loopback)')
    }
    return {
      command: null,
      args: [],
      cwd: null,
      url: parsed.toString(),
      headerNames,
      toolCallTimeoutMs: Math.trunc(timeout),
    }
  }

  private normalizeConnectorVisibility(input: Partial<ConnectorVisibility> | undefined): ConnectorVisibility {
    const allMembers = input?.allMembers === true
    const memberIds = [...new Set((input?.memberIds ?? []).map(String).filter((id) => id.length > 0))]
    const teamIds = [...new Set((input?.teamIds ?? []).map(String).filter((id) => id.length > 0))]
    for (const memberId of memberIds) {
      const member = this.store.state.members.find((item) => item.id === memberId)
      if (member === undefined) throw new PobuddyError('BAD_REQUEST', `member ${memberId} not found`)
    }
    return { allMembers, memberIds, teamIds }
  }

  private mcpCommandAllowed(command: string): boolean {
    if (this.options.isMcpCommandAllowed !== undefined) return this.options.isMcpCommandAllowed(command)
    const base = command.split('/').pop() ?? command
    return base === 'node' || command === process.execPath
  }

  /** 连接成功 → 登记/启用工具能力；断开/停用 → 全部置 disabled（能力页仍可见）。 */
  private setConnectorCapabilities(
    state: GovernanceSnapshot,
    connector: McpConnector,
    enabled: boolean,
    denyReason: string | null,
  ): void {
    const prefix = `mcp__${connector.serverName}__`
    const version = connector.updatedAt.slice(0, 19)
    for (const tool of connector.tools) {
      if (!tool.name.startsWith(prefix)) continue
      const index = state.capabilities.findIndex((item) => item.name === tool.name)
      const capability: Capability = {
        name: tool.name,
        version,
        trustLevel: 'trusted',
        allowedPools: [],
        allowDesktop: false,
        allowSsh: false,
        defaultPool: null,
        enabled,
        denyReason: enabled ? null : denyReason,
        updatedAt: nowIso(this.clock),
        origin: 'runtime',
      }
      if (index === -1) {
        if (!enabled) continue
        state.capabilities.push(capability)
      } else {
        state.capabilities[index] = capability
      }
    }
  }

  // ── 审批与产物 ────────────────────────────────────────────────────────

  listApprovals(status?: string): Record<string, unknown> {
    const state = this.store.state
    const approvals = state.approvals
      .filter((approval) => status === undefined || status.length === 0 || approval.status === status)
      .sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
      .map((approval) => ({
        ...approval,
        ageSeconds: Math.max(0, Math.round((this.clock() - Date.parse(approval.createdAt)) / 1000)),
        requesterName: this.memberName(approval.requesterId),
        expired: approval.status === 'pending' && Date.parse(approval.expiresAt) <= this.clock(),
      }))
    return {
      approvals,
      policy: state.policies.approval,
      counts: {
        pending: state.approvals.filter((approval) => approval.status === 'pending').length,
        approved: state.approvals.filter((approval) => approval.status === 'approved').length,
        denied: state.approvals.filter((approval) => approval.status === 'denied').length,
        expired: state.approvals.filter((approval) => approval.status === 'expired').length,
      },
    }
  }

  // ── 工具调用运行时（G2/G3）─────────────────────────────────────────────

  /**
   * 工具放置判定（G2）。
   *
   * 运行时调用，不经 RBAC：能力注册表、高合规策略与执行端可用性是唯一依据。
   * 只有 `trusted` 能力有真实执行端；`code`/`device` 明确 fail-closed，避免"台账放行、实际不执行"。
   * 拒绝在这里落审计（内核解析路由时就会调用，早于审批判定）。
   */
  async toolRoute(input: { sessionId: string; tool: string; mode?: 'managed' | 'local' }): Promise<ToolRouteDecision> {
    const state = this.store.state
    const policyVersion = state.policyVersions.length
    const capability = state.capabilities.find((item) => item.name === input.tool)
    const deny = async (code: string, reason: string): Promise<ToolRouteDecision> => {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'tool.route',
        targetType: 'tool',
        targetId: input.tool,
        sessionId: input.sessionId,
        result: 'denied',
        evidence: input.mode === 'local' ? 'weak' : 'strong',
        summary: `工具 ${input.tool} 放置拒绝：${reason}`,
        detail: { code, trustLevel: capability?.trustLevel ?? null },
      })
      return {
        allowed: false,
        placement: 'none',
        trustLevel: capability?.trustLevel ?? null,
        reason,
        code,
        policyVersion,
      }
    }
    if (capability === undefined) {
      return deny('CAPABILITY_NOT_REGISTERED', `能力 ${input.tool} 未注册，fail-closed 拒绝`)
    }
    if (!capability.enabled) {
      return deny('CAPABILITY_DISABLED', capability.denyReason ?? `能力 ${input.tool} 已禁用`)
    }
    if (capability.name === 'skill' && this.store.state.system.featureFlags['skills.execute'] === false) {
      return deny('SKILL_EXECUTION_DISABLED', '技能加载已被全局开关关闭')
    }
    if (input.mode === 'local') {
      return deny('LOCAL_MODE_TOOL_DENIED', 'local 会话不在控制面执行工具（弱审计）')
    }
    const connector = this.connectorForTool(input.tool)
    if (connector !== undefined) {
      // MCP 工具额外要求：连接器启用、真实连接、会话 owner 在授权范围（M3/M5/M6）。
      if (!connector.enabled) {
        return deny('CONNECTOR_DISABLED', connector.lastError ?? `连接器 ${connector.name} 已停用`)
      }
      if (!this.connectorConnected(connector)) {
        return deny(
          'CONNECTOR_NOT_CONNECTED',
          `连接器 ${connector.name} 未连接（${connector.lastError ?? '请管理员重新连接'}）`,
        )
      }
      let owner: string | null = null
      try {
        owner = (await this.options.sessions.readDocument(asSessionId(input.sessionId))).owner
      } catch {
        return deny('CONNECTOR_NOT_AUTHORIZED', '会话不存在，无法确认连接器授权')
      }
      if (!this.isConnectorAuthorized(connector, owner)) {
        return deny(
          'CONNECTOR_NOT_AUTHORIZED',
          `成员 ${owner} 未被授权使用连接器 ${connector.name}，或已主动断开`,
        )
      }
    }
    const annotation = state.annotations[input.sessionId]
    if (annotation?.complianceTier === 'high' && state.policies.routing.highCompliance.forceContainer) {
      return deny('HIGH_COMPLIANCE_PLACEMENT', '高合规会话要求容器执行，当前没有可用的容器执行端')
    }
    if (capability.trustLevel !== 'trusted') {
      return deny('EXEC_UNAVAILABLE', `${capability.trustLevel} 能力的执行端尚未接入（T6）`)
    }
    return {
      allowed: true,
      placement: 'in-process',
      trustLevel: capability.trustLevel,
      reason: '可信能力路由到 InProcessExecHost',
      code: 'OK',
      policyVersion,
    }
  }

  /**
   * 单次工具调用的受理（G3）：放置 → 审批策略 → 一次性授权命中 → 挂起等待（G3a）。
   *
   * 命中已批准且未兑换的审批（同会话、同工具、同参数摘要、未过期）时放行；
   * 否则登记/复用 pending 审批并返回 `approval-required`，由内核经 `waitApprovalDecision`
   * 真正挂起当前 turn 等人工决策（不再要求模型重试同一调用）。
   */
  async authorizeToolCall(input: {
    sessionId: string
    callId: string
    tool: string
    trustLevel: TrustLevel
    placement: string
    paramsSummary: string
    /** 解析后的工具参数；缺省时尝试从 `paramsSummary` 还原（旧调用方兼容）。 */
    args?: JsonObject
  }): Promise<ToolCallDecision> {
    await this.store.refresh().catch(() => undefined)
    let document: SessionDocument
    try {
      document = await this.options.sessions.readDocument(asSessionId(input.sessionId))
    } catch {
      return { decision: 'deny', code: 'SESSION_NOT_FOUND', reason: '会话不存在或已被清理' }
    }
    const evidence: Evidence = document.executionMode === 'local' ? 'weak' : 'strong'
    const paramsDigest = sha256(input.paramsSummary).slice(0, 16)
    // 权限模式 PEP（设计 §5.3）：默认模式下读写只能落在会话工作区内；
    // 该判定先于审批，避免"先挂起再证明越界"的无意义等待。
    const permissionMode = permissionModeOf(document)
    const fence = checkPermissionFence({
      mode: permissionMode,
      tool: input.tool,
      args: input.args ?? parseArgsSummary(input.paramsSummary),
      cwd: document.agent.cwd,
    })
    if (!fence.allowed) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'tool.permission.denied',
        targetType: 'tool',
        targetId: input.tool,
        sessionId: input.sessionId,
        result: 'denied',
        evidence,
        summary: `工具 ${input.tool} 被权限围栏拒绝：${fence.reason}`,
        detail: {
          callId: input.callId,
          mode: permissionMode,
          path: summarizeFencePath(fence.path, document.agent.cwd),
          paramsDigest,
        },
      })
      return { decision: 'deny', code: fence.code, reason: fence.reason }
    }
    const route = await this.toolRoute({ sessionId: input.sessionId, tool: input.tool, mode: document.executionMode })
    if (!route.allowed) return { decision: 'deny', code: route.code, reason: route.reason }

    const policy = this.store.state.policies.approval
    const requiresApproval =
      policy.enabled &&
      (policy.requireFor.includes(input.trustLevel) || matchToolPattern(input.tool, policy.toolPatterns))
    if (!requiresApproval) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'tool.authorize',
        targetType: 'tool',
        targetId: input.tool,
        sessionId: input.sessionId,
        result: 'allowed',
        evidence,
        summary: `工具 ${input.tool} 受理通过（无需审批）`,
        detail: { callId: input.callId, placement: input.placement, paramsDigest },
      })
      return { decision: 'allow' }
    }

    const now = this.clock()
    const approvals = this.store.state.approvals
    const approved = approvals.find(
      (item) =>
        item.sessionId === input.sessionId &&
        item.tool === input.tool &&
        item.paramsDigest === paramsDigest &&
        item.status === 'approved' &&
        (item.redeemedAt ?? null) === null &&
        Date.parse(item.expiresAt) > now,
    )
    if (approved !== undefined) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'tool.authorize',
        targetType: 'tool',
        targetId: input.tool,
        sessionId: input.sessionId,
        result: 'allowed',
        evidence,
        summary: `工具 ${input.tool} 命中已批准审批 ${approved.id}`,
        detail: { callId: input.callId, approvalId: approved.id, paramsDigest },
      })
      return { decision: 'allow', approvalId: approved.id }
    }

    const pending = approvals.find(
      (item) =>
        item.sessionId === input.sessionId &&
        item.tool === input.tool &&
        item.paramsDigest === paramsDigest &&
        item.status === 'pending' &&
        Date.parse(item.expiresAt) > now,
    )
    const reason = `工具 ${input.tool} 需要人工审批`
    if (pending !== undefined) {
      await this.auditEvent({
        actor: systemActor(),
        source: 'pep',
        action: 'tool.authorize',
        targetType: 'tool',
        targetId: input.tool,
        sessionId: input.sessionId,
        result: 'denied',
        evidence,
        summary: `${reason}，已有待审批 ${pending.id}，当前调用挂起等待决策`,
        detail: { callId: input.callId, approvalId: pending.id, paramsDigest, suspended: true },
      })
      return { decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason, approvalId: pending.id }
    }

    const annotation = this.store.state.annotations[input.sessionId]
    const approval: ApprovalRequest = {
      id: newId('apr'),
      sessionId: input.sessionId,
      callId: input.callId,
      tool: input.tool,
      trustLevel: input.trustLevel,
      paramsDigest,
      paramsSummary: truncate(maskLocalPaths(input.paramsSummary), 500),
      requesterId: document.owner,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + policy.timeoutSeconds * 1000).toISOString(),
      decidedAt: null,
      decidedBy: null,
      decisionReason: null,
      resultSummary: null,
      evidence,
      highCompliance: annotation?.complianceTier === 'high',
      executionTarget: input.placement,
      origin: 'runtime',
    }
    await this.store.mutate((state) => {
      state.approvals.push(approval)
    })
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'approval.report',
      targetType: 'approval',
      targetId: approval.id,
      sessionId: input.sessionId,
      result: 'success',
      evidence,
      summary: `工具调用 ${input.tool} 登记审批：pending`,
      detail: { callId: input.callId, tool: input.tool, paramsDigest, requiresApproval: true },
    })
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'tool.authorize',
      targetType: 'tool',
      targetId: input.tool,
      sessionId: input.sessionId,
      result: 'denied',
      evidence,
      summary: `${reason}，已登记审批 ${approval.id}，当前调用挂起等待决策`,
      detail: { callId: input.callId, approvalId: approval.id, paramsDigest, suspended: true },
    })
    return { decision: 'approval-required', code: 'TOOL_APPROVAL_REQUIRED', reason, approvalId: approval.id }
  }

  /**
   * 审批挂起等待（G3a）：内核 `tools/pre-execute` 返回 ask 后调用，直到人工决策/超时/取消。
   *
   * 轮询台账而不是订阅内存事件：file/MySQL 模式下审批可能由另一个控制面实例写入，
   * 只有 `store.refresh()` 能看到；超时以审批自身的 `expiresAt` 为准（fail-closed）。
   */
  async waitApprovalDecision(input: {
    approvalId: string
    signal?: AbortSignal
    pollMs?: number
  }): Promise<ApprovalWaitResult> {
    const approvalId = input.approvalId
    const pollMs = Math.max(25, input.pollMs ?? 250)
    for (;;) {
      if (input.signal?.aborted === true) {
        const reason = '调用已取消，审批请求撤回'
        const approval = await this.readApproval(approvalId)
        if (approval !== undefined) {
          if (approval.status === 'pending') await this.releaseApproval(approval, reason)
          await this.auditApprovalWait(approval, 'denied', `${reason}（${approval.tool}）`)
        }
        return { approvalId, outcome: 'cancelled', reason }
      }
      const approval = await this.readApproval(approvalId)
      if (approval === undefined) {
        return { approvalId, outcome: 'unavailable', reason: '审批记录不存在或已被清理' }
      }
      const expired = Date.parse(approval.expiresAt) <= this.clock()
      if (approval.status === 'approved' && !expired) {
        await this.auditApprovalWait(approval, 'allowed', `审批 ${approvalId} 通过，工具 ${approval.tool} 恢复执行`)
        return { approvalId, outcome: 'approved', reason: approval.decisionReason }
      }
      if (approval.status === 'denied') {
        await this.auditApprovalWait(approval, 'denied', `审批 ${approvalId} 拒绝，工具 ${approval.tool} 不执行`)
        return { approvalId, outcome: 'denied', reason: approval.decisionReason }
      }
      if (approval.status === 'expired' || expired) {
        const status = approval.status === 'pending' ? await this.expireApproval(approval) : approval.status
        if (status === 'approved') {
          await this.auditApprovalWait(approval, 'allowed', `审批 ${approvalId} 超时前通过，工具 ${approval.tool} 恢复执行`)
          return { approvalId, outcome: 'approved', reason: approval.decisionReason }
        }
        await this.auditApprovalWait(approval, 'denied', `审批 ${approvalId} 超时，工具 ${approval.tool} 不执行`)
        return { approvalId, outcome: 'expired', reason: '审批超时，按 fail-closed 拒绝' }
      }
      await waitForPoll(pollMs, input.signal)
    }
  }

  /** 每次轮询都从台账重读：多实例下审批可能由另一个进程写入。 */
  private async readApproval(approvalId: string): Promise<ApprovalRequest | undefined> {
    await this.store.refresh().catch(() => undefined)
    return this.store.state.approvals.find((item) => item.id === approvalId)
  }

  /** 把仍为 pending 的审批落成 expired；返回落库后的真实状态（避免覆盖并发决策）。 */
  private async expireApproval(approval: ApprovalRequest): Promise<ApprovalStatus> {
    const now = new Date(this.clock()).toISOString()
    const status = await this.store.mutate((state) => {
      const index = state.approvals.findIndex((item) => item.id === approval.id)
      const current = index === -1 ? undefined : state.approvals[index]
      if (current === undefined) return 'expired' as ApprovalStatus
      if (current.status !== 'pending') return current.status
      state.approvals[index] = {
        ...current,
        status: 'expired',
        decidedAt: now,
        decidedBy: 'system',
        decisionReason: '审批超时，按 fail-closed 拒绝',
      }
      return 'expired' as ApprovalStatus
    })
    if (status === 'expired') {
      await this.auditEvent({
        actor: systemActor(),
        source: 'system',
        action: 'approval.timeout',
        targetType: 'approval',
        targetId: approval.id,
        sessionId: approval.sessionId,
        result: 'denied',
        evidence: approval.evidence,
        summary: `审批超时未处理，fail-closed 拒绝 ${approval.tool}`,
        detail: { callId: approval.callId, policy: this.store.state.policies.approval.timeoutSeconds, whileWaiting: true },
      })
    }
    return status
  }

  /** 调用取消时撤回 pending 审批，避免队列里留下永远不会执行的待办。 */
  private async releaseApproval(approval: ApprovalRequest, reason: string): Promise<void> {
    const now = new Date(this.clock()).toISOString()
    await this.store.mutate((state) => {
      const index = state.approvals.findIndex((item) => item.id === approval.id)
      const current = index === -1 ? undefined : state.approvals[index]
      if (current === undefined || current.status !== 'pending') return
      state.approvals[index] = {
        ...current,
        status: 'denied',
        decidedAt: now,
        decidedBy: 'system',
        decisionReason: reason,
      }
    })
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'approval.cancelled',
      targetType: 'approval',
      targetId: approval.id,
      sessionId: approval.sessionId,
      result: 'denied',
      evidence: approval.evidence,
      summary: `审批 ${approval.id} 撤回：${reason}`,
      detail: { callId: approval.callId, tool: approval.tool },
    })
  }

  /** 挂起结束时的受理留痕：恢复执行记 allowed，拒绝/超时/撤回记 denied。 */
  private async auditApprovalWait(approval: ApprovalRequest, result: 'allowed' | 'denied', summary: string): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'tool.authorize',
      targetType: 'tool',
      targetId: approval.tool,
      sessionId: approval.sessionId,
      result,
      evidence: approval.evidence,
      summary,
      detail: { callId: approval.callId, approvalId: approval.id, paramsDigest: approval.paramsDigest, suspended: false },
    })
  }

  /**
   * 工具执行结果入账（G3）：写审计，并把命中的一次性审批标记为已兑换。
   */
  async recordToolResult(input: {
    sessionId: string
    callId: string
    tool: string
    paramsSummary: string
    ok: boolean
    summary: string
    errorCode?: string
    durationMs?: number
  }): Promise<void> {
    await this.store.refresh().catch(() => undefined)
    let evidence: Evidence = 'strong'
    try {
      const document = await this.options.sessions.readDocument(asSessionId(input.sessionId))
      evidence = document.executionMode === 'local' ? 'weak' : 'strong'
    } catch {
      evidence = 'weak'
    }
    const paramsDigest = sha256(input.paramsSummary).slice(0, 16)
    if (input.ok) {
      await this.store.mutate((state) => {
        const index = state.approvals.findIndex(
          (item) =>
            item.sessionId === input.sessionId &&
            item.tool === input.tool &&
            item.paramsDigest === paramsDigest &&
            item.status === 'approved' &&
            (item.redeemedAt ?? null) === null,
        )
        const current = index === -1 ? undefined : state.approvals[index]
        if (current !== undefined) {
          state.approvals[index] = { ...current, redeemedAt: new Date(this.clock()).toISOString() }
        }
      })
    }
    await this.auditEvent({
      actor: systemActor(),
      source: 'pep',
      action: 'tool.result',
      targetType: 'tool',
      targetId: input.tool,
      sessionId: input.sessionId,
      result: input.ok ? 'allowed' : 'denied',
      evidence,
      summary: input.ok
        ? `工具 ${input.tool} 执行成功`
        : `工具 ${input.tool} 执行失败${input.errorCode === undefined ? '' : `（${input.errorCode}）`}`,
      detail: {
        callId: input.callId,
        ok: input.ok,
        errorCode: input.errorCode ?? null,
        durationMs: input.durationMs ?? null,
        paramsDigest,
        summary: truncate(maskLocalPaths(input.summary), 300),
      },
    })
  }

  async reportApproval(
    ctx: RequestContext,
    input: {
      sessionId: string
      callId: string
      tool: string
      trustLevel: TrustLevel
      paramsSummary: string
      target?: string
      highCompliance?: boolean
    },
  ): Promise<ApprovalRequest> {
    assertCan(ctx.principal.role, 'approvals:decide')
    if (input.callId.trim().length === 0 || input.tool.trim().length === 0) {
      throw new PobuddyError('BAD_REQUEST', 'callId and tool are required')
    }
    const document = await this.options.sessions.readDocument(asSessionId(input.sessionId))
    const policy = this.store.state.policies.approval
    const requiresApproval =
      policy.enabled &&
      (policy.requireFor.includes(input.trustLevel) || matchToolPattern(input.tool, policy.toolPatterns))
    const now = this.clock()
    const approval: ApprovalRequest = {
      id: newId('apr'),
      sessionId: input.sessionId,
      callId: input.callId,
      tool: input.tool,
      trustLevel: input.trustLevel,
      paramsDigest: sha256(input.paramsSummary).slice(0, 16),
      paramsSummary: truncate(maskLocalPaths(input.paramsSummary), 500),
      requesterId: document.owner,
      status: requiresApproval ? 'pending' : 'approved',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + policy.timeoutSeconds * 1000).toISOString(),
      decidedAt: requiresApproval ? null : new Date(now).toISOString(),
      decidedBy: requiresApproval ? null : 'policy',
      decisionReason: requiresApproval ? null : '策略判定不需要人工审批',
      resultSummary: null,
      evidence: document.executionMode === 'local' ? 'weak' : 'strong',
      highCompliance: input.highCompliance === true,
      executionTarget: input.target ?? null,
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.approvals.push(approval)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'pep',
      action: 'approval.report',
      targetType: 'approval',
      targetId: approval.id,
      sessionId: input.sessionId,
      result: 'success',
      evidence: approval.evidence,
      summary: `工具调用 ${input.tool} 登记审批：${approval.status}`,
      detail: {
        callId: input.callId,
        tool: input.tool,
        paramsDigest: approval.paramsDigest,
        requiresApproval,
        target: input.target ?? null,
      },
    })
    return approval
  }

  async decideApproval(
    ctx: RequestContext,
    approvalId: string,
    input: { decision: 'approve' | 'deny'; reason?: string; resultSummary?: string },
  ): Promise<ApprovalRequest> {
    assertCan(ctx.principal.role, 'approvals:decide')
    const approval = this.store.state.approvals.find((item) => item.id === approvalId)
    if (approval === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `approval ${approvalId} not found`)
    if (approval.status !== 'pending') throw new PobuddyError('ADMIN_CONFLICT', `approval is ${approval.status}`)
    const policy = this.store.state.policies.approval
    const isApprover = policy.approvers.includes(ctx.principal.id)
    const isDelegate = Object.values(policy.delegates).some((delegates) => delegates.includes(ctx.principal.id))
    if (!isApprover && !isDelegate && ctx.principal.role !== 'owner') {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'approval.decide',
        targetType: 'approval',
        targetId: approvalId,
        sessionId: approval.sessionId,
        result: 'denied',
        evidence: 'strong',
        summary: '非指定审批人尝试审批，已拒绝',
        detail: { principal: ctx.principal.id },
      })
      throw new PobuddyError('ADMIN_FORBIDDEN', 'not an approver or delegate for this tool policy')
    }
    const now = this.clock()
    const expired = Date.parse(approval.expiresAt) <= now
    const status: ApprovalStatus = expired ? 'expired' : input.decision === 'approve' ? 'approved' : 'denied'
    const updated = await this.store.mutate((state) => {
      const index = state.approvals.findIndex((item) => item.id === approvalId)
      const current = state.approvals[index]
      if (current === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `approval ${approvalId} not found`)
      const next: ApprovalRequest = {
        ...current,
        status,
        decidedAt: new Date(now).toISOString(),
        decidedBy: ctx.principal.id,
        decisionReason: expired
          ? '审批超时，按 fail-closed 策略拒绝'
          : input.reason ?? (input.decision === 'approve' ? '审批通过' : '审批拒绝'),
        resultSummary:
          input.resultSummary === undefined
            ? current.resultSummary
            : truncate(maskLocalPaths(input.resultSummary), 500),
      }
      state.approvals[index] = next
      return next
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'approval.decide',
      targetType: 'approval',
      targetId: approvalId,
      sessionId: approval.sessionId,
      result: status === 'approved' ? 'allowed' : 'denied',
      evidence: approval.evidence,
      summary: `审批 ${approval.tool}：${status}`,
      detail: {
        callId: approval.callId,
        decision: status,
        reason: updated.decisionReason,
        delegate: isDelegate && !isApprover,
      },
    })
    if (expired) {
      throw new PobuddyError('ADMIN_CONFLICT', 'approval expired; fail-closed deny recorded', {
        detail: { approval: updated },
      })
    }
    return updated
  }

  async sweepApprovals(ctx: RequestContext): Promise<ApprovalSweepResult> {
    assertCan(ctx.principal.role, 'approvals:decide')
    const now = this.clock()
    const expired = await this.store.mutate((state) => {
      const out: ApprovalRequest[] = []
      state.approvals = state.approvals.map((approval) => {
        if (approval.status !== 'pending' || Date.parse(approval.expiresAt) > now) return approval
        const next: ApprovalRequest = {
          ...approval,
          status: 'expired',
          decidedAt: new Date(now).toISOString(),
          decidedBy: 'system',
          decisionReason: '审批超时，按 fail-closed 拒绝',
        }
        out.push(next)
        return next
      })
      return out
    })
    for (const approval of expired) {
      await this.auditEvent({
        actor: { id: 'system', name: 'system', role: 'system' },
        source: 'system',
        action: 'approval.timeout',
        targetType: 'approval',
        targetId: approval.id,
        sessionId: approval.sessionId,
        result: 'denied',
        evidence: approval.evidence,
        summary: `审批超时未处理，fail-closed 拒绝 ${approval.tool}`,
        detail: { callId: approval.callId, policy: this.store.state.policies.approval.timeoutSeconds },
      })
    }
    return { expired: expired.length, approvals: expired }
  }

  async listArtifacts(): Promise<Record<string, unknown>> {
    const state = this.store.state
    const store = await this.artifactStoreView()
    return {
      artifacts: state.artifacts,
      policy: state.artifactPolicy,
      cleanupTasks: state.cleanupTasks.slice(-20),
      counts: {
        available: state.artifacts.filter((artifact) => artifact.status === 'available').length,
        expired: state.artifacts.filter((artifact) => artifact.status === 'expired').length,
        deleted: state.artifacts.filter((artifact) => artifact.status === 'deleted').length,
        bytes: state.artifacts.filter((artifact) => artifact.status === 'available').reduce((sum, artifact) => sum + artifact.size, 0),
      },
      /** Artifact Store 实际占用（含未被台账登记的产物）；未接线时为 null。 */
      store: store.stats,
      /** Store 内最近产物元数据（最新在前）；未接线或端口未提供 list 时为 null。 */
      storeArtifacts: store.artifacts,
      storeError: store.error,
      note: '大产物旁路 Artifact Store，不进 invoke 通道；下载经控制面鉴权代理。',
    }
  }

  /** 读取 Store 实况；未接线或读取失败都不阻断管理台（台账仍可看）。 */
  private async artifactStoreView(): Promise<{
    stats: { count: number; available: number; expired: number; deleted: number; bytes: number } | null
    artifacts: readonly ArtifactStoreRow[] | null
    error: string | null
  }> {
    const port = this.options.artifactStore
    if (port === undefined) return { stats: null, artifacts: null, error: null }
    try {
      const [stats, artifacts] = await Promise.all([
        port.stats(),
        port.list === undefined ? Promise.resolve(null) : port.list(20),
      ])
      return { stats, artifacts, error: null }
    } catch (error) {
      return { stats: null, artifacts: null, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 端侧产物下载票据 TTL（秒）：由治理策略 `artifactPolicy.presignedTtlSeconds`
   * 决定，异常值回落到 300 秒，上限 3600 秒。
   */
  artifactTicketTtlSeconds(): number {
    const ttl = this.store.state.artifactPolicy.presignedTtlSeconds
    if (!Number.isFinite(ttl) || ttl < 30) return 300
    return Math.min(3600, Math.floor(ttl))
  }

  /**
   * 端侧产物下载审计：票据下载与本机会话身份下载都记一条，便于对账
   * 「产物卡点击 → 实际传输字节数」；审计失败不阻断下载（由调用方兜底）。
   */
  async recordArtifactDownload(input: {
    readonly memberId: string
    readonly artifactId: string
    readonly sessionId: string
    readonly bytes: number
    readonly via: 'ticket' | 'session'
  }): Promise<void> {
    const member = this.lookupMember(input.memberId)
    await this.auditEvent({
      actor: { id: input.memberId, name: member?.name ?? input.memberId, role: member?.role ?? 'system' },
      source: 'control-plane',
      action: 'artifact.download',
      targetType: 'artifact',
      targetId: input.artifactId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: input.via === 'ticket' ? 'strong' : 'weak',
      summary: `下载产物 ${input.artifactId}（${input.bytes} bytes，via=${input.via}）`,
      detail: { bytes: input.bytes, via: input.via, sessionId: input.sessionId },
    })
  }

  /** 产物保留期唯一事实来源：治理策略（天）→ 毫秒；控制面在启动与生成时下发。 */
  artifactRetentionMs(): number {
    return Math.max(1, this.store.state.artifactPolicy.retentionDays) * 86_400_000
  }

  /** O2：Office 产物生成审计；只记元数据，不记文档正文。 */
  async recordArtifactCreate(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly kind: string
    readonly pages: number
    readonly bytes: number
    readonly digest: string
    readonly compilerVersion: string
    readonly ms: number
  }): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'control-plane',
      action: 'artifact.create',
      targetType: 'artifact',
      targetId: input.artifactId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `生成 ${input.kind} 产物 ${input.artifactId}（${input.pages} 页 / ${input.bytes} bytes）`,
      detail: {
        artifactId: input.artifactId,
        kind: input.kind,
        pages: input.pages,
        bytes: input.bytes,
        digest: input.digest,
        compilerVersion: input.compilerVersion,
        ms: input.ms,
      },
    })
  }

  /** O2：编译/校验失败审计；issueCodes 只放错误码，不放 Spec 正文。 */
  async recordOfficeRenderFailed(input: {
    readonly sessionId: string
    readonly kind: string
    readonly code: string
    readonly issueCodes: readonly string[]
    readonly specDigest: string
    readonly ms: number
  }): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'control-plane',
      action: 'office.render.failed',
      targetType: 'office',
      targetId: input.specDigest,
      sessionId: input.sessionId,
      result: 'failure',
      evidence: 'strong',
      summary: `Office 生成失败（${input.kind} / ${input.code}）`,
      detail: {
        kind: input.kind,
        code: input.code,
        issueCodes: [...input.issueCodes],
        specDigest: input.specDigest,
        ms: input.ms,
      },
    })
  }

  /** O3a：改稿成功审计；ops 只记数量，不记补丁内容。 */
  async recordOfficeRevise(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly parentId: string | null
    readonly ops: number
    readonly specDigest: string
    readonly ms: number
  }): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'control-plane',
      action: 'office.revise',
      targetType: 'artifact',
      targetId: input.artifactId,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `基于 ${input.parentId ?? 'unknown'} 改稿生成 ${input.artifactId}`,
      detail: {
        artifactId: input.artifactId,
        parentId: input.parentId,
        ops: input.ops,
        specDigest: input.specDigest,
        ms: input.ms,
      },
    })
  }

  async reportArtifact(    ctx: RequestContext,
    input: { sessionId: string; digest: string; size: number; mime: string; id?: string },
  ): Promise<ArtifactRecord> {
    assertCan(ctx.principal.role, 'artifacts:write')
    await this.options.sessions.readDocument(asSessionId(input.sessionId))
    const now = this.clock()
    const artifact: ArtifactRecord = {
      id: input.id ?? newId('art'),
      sessionId: input.sessionId,
      digest: input.digest,
      size: Math.max(0, Math.floor(input.size)),
      mime: input.mime,
      status: 'available',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.store.state.artifactPolicy.retentionDays * 86_400_000).toISOString(),
      origin: 'api',
    }
    await this.store.mutate((state) => {
      state.artifacts.push(artifact)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'artifact.report',
      targetType: 'artifact',
      targetId: artifact.id,
      sessionId: input.sessionId,
      result: 'success',
      evidence: 'strong',
      summary: `登记产物 ${artifact.id}（${artifact.mime}，${artifact.size} bytes）`,
      detail: { digest: artifact.digest },
    })
    return artifact
  }

  async updateArtifactPolicy(
    ctx: RequestContext,
    patch: Partial<{ retentionDays: number; quotaGiB: number; presignedTtlSeconds: number; authProxy: boolean }>,
  ): Promise<ArtifactPolicy> {
    assertCan(ctx.principal.role, 'artifacts:write')
    if (patch.retentionDays !== undefined && patch.retentionDays < 1) throw new PobuddyError('BAD_REQUEST', 'retentionDays must be >= 1')
    if (patch.presignedTtlSeconds !== undefined && patch.presignedTtlSeconds > 3600) {
      throw new PobuddyError('BAD_REQUEST', 'presignedTtlSeconds must be <= 3600')
    }
    const updated = await this.store.mutate((state) => {
      state.artifactPolicy = { ...state.artifactPolicy, ...patch, updatedAt: nowIso(this.clock) }
      return state.artifactPolicy
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'artifact.policy.update',
      targetType: 'artifact-policy',
      targetId: 'org',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '更新产物保留与令牌策略',
      detail: { patch: toJson(patch) },
    })
    return updated
  }

  async cleanup(ctx: RequestContext, kind: 'artifacts' | 'archived-sessions', dryRun: boolean): Promise<CleanupTask> {
    assertCan(ctx.principal.role, 'artifacts:write')
    const now = this.clock()
    let removed = 0
    let freedBytes = 0
    if (kind === 'artifacts') {
      const result = await this.store.mutate((state) => {
        let count = 0
        let bytes = 0
        state.artifacts = state.artifacts.map((artifact) => {
          if (artifact.status !== 'available' || Date.parse(artifact.expiresAt) > now) return artifact
          count += 1
          bytes += artifact.size
          return dryRun ? artifact : { ...artifact, status: 'deleted' as const }
        })
        return { count, bytes }
      })
      removed = result.count
      freedBytes = result.bytes
    } else {
      const views = await this.buildSessionViews()
      const archived = views.filter((session) => session.status === 'archived')
      removed = archived.length
      freedBytes = 0
    }
    // 台账标记删除后同步回收 Store 对象（O4）：演练不动 Store，失败不阻断台账清理但要留痕。
    let storeRemoved: number | null = null
    let storeFreedBytes: number | null = null
    let storeError: string | null = null
    if (kind === 'artifacts' && !dryRun && this.options.artifactStore !== undefined) {
      try {
        const purged = await this.options.artifactStore.purgeExpired()
        storeRemoved = purged.removed
        storeFreedBytes = purged.bytes
      } catch (error) {
        storeError = error instanceof Error ? error.message : String(error)
      }
    }
    const task: CleanupTask = {
      id: newId('clean'),
      kind,
      dryRun,
      removed,
      freedBytes,
      createdAt: new Date(now).toISOString(),
      actor: ctx.principal.id,
      ...(storeRemoved === null ? {} : { storeRemoved }),
      ...(storeFreedBytes === null ? {} : { storeFreedBytes }),
    }
    await this.store.mutate((state) => {
      state.cleanupTasks.push(task)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'cleanup.run',
      targetType: 'cleanup',
      targetId: task.id,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `${dryRun ? '演练' : '执行'}清理 ${kind}：${removed} 项`,
      detail: {
        kind,
        dryRun,
        freedBytes,
        ...(storeRemoved === null ? {} : { storeRemoved, storeFreedBytes }),
        ...(storeError === null ? {} : { storeError }),
        note: kind === 'archived-sessions' ? '归档会话只统计不删除（提交线不可变）' : null,
      },
    })
    return task
  }

  // ── 系统与运维 ────────────────────────────────────────────────────────

  system(): Record<string, unknown> {
    const state = this.store.state
    return {
      state: state.system,
      khs: {
        instanceId: `cp-${process.pid}`,
        activeSessions: this.options.kernel?.activeCount ?? 0,
        maxActiveSessions: this.options.kernel?.maxActiveSessions ?? 0,
        shards: 1,
        evictions: '由 kernel host 内部 LRU 处理（逐出无损）',
        takeovers: this.store.allAudit().filter((event) => event.action.includes('takeover')).length,
        note: '单实例直通；分片与跨实例接管属阶段 1/T3。',
      },
      contractTests: state.contractTests,
      settings: state.system,
      dshVersion: state.system.dshVersion,
      boundary: ADMIN_BOUNDARIES,
      degradedEffect:
        state.system.degraded === 'read-only'
          ? '新建会话与提交输入被拒绝（ADMIN_READ_ONLY），attach 写操作同样失败。'
          : state.system.degraded === 'degraded'
            ? '允许写入但标记降级，队列上限与审批仍生效。'
            : '正常。',
    }
  }

  async updateSystemState(
    ctx: RequestContext,
    degraded: SystemState['degraded'],
  ): Promise<SystemState> {
    assertCan(ctx.principal.role, 'system:write')
    if (degraded !== 'normal' && degraded !== 'read-only' && degraded !== 'degraded') {
      throw new PobuddyError('BAD_REQUEST', 'invalid degraded state')
    }
    const before = this.store.state.system.degraded
    const updated = await this.store.mutate((state) => {
      state.system = { ...state.system, degraded, updatedAt: nowIso(this.clock) }
      return state.system
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'system.degraded',
      targetType: 'system',
      targetId: 'control-plane',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `控制面降级状态 ${before} → ${degraded}`,
      detail: { before, after: degraded },
    })
    return updated
  }

  async updateSettings(
    ctx: RequestContext,
    patch: Partial<{
      auditRetentionDays: number
      workerBudgetCents: number
      sessionQueueLimit: number
      reconciliationThresholdPct: number
      featureFlags: Record<string, boolean>
      notificationTemplates: Record<string, string>
    }>,
  ): Promise<SystemState> {
    assertCan(ctx.principal.role, 'system:write')
    if (patch.auditRetentionDays !== undefined && patch.auditRetentionDays < 7) {
      throw new PobuddyError('BAD_REQUEST', 'auditRetentionDays must be >= 7')
    }
    if (patch.sessionQueueLimit !== undefined && patch.sessionQueueLimit < 1) {
      throw new PobuddyError('BAD_REQUEST', 'sessionQueueLimit must be >= 1')
    }
    if (patch.reconciliationThresholdPct !== undefined && (patch.reconciliationThresholdPct < 0 || patch.reconciliationThresholdPct > 100)) {
      throw new PobuddyError('BAD_REQUEST', 'reconciliationThresholdPct must be 0-100')
    }
    const updated = await this.store.mutate((state) => {
      state.system = {
        ...state.system,
        ...patch,
        featureFlags: { ...state.system.featureFlags, ...(patch.featureFlags ?? {}) },
        notificationTemplates: { ...state.system.notificationTemplates, ...(patch.notificationTemplates ?? {}) },
        updatedAt: nowIso(this.clock),
      }
      return state.system
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'system.settings.update',
      targetType: 'system',
      targetId: 'settings',
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '更新系统设置',
      detail: { patch: toJson(patch) },
    })
    return updated
  }

  async createContractTest(
    ctx: RequestContext,
    input: { candidateVersion: string; checks: { name: string; ok: boolean; detail: string }[] },
  ): Promise<Record<string, unknown>> {
    assertCan(ctx.principal.role, 'system:contracts')
    if (input.candidateVersion.trim().length === 0) throw new PobuddyError('BAD_REQUEST', 'candidateVersion is required')
    if (input.checks.length === 0) throw new PobuddyError('BAD_REQUEST', 'checks are required')
    const status = input.checks.every((check) => check.ok) ? 'passed' : 'failed'
    const now = nowIso(this.clock)
    const record = {
      id: newId('ct'),
      dshVersion: this.store.state.system.dshVersion,
      candidateVersion: input.candidateVersion.trim(),
      status: status as 'passed' | 'failed',
      checks: input.checks,
      startedAt: now,
      finishedAt: now,
      upgradedAt: null,
      origin: 'api' as const,
    }
    await this.store.mutate((state) => {
      state.contractTests.push(record)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'contract.test',
      targetType: 'contract-test',
      targetId: record.id,
      sessionId: null,
      result: status === 'passed' ? 'success' : 'failure',
      evidence: 'strong',
      summary: `契约测试 ${record.candidateVersion}：${status}`,
      detail: { checks: toJson(record.checks) },
    })
    return record
  }

  async upgradeDsh(ctx: RequestContext, contractId: string): Promise<SystemState> {
    assertCan(ctx.principal.role, 'system:contracts')
    const test = this.store.state.contractTests.find((item) => item.id === contractId)
    if (test === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `contract test ${contractId} not found`)
    if (test.status !== 'passed') {
      await this.auditEvent({
        actor: actorOf(ctx),
        source: 'admin-api',
        action: 'system.upgrade',
        targetType: 'contract-test',
        targetId: contractId,
        sessionId: null,
        result: 'denied',
        evidence: 'strong',
        summary: `拒绝升级 ${test.candidateVersion}：契约测试 ${test.status}`,
        detail: { checks: toJson(test.checks) },
      })
      throw new PobuddyError('ADMIN_CONFLICT', `contract test is ${test.status}; upgrade blocked`)
    }
    const updated = await this.store.mutate((state) => {
      state.system = { ...state.system, dshVersion: test.candidateVersion, updatedAt: nowIso(this.clock) }
      state.contractTests = state.contractTests.map((item) =>
        item.id === contractId ? { ...item, upgradedAt: nowIso(this.clock) } : item,
      )
      return state.system
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'system.upgrade',
      targetType: 'contract-test',
      targetId: contractId,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `DSH 升级到 ${test.candidateVersion}`,
      detail: { previous: test.dshVersion },
    })
    return updated
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private async buildSessionViews(only?: readonly SessionSummary[]): Promise<SessionView[]> {
    const state = this.store.state
    const summaries = only ?? (await this.options.sessions.listSessions())
    return Promise.all(
      summaries.map(async (summary) => {
        const id = summary.sessionId
        const annotation = state.annotations[id] ?? defaultAnnotation(id, nowIso(this.clock))
        const tasks = await this.options.sessions.scanPendingTasks(id)
        const lease = this.options.sessions.currentLease?.(id) ?? null
        const shares = state.shares.filter((share) => share.sessionId === id && share.revokedAt === null)
        const mounts = state.mounts.filter((mount) => mount.sessionId === id)
        const waiting = deriveWaiting(tasks, state)
        const mode = summary.document.executionMode
        const auditGrade: Evidence =
          annotation.auditGradeOverride ?? (mode === 'local' ? 'weak' : 'strong')
        return {
          sessionId: id,
          owner: summary.document.owner,
          ownerName: this.memberName(summary.document.owner),
          model: summary.document.agent.model,
          mode,
          status: summary.document.status,
          auditGrade,
          auditGradeLabel:
            mode === 'local'
              ? '弱投影（不可信）'
              : auditGrade === 'strong'
                ? '强审计'
                : '弱证据',
          complianceTier: annotation.complianceTier,
          tags: annotation.tags,
          headSeq: summary.headSeq,
          createdAt: summary.document.createdAt,
          updatedAt: summary.document.updatedAt,
          usage: summary.document.usage,
          executionLocation: mode === 'local' ? 'local-device' : 'managed-kernel',
          waiting,
          pendingTasks: {
            total: tasks.length,
            generation: tasks.filter((task) => task.kind === 'generation').length,
            tool: tasks.filter((task) => task.kind === 'tool').length,
          },
          lease:
            lease === null
              ? null
              : {
                  owner: lease.owner,
                  epoch: lease.epoch,
                  expiresAt: lease.expiresAt,
                  active: lease.expiresAt > this.clock(),
                },
          readonlyShares: shares.length,
          mounts: mounts.length,
        }
      }),
    )
  }

  private memberView(member: Member): Record<string, unknown> {
    return {
      id: member.id,
      name: member.name,
      email: member.email,
      role: member.role,
      status: member.status,
      origin: member.origin,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      lastLoginAt: member.lastLoginAt,
      hasToken: member.tokenHash !== null,
      tokenHint: member.tokenHint,
    }
  }

  private workerView(worker: WorkerRecord): WorkerView {
    return {
      ...worker,
      canAccept: worker.status === 'online' && worker.contractStatus === 'passed' && !worker.kernelLoaded,
      contractNote:
        worker.kernelLoaded
          ? '加载了 kernel 包，禁止接单'
          : worker.contractStatus !== 'passed'
            ? `契约测试 ${worker.contractStatus}，禁止接单`
            : worker.status === 'draining'
              ? 'drain 中，不再接新单'
              : '可接单',
    }
  }

  private annotation(sessionId: string): ReturnType<typeof defaultAnnotation> {
    return this.store.state.annotations[sessionId] ?? defaultAnnotation(sessionId, nowIso(this.clock))
  }

  private async sessionMode(sessionId: string): Promise<'managed' | 'local'> {
    const document = await this.options.sessions.readDocument(asSessionId(sessionId))
    return document.executionMode
  }

  private memberName(memberId: string): string {
    const member = this.store.state.members.find((item) => item.id === memberId)
    return member?.name ?? memberId
  }

  private resourceName(resourceId: string): string {
    return this.store.state.resources.find((item) => item.id === resourceId)?.name ?? resourceId
  }

  private requireMember(memberId: string): Member {
    const member = this.store.state.members.find((item) => item.id === memberId)
    if (member === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `member ${memberId} not found`)
    return member
  }

  private assertEgressHosts(hosts: readonly string[]): void {
    for (const host of hosts) {
      const trimmed = host.trim()
      if (trimmed.length === 0) throw new PobuddyError('BAD_REQUEST', 'egress allowlist contains empty host')
      if (trimmed.includes('/') || trimmed.includes(' ')) {
        throw new PobuddyError('BAD_REQUEST', `egress host ${trimmed} must be a hostname, not a URL`)
      }
      if (isPrivateHost(trimmed)) {
        throw new PobuddyError('ADMIN_POLICY_DENIED', `private host ${trimmed} cannot be allowlisted for egress`)
      }
    }
  }

  private async commitPolicy(
    ctx: RequestContext,
    mutate: (bundle: PolicyBundle) => PolicyBundle,
    message: string,
    detailExtra?: string,
  ): Promise<void> {
    assertCan(ctx.principal.role, 'policies:write')
    const bundle = mutate(structuredClone(this.store.state.policies))
    const version = this.store.state.policyVersions.length + 1
    const record = {
      version,
      checksum: checksum(bundle),
      message,
      createdAt: nowIso(this.clock),
      createdBy: ctx.principal.id,
      bundle,
    }
    await this.store.mutate((state) => {
      state.policies = bundle
      state.policyVersions.push(record)
    })
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'policy.update',
      targetType: 'policy-version',
      targetId: `v${version}`,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: `${message}（策略版本 v${version}）`,
      detail: { checksum: record.checksum, extra: detailExtra ?? null },
    })
  }

  private async auditRoute(
    ctx: RequestContext,
    capability: string,
    routeContext: RouteContext,
    decision: RouteDecision,
  ): Promise<void> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action: 'route.simulate',
      targetType: 'capability',
      targetId: capability,
      sessionId: null,
      result: decision.allowed ? 'allowed' : 'denied',
      evidence: 'strong',
      summary: `路由模拟 ${capability}：${decision.allowed ? '允许' : '拒绝'}（${decision.reason}）`,
      detail: {
        context: {
          mode: routeContext.mode,
          complianceTier: routeContext.complianceTier,
          pool: routeContext.pool ?? null,
          desktop: routeContext.desktop ?? null,
        },
        target: toJson(decision.target),
        checks: toJson(decision.decisions),
      },
    })
  }

  private async auditSession(
    ctx: RequestContext,
    action: string,
    sessionId: string,
    mode: 'managed' | 'local',
    summary: string,
    detail: Record<string, JsonValue> | null,
  ): Promise<void> {
    await this.auditEvent({
      actor: actorOf(ctx),
      source: 'admin-api',
      action,
      targetType: 'session',
      targetId: sessionId,
      sessionId,
      result: 'success',
      evidence: mode === 'local' ? 'weak' : 'strong',
      summary: mode === 'local' ? `${summary}（local 会话，弱证据）` : summary,
      detail: detail === null ? null : { mode, ...detail },
    })
  }

  /** 模型拒绝事件：成员、模型、原因三要素必须留痕（管理端 §6.12）。 */
  private async auditModelDenied(
    input: { sessionId?: string; owner?: string; model: string },
    reason: string,
    detail: Record<string, JsonValue>,
  ): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'control-plane',
      action: 'model.select.denied',
      targetType: 'model',
      targetId: input.model,
      sessionId: input.sessionId ?? null,
      result: 'denied',
      evidence: 'strong',
      summary: `拒绝使用模型 ${input.model}：${reason}`,
      detail: { owner: input.owner ?? null, reason, ...detail },
    })
  }

  /**
   * 保存模型时尝试用 GET /models 校验 API 模型 ID；上游不提供列表或不可达时 fail-open，
   * 但在审计里标记未校验并给出「填 id 而非展示名」的提示。
   */
  private async assertUpstreamModelId(
    providerId: string,
    modelId: string,
    displayName?: string,
  ): Promise<{ readonly verified: boolean; readonly hint?: string }> {
    const hint =
      displayName !== undefined && looksLikeDisplayName(modelId, displayName)
        ? '模型 ID 与展示名过于接近，请确认它取自上游 GET /models 的 id 而非展示名 name'
        : undefined
    const withHint = (verified: boolean): { readonly verified: boolean; readonly hint?: string } =>
      hint === undefined ? { verified } : { verified, hint }
    if (!this.validateModelIds) return withHint(false)
    const provider = this.store.state.providers.find((item) => item.id === providerId)
    if (provider === undefined || provider.baseUrl.trim().length === 0 || !provider.hasApiKey) {
      return withHint(false)
    }
    const apiKey = await this.secrets.get(secretRef(provider.id))
    if (apiKey === undefined) return withHint(false)
    const timeoutMs = Math.min(provider.timeoutMs, 3_000)
    let supported: readonly string[] | null = null
    try {
      const response = await this.fetchImpl(`${provider.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok) supported = parseUpstreamModelIds(await response.json().catch(() => null))
    } catch {
      // 上游不提供 /models、超时或不可达时不阻断配置。
    }
    if (supported === null) return withHint(false)
    if (supported.includes(modelId)) return withHint(true)
    throw new PobuddyError('BAD_REQUEST', upstreamModelIdHint([modelId], supported), {
      detail: { modelId, providerId, supportedModels: [...supported] },
    })
  }

  /** Provider 就绪判断：停用、未录地址、未配密钥都算未就绪。 */
  private providerReadiness(
    state: GovernanceSnapshot,
    providerId: string,
  ): { readonly ready: boolean; readonly reason: string } {
    const provider = state.providers.find((item) => item.id === providerId)
    if (provider === undefined) return { ready: false, reason: 'Provider 不存在' }
    if (provider.status !== 'enabled') return { ready: false, reason: 'Provider 已停用' }
    if (provider.baseUrl.trim().length === 0) return { ready: false, reason: '未录入接入地址' }
    if (!provider.hasApiKey) return { ready: false, reason: '未配置密钥' }
    return { ready: true, reason: '就绪' }
  }

  private async auditSystemDenied(
    action: string,
    summary: string,
    detail: Record<string, JsonValue>,
  ): Promise<void> {
    await this.auditEvent({
      actor: systemActor(),
      source: 'control-plane',
      action,
      targetType: 'session',
      targetId: null,
      sessionId: typeof detail['sessionId'] === 'string' ? detail['sessionId'] : null,
      result: 'denied',
      evidence: 'strong',
      summary,
      detail,
    })
  }

  private async auditEvent(input: {
    actor: { id: string; name: string; role: AdminRole | 'system' }
    source: 'admin-api' | 'control-plane' | 'pep' | 'egress' | 'system'
    action: string
    targetType: string
    targetId: string | null
    sessionId: string | null
    result: 'success' | 'failure' | 'allowed' | 'denied'
    evidence: Evidence
    summary: string
    detail: Record<string, JsonValue> | null
  }): Promise<void> {
    const event = {
      id: newId('aud'),
      at: nowIso(this.clock),
      actor: input.actor,
      source: input.source,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      sessionId: input.sessionId,
      result: input.result,
      evidence: input.evidence,
      summary: input.summary,
      detail: input.detail === null ? null : toJson(input.detail),
      requestId: null,
    }
    await this.store.audit(event)
    this.log(`audit.${event.action} actor=${event.actor.id} result=${event.result}`)
  }
}

export interface SessionView {
  sessionId: string
  owner: string
  ownerName: string
  model: string
  mode: 'managed' | 'local'
  status: SessionDocument['status']
  auditGrade: Evidence
  auditGradeLabel: string
  complianceTier: 'standard' | 'high'
  tags: readonly string[]
  headSeq: number
  createdAt: string
  updatedAt: string
  usage: SessionDocument['usage']
  executionLocation: 'managed-kernel' | 'local-device'
  waiting: { waiting: boolean; reason: string; targetPool: string | null } | null
  pendingTasks: { total: number; generation: number; tool: number }
  lease: { owner: string; epoch: number; expiresAt: number; active: boolean } | null
  readonlyShares: number
  mounts: number
}

function defaultAnnotation(sessionId: string, now: string): {
  sessionId: string
  complianceTier: 'standard' | 'high'
  tags: readonly string[]
  auditGradeOverride: Evidence | null
  shareTokenGeneration: number
  updatedAt: string
} {
  return {
    sessionId,
    complianceTier: 'standard',
    tags: [],
    auditGradeOverride: null,
    shareTokenGeneration: 0,
    updatedAt: now,
  }
}

function deriveWaiting(
  tasks: readonly TaskRecord[],
  state: GovernanceSnapshot,
): { waiting: boolean; reason: string; targetPool: string | null } | null {
  const toolTasks = tasks.filter((task) => task.kind === 'tool')
  if (toolTasks.length === 0) return null
  for (const task of toolTasks) {
    const tool = task.tool
    if (tool === undefined) continue
    const capability = state.capabilities.find((item) => item.name === tool)
    if (capability === undefined) {
      return { waiting: true, reason: `能力 ${tool} 未注册（fail-closed）`, targetPool: null }
    }
    if (!capability.enabled) {
      return { waiting: true, reason: capability.denyReason ?? `能力 ${tool} 已禁用`, targetPool: capability.defaultPool }
    }
    if (capability.trustLevel !== 'device') continue
    const poolId = capability.defaultPool
    const eligible = state.workers.filter(
      (worker) =>
        worker.poolId === poolId &&
        worker.status === 'online' &&
        worker.contractStatus === 'passed' &&
        !worker.kernelLoaded &&
        worker.used < worker.capacity &&
        capabilityMatchesWorker(capability.name, worker),
    )
    if (eligible.length === 0) {
      return { waiting: true, reason: `没有满足放置标签与契约的在线 worker`, targetPool: poolId }
    }
  }
  return null
}

function capabilityMatchesWorker(capability: string, worker: WorkerRecord): boolean {
  return worker.capabilities.some(
    (item) => item === capability || (item.endsWith('*') && capability.startsWith(item.slice(0, -1))),
  )
}

function projectEntry(entry: Entry): Record<string, unknown> {
  const data = entry.data as Record<string, unknown>
  const base = { seq: entry.seq, type: entry.type, at: entry.at }
  switch (entry.type) {
    case 'user.message':
    case 'assistant.message':
      return {
        ...base,
        role: String(data['role'] ?? 'unknown'),
        text: truncate(maskLocalPaths(String(data['text'] ?? '')), 2_000),
        toolCalls: Array.isArray(data['toolCalls'])
          ? (data['toolCalls'] as Record<string, unknown>[]).map((call) => ({
              callId: String(call['callId'] ?? ''),
              tool: String(call['tool'] ?? ''),
            }))
          : [],
      }
    case 'tool.result':
      return {
        ...base,
        tool: String(data['tool'] ?? ''),
        callId: String(data['callId'] ?? ''),
        ok: data['ok'] === true,
        errorCode: data['errorCode'] === undefined ? null : String(data['errorCode']),
        summary: truncate(maskLocalPaths(String(data['summary'] ?? '')), 500),
        artifactRefs: Array.isArray(data['artifactRefs'])
          ? (data['artifactRefs'] as Record<string, unknown>[]).map((ref) => ({
              id: String(ref['id'] ?? ''),
              size: Number(ref['size'] ?? 0),
              mime: String(ref['mime'] ?? ''),
            }))
          : [],
      }
    case 'session.reset':
      return { ...base, reason: data['reason'] === undefined ? null : maskLocalPaths(String(data['reason'])) }
    case 'session.handoff':
      return {
        ...base,
        from: String(data['from'] ?? ''),
        to: String(data['to'] ?? ''),
        summary: truncate(maskLocalPaths(String(data['summary'] ?? '')), 500),
      }
    case 'system.notice':
      return {
        ...base,
        level: String(data['level'] ?? 'info'),
        text: truncate(maskLocalPaths(String(data['text'] ?? '')), 500),
      }
    default:
      return { ...base, text: '[未知条目类型，已省略原始 payload]' }
  }
}

function auditQueryFromFilters(filters: Record<string, string>): AuditQuery {
  return {
    ...(filters['source'] === undefined ? {} : { source: filters['source'] }),
    ...(filters['actor'] === undefined ? {} : { actor: filters['actor'] }),
    ...(filters['action'] === undefined ? {} : { action: filters['action'] }),
    ...(filters['target'] === undefined ? {} : { target: filters['target'] }),
    ...(filters['sessionId'] === undefined ? {} : { sessionId: filters['sessionId'] }),
    ...(filters['result'] === undefined ? {} : { result: filters['result'] }),
    ...(filters['evidence'] === undefined ? {} : { evidence: filters['evidence'] }),
    ...(filters['from'] === undefined ? {} : { from: filters['from'] }),
    ...(filters['to'] === undefined ? {} : { to: filters['to'] }),
  }
}

function actorOf(ctx: RequestContext): { id: string; name: string; role: AdminRole | 'system' } {
  return { id: ctx.principal.id, name: ctx.principal.name, role: ctx.principal.role }
}

function systemActor(): { id: string; name: string; role: 'system' } {
  return { id: 'system', name: 'system', role: 'system' }
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

function isRole(value: string): value is AdminRole {
  return value === 'owner' || value === 'admin' || value === 'member' || value === 'viewer'
}

function isTrustLevel(value: string): value is TrustLevel {
  return value === 'trusted' || value === 'code' || value === 'device'
}

function isWorkerKind(value: string): value is WorkerRecord['kind'] {
  return value === 'desktop' || value === 'headless' || value === 'ssh' || value === 'container'
}

function normalizeFairness(value: string | undefined): WorkerPool['fairness'] {
  return value === 'priority-fifo' || value === 'fifo' ? value : 'quota-first'
}

function positive(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new PobuddyError('BAD_REQUEST', `${field} must be positive`)
  return Math.floor(value)
}

function clampInteger(value: number, min: number, max: number, field: string): number {
  if (!Number.isFinite(value)) throw new PobuddyError('BAD_REQUEST', `${field} must be a number`)
  const rounded = Math.floor(value)
  if (rounded < min || rounded > max) {
    throw new PobuddyError('BAD_REQUEST', `${field} must be between ${min} and ${max}`)
  }
  return rounded
}

/** 可见性判定：全员可见，或成员在授权名单内（匿名只在全员可见时可用）。 */
function isModelVisible(model: ModelEntry, memberId: string | undefined): boolean {
  if (model.visibility.allMembers) return true
  if (memberId === undefined || memberId.length === 0) return false
  return model.visibility.memberIds.includes(memberId)
}

function secretRef(providerId: string): string {
  return `provider:${providerId}`
}

/**
 * 接入地址规范化：只允许 https；回环地址允许 http（本地推理场景）。
 * 拒绝带账号密码、查询参数或片段的地址，避免把凭证塞进 URL。
 */
function normalizeBaseUrl(raw: string): string {
  const value = raw.trim()
  if (value.length === 0) throw new PobuddyError('BAD_REQUEST', 'baseUrl is required')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new PobuddyError('BAD_REQUEST', 'baseUrl is not a valid URL')
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new PobuddyError('BAD_REQUEST', 'baseUrl must use https (http is only allowed for loopback)')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new PobuddyError('BAD_REQUEST', 'baseUrl must not contain credentials')
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new PobuddyError('BAD_REQUEST', 'baseUrl must not contain query or fragment')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path === '/' ? '' : path}`
}

/** 审计里只记录主机名，不记录完整地址。 */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return ''
  }
}

/**
 * 上游模型 ID 规范化：允许常见厂商写法（字母数字与 `._:@/+-`），不允许空白与控制字符。
 * 缺省时由调用方回退为目录 ID；显式传空值或非法字符直接拒绝。
 */
function normalizeUpstreamModelId(raw: string): string {
  const value = raw.trim()
  if (value.length === 0) throw new PobuddyError('BAD_REQUEST', 'modelId is required')
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/.test(value)) {
    throw new PobuddyError('BAD_REQUEST', 'modelId may only contain letters, digits and ._:@/+- (max 128)')
  }
  return value
}

/** 解析 OpenAI 兼容 GET /models 响应中的模型 ID；空列表或不可解析返回 null（不阻断配置）。 */
function parseUpstreamModelIds(payload: unknown): readonly string[] | null {
  if (payload === null || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const list = Array.isArray(payload) ? payload : (record['data'] ?? record['models'])
  if (!Array.isArray(list)) return null
  const ids = list
    .map((item): string => {
      if (typeof item === 'string') return item.trim()
      if (item !== null && typeof item === 'object') {
        const id = (item as Record<string, unknown>)['id']
        return typeof id === 'string' ? id.trim() : ''
      }
      return ''
    })
    .filter((id) => id.length > 0)
  return ids.length > 0 ? [...new Set(ids)] : null
}

/** 上游模型 ID 不匹配时的可操作提示（列出 /models 支持的 ID，区分 id 与展示名 name）。 */
function upstreamModelIdHint(invalid: readonly string[], supported: readonly string[]): string {
  const preview = supported.slice(0, 20).join(', ')
  const more = supported.length > 20 ? ' …' : ''
  return `上游不支持已配置的模型 ID：${invalid.slice(0, 10).join(', ')}；可用 ID（GET /models 的 id，而非展示名 name）：${preview}${more}`
}

/** 粗粒度识别「把展示名当成 API 模型 ID」的写法，仅做审计提示，不阻断保存。 */
function looksLikeDisplayName(modelId: string, displayName: string): boolean {
  const normalize = (value: string): string => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
  const name = normalize(displayName)
  return name.length > 0 && normalize(modelId) === name
}

function assertRegex(pattern: string): void {
  try {
    new RegExp(pattern)
  } catch {
    throw new PobuddyError('BAD_REQUEST', `invalid regular expression: ${pattern}`)
  }
}

function lastEgressTarget(events: readonly { targetId: string | null }[]): string | null {
  for (const event of events) if (event.targetId !== null) return event.targetId
  return null
}

/** 可被取消信号提前唤醒的等待：abort 后立即返回，由调用方决定取消语义。 */
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

const SKILL_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** 专家技术名：小写字母/数字/连字符，2–32 字符。 */
const EXPERT_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/

/** 角色等级（权限模式的最小角色判定）：数值越大权限越高。 */
const ROLE_RANK: Readonly<Record<AdminRole, number>> = { viewer: 0, member: 1, admin: 2, owner: 3 }

function normalizeExpertName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32)
  if (slug.length >= 2) return slug
  return `expert-${randomToken().slice(3, 9).toLowerCase()}`
}

function deriveExpertName(displayName: string): string {
  return normalizeExpertName(displayName)
}

/**
 * 旧调用方只给 `paramsSummary`：能解析成 JSON 对象时仍参与权限围栏，
 * 截断或非 JSON 摘要按空参数处理（内核已改为直接透传参数对象）。
 */
function parseArgsSummary(summary: string): JsonObject {
  const text = summary.trim()
  if (!text.startsWith('{')) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as JsonObject
  } catch {
    return {}
  }
}

function normalizeExpertVersion(raw: string): string {
  const value = raw.trim()
  if (!SKILL_VERSION.test(value)) {
    throw new PobuddyError('BAD_REQUEST', 'version 必须是 x.y.z 形式（可带预发布后缀）')
  }
  return value
}

/** 下一个发布版本：优先在当前发布版本的最后一段 +1。 */
function nextExpertVersion(profile: AgentProfile): string {
  // 首次发布直接从 1.0.0 起算；之后每次在已发布版本上递增 patch。
  const base = profile.publishedVersion ?? profile.versions.at(-1)?.version
  if (base === undefined) return '1.0.0'
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(base)
  if (match === null) return '1.0.0'
  return `${Number(match[1] ?? 0)}.${Number(match[2] ?? 0)}.${Number(match[3] ?? 0) + 1}`
}

function normalizeExpertVisibility(patch?: Partial<ExpertVisibility>): ExpertVisibility {
  const memberIds = [...new Set((patch?.memberIds ?? []).map(String).map((id) => id.trim()).filter((id) => id.length > 0))]
  const teamIds = [...new Set((patch?.teamIds ?? []).map(String).map((id) => id.trim()).filter((id) => id.length > 0))]
  return { allMembers: patch?.allMembers === true, memberIds, teamIds }
}

function normalizeSortOrder(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 100
  return Math.max(0, Math.min(10_000, Math.trunc(value)))
}

function normalizeTags(tags: readonly string[] | undefined): readonly string[] {
  const out: string[] = []
  for (const tag of tags ?? []) {
    const text = clampText(String(tag), 20, '')
    if (text.length === 0 || out.includes(text)) continue
    out.push(text)
    if (out.length >= 8) break
  }
  return out
}

function normalizeList(value: unknown, max: number, maxLength: number): readonly string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = clampText(item === null || item === undefined ? '' : String(item), maxLength, '')
    if (text.length === 0 || out.includes(text)) continue
    out.push(text)
    if (out.length >= max) break
  }
  return out
}

function clampText(value: string, max: number, fallback: string): string {
  const text = value.trim()
  if (text.length === 0) return fallback
  return text.length <= max ? text : text.slice(0, max)
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 从模型输出中提取第一个 JSON 对象（容忍代码块与前后解释文字）。 */
function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = (fenced?.[1] ?? text).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function encodeExpertCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url')
}

function decodeExpertCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor.trim().length === 0) return 0
  let text: string
  try {
    text = Buffer.from(cursor, 'base64url').toString('utf8')
  } catch {
    throw new PobuddyError('BAD_REQUEST', 'cursor is invalid')
  }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) throw new PobuddyError('BAD_REQUEST', 'cursor is invalid')
  return Math.trunc(value)
}

function normalizeSkillVersion(raw: string): string {
  const value = raw.trim()
  if (!SKILL_VERSION.test(value)) {
    throw new PobuddyError('BAD_REQUEST', 'version 必须是 x.y.z 形式（可带预发布后缀）')
  }
  return value
}

function normalizeResourceVisibility(patch?: Partial<ResourceVisibility>): ResourceVisibility {
  const memberIds = [...new Set((patch?.memberIds ?? []).map(String).map((id) => id.trim()).filter((id) => id.length > 0))]
  const teamIds = [...new Set((patch?.teamIds ?? []).map(String).map((id) => id.trim()).filter((id) => id.length > 0))]
  return { allMembers: patch?.allMembers === true, memberIds, teamIds }
}

/** 技能包校验错误 → 统一错误码；脚本类拒绝保留专用码，便于端侧提示。 */
function parseSkillInput(
  input: {
    readonly markdown?: string
    readonly files?: Readonly<Record<string, string>>
    readonly displayName?: string
    readonly category?: string
    readonly tags?: readonly string[]
  },
  allowScripts: boolean,
): ParsedSkillPackage {
  const options = {
    allowScripts,
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
    ...(input.category === undefined ? {} : { category: input.category }),
    ...(input.tags === undefined ? {} : { tags: input.tags }),
  }
  try {
    if (input.files !== undefined) return parseSkillPackage({ files: input.files }, options)
    return parseSkillPackage({ markdown: input.markdown ?? '' }, options)
  } catch (error) {
    if (error instanceof SkillPackageError) {
      const code = error.code === 'SKILL_SCRIPTS_DISABLED' ? 'SKILL_SCRIPTS_DISABLED' : 'BAD_REQUEST'
      throw new PobuddyError(code, error.message, { detail: { code: error.code } })
    }
    throw error
  }
}

export { can }
