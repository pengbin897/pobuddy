import { PobuddyError, asSeq, asSessionId, type Entry, type EntryPage, type JsonValue, type SessionDocument, type SessionId, type SessionSummary, type TaskRecord, type WriterLease } from '@pobuddy/protocol'
import { ADMIN_BOUNDARIES, assertCan, can, permissionsFor } from './rbac.ts'
import { QuotaGovernor, type QuotaDecision } from './quota.ts'
import { DEMO_TOKENS } from './seed.ts'
import { GovernanceStore } from './store.ts'
import type {
  AdminRole,
  ApprovalChainResult,
  ApprovalPolicy,
  ApprovalRequest,
  ApprovalSweepResult,
  ArchivePolicy,
  ArtifactPolicy,
  ApprovalStatus,
  ArtifactRecord,
  AuditEvent,
  AuditExport,
  AuditQuery,
  Capability,
  CleanupTask,
  ControlGuard,
  Device,
  DlpRule,
  DlpTestResult,
  EgressCheckResult,
  EgressPolicy,
  Evidence,
  GovernanceSnapshot,
  IdentityConfig,
  GatewayConfigModel,
  GatewayConfigSnapshot,
  Member,
  MemberModelView,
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
  ResourceUpgradeResult,
  RoutingPolicy,
  SharedResource,
  SystemState,
  WorkerPool,
  TrustLevel,
  WorkerRecord,
  WorkerView,
} from './types.ts'
import { maskSecret, MemorySecretStore, type SecretStore } from './secrets.ts'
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
}

export interface GovernanceServiceOptions {
  readonly store: GovernanceStore
  readonly sessions: SessionReader
  readonly commands: SessionCommander
  readonly kernel?: { readonly activeCount: number; readonly maxActiveSessions: number }
  readonly gatewayUrl?: string
  readonly devTokens: boolean
  /** 密钥存储；省略时为进程内存（测试用），生产由装配层注入加密文件实现。 */
  readonly secrets?: SecretStore
  /** break-glass 令牌的 SHA-256；只允许 owner。 */
  readonly breakGlassTokenHash?: string
  readonly now?: () => number
  readonly logger?: (line: string) => void
  readonly fetchImpl?: typeof fetch
  readonly serviceVersion?: string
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
  private readonly fetchImpl: typeof fetch
  private readonly secrets: SecretStore

  constructor(options: GovernanceServiceOptions) {
    this.options = options
    this.store = options.store
    this.clock = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.quota = new QuotaGovernor(this.clock)
    this.secrets = options.secrets ?? new MemorySecretStore()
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
    return {
      capabilities: state.capabilities,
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
   * 测试连接：只探测「地址可达 + 密钥可用」，不修改配置、不影响进行中的会话。
   * 密钥无效与地址不可达分开返回，便于界面给出不同处置建议。
   */
  async checkProvider(
    ctx: RequestContext,
    providerId: string,
  ): Promise<{
    provider: ProviderView
    result: { ok: boolean; category: 'ok' | 'unauthorized' | 'unreachable' | 'timeout' | 'no-key'; status: number | null; detail: string; latencyMs: number }
  }> {
    assertCan(ctx.principal.role, 'gateway:write')
    const provider = this.requireProvider(providerId)
    const started = Date.now()
    let category: 'ok' | 'unauthorized' | 'unreachable' | 'timeout' | 'no-key' = 'no-key'
    let status: number | null = null
    let detail = '未配置密钥'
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
            category = 'ok'
            detail = `上游 /models 返回 ${response.status}`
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
      result: { ok: category === 'ok', category, status, detail, latencyMs },
    }
  }

  // ── 模型目录 ──────────────────────────────────────────────────────────

  listModels(): ModelView[] {
    return this.store.state.models.map((model) => this.modelView(model))
  }

  async createModel(
    ctx: RequestContext,
    input: {
      id: string
      modelId?: string
      providerId: string
      displayName: string
      contextWindow: number
      maxOutputTokens: number
      defaultMaxTokens?: number
      supportsTools?: boolean
      supportsReasoning?: boolean
    },
  ): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const id = input.id.trim()
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) {
      throw new PobuddyError('BAD_REQUEST', 'model id may only contain letters, digits and ._:- (max 64)')
    }
    if (this.store.state.models.some((model) => model.id === id)) {
      throw new PobuddyError('ADMIN_CONFLICT', `model id ${id} already exists`)
    }
    const modelId = normalizeUpstreamModelId(input.modelId === undefined ? id : input.modelId)
    const provider = this.requireProvider(input.providerId)
    if (provider.status !== 'enabled') {
      throw new PobuddyError('ADMIN_CONFLICT', `provider ${provider.name} is disabled`)
    }
    const displayName = input.displayName.trim().length === 0 ? id : input.displayName.trim()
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
      >
    >,
  ): Promise<ModelView> {
    assertCan(ctx.principal.role, 'gateway:write')
    const changed: string[] = []
    const updated = await this.store.mutate((state) => {
      const index = state.models.findIndex((item) => item.id === modelId)
      const model = state.models[index]
      if (model === undefined) throw new PobuddyError('ADMIN_NOT_FOUND', `model ${modelId} not found`)
      const upstreamModelId =
        patch.modelId === undefined ? model.modelId : normalizeUpstreamModelId(patch.modelId)
      if (upstreamModelId !== model.modelId) changed.push('modelId')
      const providerId = patch.providerId ?? model.providerId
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
        status: model.status,
        providerStatus: provider.status,
      })
    }
    return {
      etag: `"${sha256(JSON.stringify(models))}"`,
      generatedAt: nowIso(this.clock),
      models,
    }
  }

  /** 内核启动会话时查询上下文窗口；未登记或已停用的模型返回 undefined（由适配器拒绝）。 */
  modelContext(modelId: string): { contextWindow: number; defaultMaxTokens: number } | undefined {
    const model = this.store.state.models.find((item) => item.id === modelId)
    if (model === undefined || model.status === 'disabled') return undefined
    return { contextWindow: model.contextWindow, defaultMaxTokens: model.defaultMaxTokens }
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

  listArtifacts(): Record<string, unknown> {
    const state = this.store.state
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
      note: '大产物旁路 Artifact Store，不进 invoke 通道；下载经控制面鉴权代理。',
    }
  }

  async reportArtifact(
    ctx: RequestContext,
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
    const task: CleanupTask = {
      id: newId('clean'),
      kind,
      dryRun,
      removed,
      freedBytes,
      createdAt: new Date(now).toISOString(),
      actor: ctx.principal.id,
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

export { can }
