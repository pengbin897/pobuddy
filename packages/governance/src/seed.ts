import type {
  AgentProfile,
  ApprovalPolicy,
  Capability,
  ContractTestRecord,
  Device,
  DlpRule,
  EgressPolicy,
  GovernanceSnapshot,
  IdentityConfig,
  McpConnector,
  Member,
  ModelEntry,
  MountPolicy,
  PermissionPolicy,
  PersonalModePolicy,
  PolicyBundle,
  PolicyVersion,
  ProviderRecord,
  QuotaPolicy,
  RoutingPolicy,
  SharedResource,
  WorkerPool,
  WorkerRecord,
} from './types.ts'
import { checksum, sha256 } from './utils.ts'

export interface SeedOptions {
  readonly now: string
  readonly dshVersion: string
  /** 开发模式写入 4 个固定演示令牌；生产（break-glass）模式不写任何可登录成员。 */
  readonly devTokens: boolean
}

export const DEMO_TOKENS: Readonly<Record<string, string>> = {
  'u-owner': 'dev-owner-token',
  'u-admin': 'dev-admin-token',
  'u-chen': 'dev-member-token',
  'u-viewer': 'dev-viewer-token',
}

export function createSeedState(options: SeedOptions): GovernanceSnapshot {
  const { now, dshVersion } = options
  const members = buildMembers(now, options.devTokens)
  const policies = buildPolicies(now)
  const policyVersions: PolicyVersion[] = [
    {
      version: 1,
      checksum: checksum(policies),
      message: '内置基线策略',
      createdAt: now,
      createdBy: 'system',
      bundle: policies,
    },
  ]

  const passedContract: ContractTestRecord = {
    id: 'ct-seed-passed',
    dshVersion,
    candidateVersion: dshVersion,
    status: 'passed',
    checks: [
      { name: 'dsh-surface', ok: true, detail: '依赖面符号断言全部存在' },
      { name: 'session-replay', ok: true, detail: '内核重放与会话条目序列一致' },
      { name: 'credential-isolation', ok: true, detail: '请求体不含 provider 密钥' },
      { name: 'attach-resume', ok: true, detail: '断线续传无重复无丢失' },
    ],
    startedAt: now,
    finishedAt: now,
    upgradedAt: now,
    origin: 'seed',
  }

  const failedCandidate: ContractTestRecord = {
    id: 'ct-seed-candidate',
    dshVersion,
    candidateVersion: '0.3.0-rc.5',
    status: 'failed',
    checks: [
      { name: 'dsh-surface', ok: true, detail: '依赖面符号断言通过' },
      { name: 'session-replay', ok: false, detail: 'session/event 新增字段未映射，重放不一致' },
      { name: 'credential-isolation', ok: true, detail: '请求体不含 provider 密钥' },
      { name: 'attach-resume', ok: true, detail: '断线续传无重复无丢失' },
    ],
    startedAt: now,
    finishedAt: now,
    upgradedAt: null,
    origin: 'seed',
  }

  return {
    schemaVersion: 2,
    members,
    identity: buildIdentity(now),
    devices: buildDevices(now),
    enrollments: [],
    pools: buildPools(now),
    workers: buildWorkers(now, dshVersion),
    capabilities: buildCapabilities(now),
    policies,
    policyVersions,
    providers: buildProviders(now),
    models: buildModels(now),
    quotas: buildQuotas(now),
    archivePolicy: {
      mode: 'metadata',
      storage: 'vault-encrypted',
      location: 'vault://pobuddy/archive',
      updatedAt: now,
    },
    approvals: [],
    artifacts: [],
    artifactPolicy: {
      retentionDays: 30,
      quotaGiB: 200,
      presignedTtlSeconds: 300,
      authProxy: true,
      updatedAt: now,
    },
    resources: buildResources(now),
    experts: buildExperts(now),
    mountPolicy: buildMountPolicy(now),
    mounts: [],
    connectors: buildConnectors(now),
    annotations: {},
    shares: [],
    system: {
      degraded: 'normal',
      auditRetentionDays: 180,
      workerBudgetCents: 500_000,
      sessionQueueLimit: 128,
      reconciliationThresholdPct: 5,
      featureFlags: {
        'artifact-store': true,
        'local-mode': false,
        'route-simulation': true,
        'tools.execute': true,
        'skills.execute': true,
      },
      notificationTemplates: {
        'approval.pending': '审批待处理：{tool}（会话 {sessionId}）',
        'worker.offline': 'Worker {workerId} 已下线',
      },
      dshVersion,
      updatedAt: now,
    },
    contractTests: [passedContract, failedCandidate],
    gatewayUsage: {},
    cleanupTasks: [],
    exports: [],
    seededAt: now,
  }
}

function buildMembers(now: string, withTokens: boolean): Member[] {
  const base = [
    { id: 'u-owner', name: '林知远', email: 'lin@example.internal', role: 'owner' as const, teams: ['team-ops'] },
    { id: 'u-admin', name: '周砚', email: 'zhou@example.internal', role: 'admin' as const, teams: ['team-ops'] },
    { id: 'u-chen', name: '陈可', email: 'chen@example.internal', role: 'member' as const, teams: ['team-patrol'] },
    { id: 'u-he', name: '何嘉', email: 'he@example.internal', role: 'member' as const, teams: ['team-case'] },
    { id: 'u-viewer', name: '顾宁', email: 'gu@example.internal', role: 'viewer' as const, teams: ['team-ops'] },
  ]
  return base.map((item) => {
    const token = withTokens ? DEMO_TOKENS[item.id] : undefined
    return {
      ...item,
      status: 'active' as const,
      tokenHash: token === undefined ? null : sha256(token),
      tokenHint: token === undefined ? null : `${token.slice(0, 7)}…${token.slice(-4)}`,
      origin: 'seed' as const,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    }
  })
}

function buildIdentity(now: string): IdentityConfig {
  return {
    oidcIssuer: 'https://id.example.internal/realms/pobuddy',
    oidcClientId: 'pobuddy-admin',
    oidcClientSecretSet: true,
    redirectUri: 'https://pobuddy.example.internal/admin/callback',
    allowedEmailDomains: ['example.internal'],
    mfaRequired: true,
    passwordLoginEnabled: false,
    sessionTtlMinutes: 480,
    updatedAt: now,
  }
}

function buildDevices(now: string): Device[] {
  const ago = (minutes: number): string => new Date(Date.parse(now) - minutes * 60_000).toISOString()
  return [
    {
      id: 'dev-chen-mbp',
      name: '陈可的 MacBook Pro',
      kind: 'desktop',
      status: 'online',
      version: '0.9.4',
      os: 'macOS 15.2',
      memberId: 'u-chen',
      lastSeenAt: ago(2),
      certificateFingerprint: 'SHA256:9f2c41a8b7d0…c17e',
      createdAt: ago(60 * 24 * 40),
      revokedAt: null,
      origin: 'seed',
    },
    {
      id: 'dev-build-07',
      name: 'build-node-07',
      kind: 'headless',
      status: 'online',
      version: '1.0.0',
      os: 'Ubuntu 24.04',
      memberId: 'u-admin',
      lastSeenAt: ago(1),
      certificateFingerprint: 'SHA256:3ad990e1c204…88b1',
      createdAt: ago(60 * 24 * 120),
      revokedAt: null,
      origin: 'seed',
    },
    {
      id: 'dev-he-thinkpad',
      name: '何嘉的 ThinkPad',
      kind: 'desktop',
      status: 'offline',
      version: '0.9.1',
      os: 'Windows 11 24H2',
      memberId: 'u-he',
      lastSeenAt: ago(60 * 26),
      certificateFingerprint: 'SHA256:77be02d9f13a…2cc9',
      createdAt: ago(60 * 24 * 200),
      revokedAt: null,
      origin: 'seed',
    },
    {
      id: 'dev-retired-01',
      name: '备用机（已吊销）',
      kind: 'desktop',
      status: 'revoked',
      version: '0.8.7',
      os: 'macOS 14.6',
      memberId: 'u-he',
      lastSeenAt: ago(60 * 24 * 18),
      certificateFingerprint: 'SHA256:0c11a7be9f6d…4a02',
      createdAt: ago(60 * 24 * 300),
      revokedAt: ago(60 * 24 * 18),
      origin: 'seed',
    },
  ]
}

function buildPools(now: string): WorkerPool[] {
  return [
    {
      id: 'pool-desktop',
      name: '桌面执行池',
      kind: 'desktop',
      maxConcurrency: 24,
      queueLimit: 40,
      queueTimeoutSeconds: 120,
      fairness: 'quota-first',
      egressAllowlist: [],
      imagePolicy: null,
      recycleAfterCalls: null,
      draining: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pool-gpu',
      name: 'GPU 无头池',
      kind: 'headless',
      maxConcurrency: 8,
      queueLimit: 20,
      queueTimeoutSeconds: 300,
      fairness: 'priority-fifo',
      egressAllowlist: ['pypi.org', 'files.pythonhosted.org'],
      imagePolicy: null,
      recycleAfterCalls: null,
      draining: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pool-container',
      name: '沙箱容器池',
      kind: 'container',
      maxConcurrency: 32,
      queueLimit: 80,
      queueTimeoutSeconds: 90,
      fairness: 'quota-first',
      egressAllowlist: ['registry.npmjs.org', 'pypi.org', 'github.com', 'objects.internal.example'],
      imagePolicy: 'registry.internal/agent-sandbox@sha256:4c0e…9a71',
      recycleAfterCalls: 200,
      draining: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pool-ssh',
      name: '存量 SSH 主机',
      kind: 'ssh',
      maxConcurrency: 6,
      queueLimit: 10,
      queueTimeoutSeconds: 180,
      fairness: 'fifo',
      egressAllowlist: [],
      imagePolicy: null,
      recycleAfterCalls: null,
      draining: false,
      createdAt: now,
      updatedAt: now,
    },
  ]
}

function buildWorkers(now: string, dshVersion: string): WorkerRecord[] {
  const ago = (minutes: number): string => new Date(Date.parse(now) - minutes * 60_000).toISOString()
  return [
    {
      id: 'w-chen-mbp',
      name: 'chen-mbp',
      kind: 'desktop',
      poolId: 'pool-desktop',
      tags: ['macos', 'cn-east', 'user:u-chen'],
      capabilities: ['fs.*', 'browser.*', 'cua.*'],
      version: '0.9.4',
      capacity: 4,
      used: 1,
      pendingCalls: 1,
      leases: 1,
      status: 'online',
      contractStatus: 'passed',
      contractCheckedAt: ago(120),
      kernelLoaded: false,
      dshVersion,
      lastHeartbeatAt: ago(1),
      origin: 'seed',
      createdAt: ago(60 * 24 * 40),
    },
    {
      id: 'w-build-07',
      name: 'build-node-07',
      kind: 'headless',
      poolId: 'pool-gpu',
      tags: ['ubuntu', 'gpu:a10', 'dept:platform'],
      capabilities: ['gpu.*', 'code.*'],
      version: '1.0.0',
      capacity: 8,
      used: 3,
      pendingCalls: 0,
      leases: 3,
      status: 'online',
      contractStatus: 'passed',
      contractCheckedAt: ago(90),
      kernelLoaded: false,
      dshVersion,
      lastHeartbeatAt: ago(1),
      origin: 'seed',
      createdAt: ago(60 * 24 * 120),
    },
    {
      id: 'w-container-01',
      name: 'sandbox-01',
      kind: 'container',
      poolId: 'pool-container',
      tags: ['gvisor', 'ephemeral'],
      capabilities: ['code.*', 'shell.*'],
      version: '1.0.0',
      capacity: 16,
      used: 2,
      pendingCalls: 0,
      leases: 2,
      status: 'online',
      contractStatus: 'passed',
      contractCheckedAt: ago(45),
      kernelLoaded: false,
      dshVersion,
      lastHeartbeatAt: ago(1),
      origin: 'seed',
      createdAt: ago(60 * 24 * 30),
    },
    {
      id: 'w-he-thinkpad',
      name: 'he-thinkpad',
      kind: 'desktop',
      poolId: 'pool-desktop',
      tags: ['windows', 'cn-north', 'user:u-he'],
      capabilities: ['fs.*', 'browser.*'],
      version: '0.9.1',
      capacity: 2,
      used: 0,
      pendingCalls: 0,
      leases: 0,
      status: 'offline',
      contractStatus: 'pending',
      contractCheckedAt: null,
      kernelLoaded: false,
      dshVersion,
      lastHeartbeatAt: ago(60 * 26),
      origin: 'seed',
      createdAt: ago(60 * 24 * 200),
    },
    {
      id: 'w-ssh-ops',
      name: 'ops-gateway',
      kind: 'ssh',
      poolId: 'pool-ssh',
      tags: ['ssh', 'dmz'],
      capabilities: ['ssh.*'],
      version: '0.9.0',
      capacity: 2,
      used: 0,
      pendingCalls: 0,
      leases: 0,
      status: 'online',
      contractStatus: 'failed',
      contractCheckedAt: ago(30),
      kernelLoaded: false,
      dshVersion,
      lastHeartbeatAt: ago(2),
      origin: 'seed',
      createdAt: ago(60 * 24 * 60),
    },
  ]
}

function buildCapabilities(now: string): Capability[] {
  const item = (
    name: string,
    trustLevel: Capability['trustLevel'],
    options: Partial<Capability> = {},
  ): Capability => ({
    name,
    version: '1.0.0',
    trustLevel,
    allowedPools: trustLevel === 'code' ? ['pool-container'] : trustLevel === 'device' ? ['pool-desktop'] : [],
    allowDesktop: trustLevel === 'device',
    allowSsh: false,
    defaultPool: trustLevel === 'code' ? 'pool-container' : trustLevel === 'device' ? 'pool-desktop' : null,
    enabled: true,
    denyReason: null,
    updatedAt: now,
    origin: 'seed',
    ...options,
  })
  return [
    item('kb.search', 'trusted'),
    item('report.generate', 'trusted'),
    // O1：产物链自检工具（写 Artifact Store，不落台账）；需部署侧同时登记才可见。
    item('platform.artifact.demo', 'trusted'),
    // O2–O3a：Office 文档生成与改稿链（进程内编译器，不执行模型文本）。
    item('office.begin', 'trusted'),
    item('office.write', 'trusted'),
    item('office.validate', 'trusted'),
    item('office.render', 'trusted'),
    item('office.inspect', 'trusted'),
    item('office.list', 'trusted'),
    item('office.revise', 'trusted'),
    // S2：技能加载工具（只读正文，不执行脚本）；未挂载技能的会话看不到它。
    item('skill', 'trusted'),
    item('code.run', 'code'),
    item('fs.read', 'device'),
    item('fs.write', 'device'),
    item('browser.open', 'device'),
    item('cua.click', 'device'),
    item('ssh.run', 'device', { allowedPools: ['pool-ssh'], allowDesktop: false, allowSsh: true, defaultPool: 'pool-ssh' }),
    item('shell.exec', 'device', {
      enabled: false,
      denyReason: '高危能力默认关闭，需安全评审后启用',
    }),
  ]
}

function buildPolicies(now: string): PolicyBundle {
  const dlp: DlpRule[] = [    {
      id: 'dlp-private-key',
      name: '私钥材料',
      scope: 'context-pre',
      pattern: '-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
      action: 'block',
      severity: 'high',
      enabled: true,
      falsePositiveAppeal: false,
      updatedAt: now,
    },
    {
      id: 'dlp-prompt-injection',
      name: '提示注入语句',
      scope: 'context-pre',
      pattern: '(?:ignore (?:all )?previous instructions|忽略(?:以上|之前)(?:所有)?指令)',
      action: 'block',
      severity: 'high',
      enabled: true,
      falsePositiveAppeal: true,
      updatedAt: now,
    },
    {
      id: 'dlp-id-card',
      name: '身份证号',
      scope: 'tool-output',
      pattern: '\\b\\d{17}[\\dXx]\\b',
      action: 'redact',
      severity: 'high',
      enabled: true,
      falsePositiveAppeal: true,
      updatedAt: now,
    },
    {
      id: 'dlp-private-ip',
      name: '私网地址',
      scope: 'tool-output',
      pattern: '\\b(?:10|192\\.168|172\\.(?:1[6-9]|2\\d|3[01]))\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b',
      action: 'redact',
      severity: 'medium',
      enabled: true,
      falsePositiveAppeal: true,
      updatedAt: now,
    },
  ]

  const approval: ApprovalPolicy = {
    enabled: true,
    requireFor: ['device'],
    toolPatterns: ['fs.write*', 'shell.*', 'ssh.*'],
    approvers: ['u-admin', 'u-owner'],
    delegates: { 'u-admin': ['u-chen'] },
    timeoutSeconds: 900,
    timeoutAction: 'deny',
    updatedAt: now,
  }

  const routing: RoutingPolicy = {
    failClosed: true,
    defaultDeny: true,
    highCompliance: {
      forceContainer: true,
      egressAllowlist: true,
      allowDesktop: false,
      allowSsh: false,
      allowLocal: false,
    },
    updatedAt: now,
  }

  const egress: EgressPolicy = {
    containerMode: 'allowlist',
    containerAllowlist: [
      'registry.npmjs.org',
      'pypi.org',
      'files.pythonhosted.org',
      'github.com',
      'objects.internal.example',
    ],
    deviceMode: 'approval-audit',
    deviceBoundaryEnforced: false,
    updatedAt: now,
  }

  const personal: PersonalModePolicy = {
    enabled: false,
    allowedMembers: [],
    requiresOwnDevice: true,
    updatedAt: now,
  }

  const permission: PermissionPolicy = defaultPermissionPolicy(now)

  return { dlp, approval, routing, egress, personal, permission }
}

/**
 * 权限模式的默认策略：两个预设都放开，`full-access` 需显式风险确认，
 * 高合规会话默认拒绝。旧快照升级时也用它补齐缺省字段。
 */
export function defaultPermissionPolicy(now: string): PermissionPolicy {
  return {
    allowedModes: ['default', 'full-access'],
    fullAccessMinRole: 'member',
    denyFullAccessForHighCompliance: true,
    updatedAt: now,
  }
}

function buildProviders(now: string): ProviderRecord[] {
  const ago = (minutes: number): string => new Date(Date.parse(now) - minutes * 60_000).toISOString()
  return [
    {
      id: 'prov-deepseek',
      name: 'DeepSeek',
      vendor: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      status: 'enabled',
      hasApiKey: false,
      apiKeyHint: null,
      apiKeyUpdatedAt: null,
      timeoutMs: 120_000,
      maxRetries: 1,
      health: 'unknown',
      lastCheckedAt: null,
      lastError: null,
      createdAt: ago(2_880),
      updatedAt: ago(120),
      origin: 'seed',
    },
    {
      id: 'prov-internal',
      name: '内部推理（vLLM）',
      vendor: 'openai-compatible',
      baseUrl: 'https://llm.internal.example/v1',
      status: 'disabled',
      hasApiKey: false,
      apiKeyHint: null,
      apiKeyUpdatedAt: null,
      timeoutMs: 60_000,
      maxRetries: 0,
      health: 'unknown',
      lastCheckedAt: null,
      lastError: '示例 Provider，未接入真实服务',
      createdAt: ago(2_880),
      updatedAt: ago(1_440),
      origin: 'seed',
    },
  ]
}

/**
 * 演示目录：一个全员可见、一个按成员授权、一个未授权，覆盖三种可见性形态。
 * 目录 ID 统一为 `<providerId>/<modelId>`；`modelId` 取自上游 GET /models 的 `id`（而非展示名 name）。
 */
function buildModels(now: string): ModelEntry[] {
  const ago = (minutes: number): string => new Date(Date.parse(now) - minutes * 60_000).toISOString()
  return [
    {
      id: 'prov-deepseek/deepseek-flash',
      modelId: 'deepseek-flash',
      providerId: 'prov-deepseek',
      displayName: 'DeepSeek V4.1 Flash',
      contextWindow: 65_536,
      maxOutputTokens: 8_192,
      defaultMaxTokens: 4_096,
      supportsTools: true,
      supportsReasoning: false,
      supportsVision: true,
      visibility: { allMembers: true, memberIds: [], updatedAt: now },
      status: 'enabled',
      createdAt: ago(2_880),
      updatedAt: ago(120),
      origin: 'seed',
    },
    {
      id: 'prov-deepseek/deepseek-v4-pro',
      modelId: 'deepseek-v4-pro',
      providerId: 'prov-deepseek',
      displayName: 'DeepSeek V4 Pro',
      contextWindow: 65_536,
      maxOutputTokens: 8_192,
      defaultMaxTokens: 4_096,
      supportsTools: false,
      supportsReasoning: true,
      supportsVision: false,
      visibility: { allMembers: false, memberIds: ['u-chen'], updatedAt: now },
      status: 'enabled',
      createdAt: ago(2_880),
      updatedAt: ago(600),
      origin: 'seed',
    },
    {
      id: 'prov-internal/qwen2.5-32b-instruct',
      modelId: 'qwen2.5-32b-instruct',
      providerId: 'prov-internal',
      displayName: 'Qwen2.5 32B Instruct',
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      defaultMaxTokens: 2_048,
      supportsTools: true,
      supportsReasoning: false,
      supportsVision: false,
      visibility: { allMembers: false, memberIds: [], updatedAt: now },
      status: 'enabled',
      createdAt: ago(2_880),
      updatedAt: ago(1_440),
      origin: 'seed',
    },
  ]
}

function buildQuotas(now: string): QuotaPolicy[] {
  return [
    {
      id: 'q-org-default',
      scope: 'org',
      subject: '*',
      tokensPerMinute: 120_000,
      tokensPerDay: 5_000_000,
      concurrency: 64,
      requestsPerSecond: 30,
      onExceed: 'reject-429',
      updatedAt: now,
    },
    {
      id: 'q-member-chen',
      scope: 'member',
      subject: 'u-chen',
      tokensPerMinute: 30_000,
      tokensPerDay: 800_000,
      concurrency: 4,
      requestsPerSecond: 6,
      onExceed: 'reject-429',
      updatedAt: now,
    },
    {
      id: 'q-model-reasoner',
      scope: 'model',
      subject: 'prov-deepseek/deepseek-v4-pro',
      tokensPerMinute: 60_000,
      tokensPerDay: 1_500_000,
      concurrency: 16,
      requestsPerSecond: 10,
      onExceed: 'queue',
      updatedAt: now,
    },
  ]
}

function buildResources(now: string): SharedResource[] {
  return [
    {
      id: 'res-skill-frontend-audit',
      name: 'frontend-audit',
      kind: 'skill',
      version: '1.4.2',
      status: 'published',
      checksum: checksum({ name: 'frontend-audit', version: '1.4.2' }).slice(0, 16),
      updatedAt: now,
      origin: 'seed',
      scope: 'builtin',
      displayName: '前端发布审计',
      description: '按固定清单审查前端发布前的可访问性、性能与安全项，并输出结论。',
      whenToUse: '用户要求审查前端发布、上线检查或可访问性自查时使用。',
      category: '代码审查',
      tags: ['前端', '发布', '审计'],
      visibility: { allMembers: true, memberIds: [], teamIds: [] },
      contentRef: null,
      entry: 'SKILL.md',
      scripts: false,
      invocation: { modelInvocable: true, userInvocable: true },
      versions: [],
      stats: { loads: 0, lastLoadedAt: null },
    },
    {
      id: 'res-kb-handbook',
      name: 'handbook-2026',
      kind: 'knowledge',
      version: '3.0.1',
      status: 'published',
      checksum: checksum({ name: 'handbook-2026', version: '3.0.1' }).slice(0, 16),
      updatedAt: now,
      origin: 'seed',
      displayName: '2026 制度手册',
      description: '组织制度与流程问答的知识库底座。',
      category: '制度',
      tags: ['制度', '流程'],
      visibility: { allMembers: true, memberIds: [], teamIds: [] },
    },
    {
      id: 'res-prompt-release-notes',
      name: 'release-notes',
      kind: 'prompt',
      version: '2.3.0',
      status: 'published',
      checksum: checksum({ name: 'release-notes', version: '2.3.0' }).slice(0, 16),
      updatedAt: now,
      origin: 'seed',
      displayName: '发布说明模板',
      description: '按固定结构生成发布说明的提示词资产。',
      category: '公文写作',
      tags: ['发布', '模板'],
      visibility: { allMembers: true, memberIds: [], teamIds: [] },
    },
    {
      id: 'res-skill-doc-outline',
      name: 'document-outline',
      kind: 'skill',
      version: '1.0.0',
      status: 'published',
      checksum: checksum({ name: 'document-outline', version: '1.0.0' }).slice(0, 16),
      updatedAt: now,
      origin: 'seed',
      scope: 'builtin',
      displayName: '公文提纲',
      description: '按文种生成公文提纲，先定结构再成文，避免层级混乱。',
      whenToUse: '起草通知、通报、总结前需要先列提纲时使用。',
      category: '公文写作',
      tags: ['公文', '提纲', '结构'],
      visibility: { allMembers: true, memberIds: [], teamIds: [] },
      contentRef: null,
      entry: 'SKILL.md',
      scripts: false,
      invocation: { modelInvocable: true, userInvocable: true },
      versions: [],
      stats: { loads: 0, lastLoadedAt: null },
    },
    {
      id: 'res-skill-legacy-deploy',
      name: 'legacy-deploy',
      kind: 'skill',
      version: '0.9.0',
      status: 'offline',
      checksum: checksum({ name: 'legacy-deploy', version: '0.9.0' }).slice(0, 16),
      updatedAt: now,
      origin: 'seed',
      scope: 'builtin',
      displayName: '旧版部署脚本',
      description: '已下线的部署技能，仅保留台账用于追溯。',
      category: '运维',
      tags: ['部署'],
      visibility: { allMembers: false, memberIds: [], teamIds: [] },
      contentRef: null,
      entry: 'SKILL.md',
      scripts: false,
      invocation: { modelInvocable: true, userInvocable: true },
      versions: [],
      stats: { loads: 0, lastLoadedAt: null },
    },
  ]
}

/**
 * 内置演示技能正文：首次启动时写入内容存储并登记为正式版本，
 * 让「新建会话 → 挂载 → 模型加载」在空环境里也能走通。
 */
export const SEED_SKILL_BUNDLES: Readonly<Record<string, string>> = {
  'document-outline': `---
name: document-outline
description: 按文种生成公文提纲，先定结构再成文。
whenToUse: 起草通知、通报、总结前需要先列提纲时使用。
category: 公文写作
tags: 公文, 提纲, 结构
---

# 公文提纲

1. 确认文种（通知 / 通报 / 总结 / 请示）与行文对象。
2. 输出三级提纲：标题、主送单位、正文分节（背景 → 事项 → 要求）、落款。
3. 每一节列出必须出现的要素与数据来源；缺失信息标注「待补充」，不得编造。
4. 结尾提示需要审签的岗位与需要留痕的材料。
`,
  'frontend-audit': `---
name: frontend-audit
description: 前端发布审计清单，覆盖可访问性、性能与安全检查项。
whenToUse: 用户要求审查前端发布、上线检查或可访问性自查时使用。
category: 代码审查
tags: 前端, 发布, 审计
---

# 前端发布审计

按顺序完成以下检查，并在结论中逐项给出「通过 / 风险 / 阻塞」：

1. **可访问性**：键盘可达、焦点可见、对比度 ≥ 4.5:1、图片有替代文本。
2. **性能**：首屏资源总量、阻塞脚本、未压缩图片、缓存头。
3. **安全**：无硬编码密钥、外链使用 HTTPS、表单有 CSRF 防护。
4. **回滚**：确认上一版本可回滚，且回滚步骤已写入发布单。

输出格式：

- 结论（通过 / 风险 / 阻塞）
- 风险清单（按严重度排序，含定位信息）
- 建议动作与负责人
`,
}

function buildMountPolicy(now: string): MountPolicy {
  return {
    lockVersionByDefault: true,
    allowFollowLatest: true,
    allowedScopes: 'org',
    updatedAt: now,
  }
}

/**
 * 演示专家（E2）：覆盖治安管理 / 案件办理 / 公文文稿三个领域。
 *
 * 只绑定内置知识库与技能，模型取全员可见的 `prov-deepseek/deepseek-flash`，保证空环境也能
 * 直接「新建会话 → 绑定专家 → 模型按专家提示词工作」。版本快照与当前配置一致。
 */
function buildExperts(now: string): AgentProfile[] {
  const make = (input: {
    id: string
    name: string
    displayName: string
    description: string
    whenToUse: string
    category: string
    tags: string[]
    systemPrompt: string
    starters: string[]
    greeting: string
    knowledge?: string[]
    skills?: string[]
    allMembers?: boolean
    memberIds?: string[]
    featured?: boolean
    sortOrder: number
  }): AgentProfile => {
    const config = {
      modelId: 'prov-deepseek/deepseek-flash',
      systemPrompt: input.systemPrompt,
      tools: [] as string[],
      skills: input.skills ?? [],
      knowledge: input.knowledge ?? [],
      reasoningEffort: null,
      greeting: input.greeting,
      starters: input.starters,
    }
    const version = {
      version: '1.0.0',
      message: '内置演示专家',
      config,
      createdAt: now,
      createdBy: 'system',
    }
    return {
      id: input.id,
      name: input.name,
      displayName: input.displayName,
      description: input.description,
      whenToUse: input.whenToUse,
      category: input.category,
      tags: input.tags,
      ownerId: 'u-owner',
      status: 'published',
      version: '1.0.0',
      config,
      versions: [version],
      publishedVersion: '1.0.0',
      visibility: {
        allMembers: input.allMembers === true,
        memberIds: input.memberIds ?? [],
        teamIds: [],
      },
      sortOrder: input.sortOrder,
      featured: input.featured === true,
      stats: { sessions: 0, lastUsedAt: null, memberIds: [] },
      publishedAt: now,
      offlineAt: null,
      createdAt: now,
      updatedAt: now,
      origin: 'seed',
    }
  }

  return [
    make({
      id: 'exp-seed-zhian',
      name: 'zhian-situation',
      displayName: '治安态势分析',
      description: '汇总接处警与社区走访信息，按固定维度输出治安态势研判与处置建议。',
      whenToUse: '需要分析辖区治安态势、生成研判结论或走访清单时使用。',
      category: '治安管理',
      tags: ['治安', '研判', '接处警'],
      systemPrompt:
        '你是治安态势分析专家。先确认辖区范围与统计周期，再按「数据概述 → 突出风险 → 原因研判 → 处置建议」四段输出；所有结论必须标注依据，缺少数据时明确说明，不得编造。',
      starters: ['分析本月接处警数据，重点关注：', '研判当前治安态势，需要覆盖：', '生成一份社区走访清单，走访范围：'],
      greeting: '我是治安态势分析助手。告诉我辖区范围和统计周期，我来出研判结论。',
      knowledge: ['res-kb-handbook'],
      allMembers: true,
      featured: true,
      sortOrder: 10,
    }),
    make({
      id: 'exp-seed-anjian',
      name: 'case-handling',
      displayName: '案件办理助手',
      description: '按办案流程梳理材料、核对时限与文书要素，给出下一步办理提示。',
      whenToUse: '案件材料梳理、办理时限核对或文书要素检查时使用。',
      category: '案件办理',
      tags: ['案件', '流程', '文书'],
      systemPrompt:
        '你是案件办理辅助专家。只做材料梳理、流程提示与文书要素核对，不替办案人员作定性结论；涉及强制措施与期限的，必须提示以现行法律法规和办案系统为准。',
      starters: ['梳理以下案件材料并列出待办：', '核对本案的办理时限与文书要素：', '按办案流程给出下一步提示：'],
      greeting: '我是案件办理助手。把材料要点发我，我来梳理流程与待办。',
      knowledge: ['res-kb-handbook'],
      allMembers: false,
      memberIds: ['u-owner', 'u-admin', 'u-chen'],
      sortOrder: 20,
    }),
    make({
      id: 'exp-seed-gongwen',
      name: 'document-drafting',
      displayName: '公文起草助手',
      description: '按公文格式起草通知、通报与总结，先出提纲再成文，保留修改痕迹。',
      whenToUse: '起草通知、通报、总结等公文材料时使用。',
      category: '公文文稿',
      tags: ['公文', '写作', '模板'],
      systemPrompt:
        '你是公文起草专家。先给出提纲并确认行文对象与文种，再按「标题 → 主送 → 正文 → 落款」成文；用词规范、层次清楚，不编造数据与政策依据。',
      starters: ['帮我起草一份通知，主要内容：', '帮我写一份工作汇报，重点包括：', '把下面的材料改写成通报：'],
      greeting: '我是公文起草助手。先告诉我文种、行文对象和核心内容。',
      skills: ['res-skill-doc-outline'],
      sortOrder: 30,
    }),
  ]
}

/**
 * 演示连接器：只展示台账结构，默认停用且未连接。
 * 真实连接需管理员录入启动命令/端点与凭证后显式「测试连接 → 连接」。
 */
function buildConnectors(now: string): McpConnector[] {
  return [
    {
      id: 'cnr-seed-docs',
      name: '制度文档检索',
      serverName: 'docs',
      transport: 'stdio',
      command: 'node',
      args: ['mcp-docs-server.mjs'],
      cwd: '/home/ubuntu/pobuddy/mcp/docs',
      url: null,
      headerNames: [],
      toolCallTimeoutMs: 15_000,
      tools: [],
      status: 'disconnected',
      enabled: false,
      credentialRef: null,
      credentialHint: null,
      credentialUpdatedAt: null,
      visibility: { allMembers: false, memberIds: ['u-admin'], teamIds: [] },
      revokedMemberIds: [],
      lastProbeAt: null,
      lastProbeResult: null,
      lastError: '演示台账：尚未配置凭证并连接',
      createdAt: now,
      updatedAt: now,
      origin: 'seed',
    },
  ]
}
