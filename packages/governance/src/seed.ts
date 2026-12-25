import type {
  ApprovalPolicy,
  Capability,
  ContractTestRecord,
  Device,
  DlpRule,
  EgressPolicy,
  GovernanceSnapshot,
  IdentityConfig,
  Member,
  ModelEntry,
  MountPolicy,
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
    mountPolicy: buildMountPolicy(now),
    mounts: [],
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
    { id: 'u-owner', name: '林知远', email: 'lin@example.internal', role: 'owner' as const },
    { id: 'u-admin', name: '周砚', email: 'zhou@example.internal', role: 'admin' as const },
    { id: 'u-chen', name: '陈可', email: 'chen@example.internal', role: 'member' as const },
    { id: 'u-he', name: '何嘉', email: 'he@example.internal', role: 'member' as const },
    { id: 'u-viewer', name: '顾宁', email: 'gu@example.internal', role: 'viewer' as const },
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
  const dlp: DlpRule[] = [
    {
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

  return { dlp, approval, routing, egress, personal }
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

/** 演示目录：一个全员可见、一个按成员授权、一个未授权，覆盖三种可见性形态。 */
function buildModels(now: string): ModelEntry[] {
  const ago = (minutes: number): string => new Date(Date.parse(now) - minutes * 60_000).toISOString()
  return [
    {
      id: 'deepseek-chat',
      modelId: 'deepseek-chat',
      providerId: 'prov-deepseek',
      displayName: 'DeepSeek Chat',
      contextWindow: 65_536,
      maxOutputTokens: 8_192,
      defaultMaxTokens: 4_096,
      supportsTools: true,
      supportsReasoning: false,
      visibility: { allMembers: true, memberIds: [], updatedAt: now },
      status: 'enabled',
      createdAt: ago(2_880),
      updatedAt: ago(120),
      origin: 'seed',
    },
    {
      id: 'deepseek-reasoner',
      modelId: 'deepseek-reasoner',
      providerId: 'prov-deepseek',
      displayName: 'DeepSeek Reasoner',
      contextWindow: 65_536,
      maxOutputTokens: 8_192,
      defaultMaxTokens: 4_096,
      supportsTools: false,
      supportsReasoning: true,
      visibility: { allMembers: false, memberIds: ['u-chen'], updatedAt: now },
      status: 'enabled',
      createdAt: ago(2_880),
      updatedAt: ago(600),
      origin: 'seed',
    },
    {
      id: 'qwen2.5-32b-instruct',
      modelId: 'qwen2.5-32b-instruct',
      providerId: 'prov-internal',
      displayName: 'Qwen2.5 32B Instruct',
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      defaultMaxTokens: 2_048,
      supportsTools: true,
      supportsReasoning: false,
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
      subject: 'deepseek-reasoner',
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
    },
  ]
}

function buildMountPolicy(now: string): MountPolicy {
  return {
    lockVersionByDefault: true,
    allowFollowLatest: true,
    allowedScopes: 'org',
    updatedAt: now,
  }
}
