import { describe, expect, it } from 'vitest'
import {
  PobuddyError,
  asEntryId,
  asSeq,
  asSessionId,
  asTaskId,
  asWriterId,
  createDocument,
  type Entry,
  type EntryPage,
  type SessionDocument,
  type SessionId,
  type SessionSummary,
  type TaskRecord,
  type WriterLease,
} from '@pobuddy/protocol'
import { GovernanceService, type ArtifactStorePort } from './service.ts'
import { MemorySkillContentStore, type SkillContentStore } from './skill-content.ts'
import { GovernanceStore } from './store.ts'
import type { RequestContext } from './types.ts'

const T0 = Date.parse('2026-12-23T00:00:00.000Z')

function skillMarkdown(name: string, marker = 'MARK'): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${name} 测试技能`,
    'category: 测试',
    '---',
    '',
    `# ${marker}`,
    '',
  ].join('\n')
}

class FakeSessions {
  readonly documents = new Map<string, SessionDocument>()
  readonly entries = new Map<string, Entry[]>()
  readonly tasks = new Map<string, TaskRecord[]>()
  readonly leases = new Map<string, WriterLease>()
  readonly cancelled: string[] = []
  readonly archived: string[] = []

  add(id: string, options: { mode?: 'managed' | 'local'; owner?: string } = {}): SessionDocument {
    const document = createDocument({
      sessionId: asSessionId(id),
      owner: (options.owner ?? 'u-chen') as never,
      agent: { model: 'prov-deepseek/deepseek-flash', tools: [], cwd: '/Users/chen/secret-workspace' },
      now: new Date(T0).toISOString(),
      ...(options.mode === undefined ? {} : { executionMode: options.mode }),
    })
    this.documents.set(id, document)
    this.entries.set(id, [])
    return document
  }

  addEntry(id: string, type: Entry['type'], data: Record<string, unknown>): void {
    const list = this.entries.get(id) ?? []
    const seq = list.length + 1
    list.push({
      id: asEntryId(`${id}#${seq}`),
      sessionId: asSessionId(id),
      seq: asSeq(seq),
      type,
      at: new Date(T0 + seq * 1000).toISOString(),
      data: data as Entry['data'],
    })
    this.entries.set(id, list)
    const document = this.documents.get(id)
    if (document !== undefined) {
      this.documents.set(id, { ...document, usage: { ...document.usage, inputTokens: document.usage.inputTokens + 10 } })
    }
  }

  async listSessions(): Promise<readonly SessionSummary[]> {
    return [...this.documents.values()].map((document) => ({
      sessionId: document.sessionId,
      headSeq: asSeq((this.entries.get(document.sessionId) ?? []).length),
      document,
    }))
  }

  async readSummary(sessionId: SessionId): Promise<SessionSummary> {
    const document = this.documents.get(sessionId)
    if (document === undefined) throw new PobuddyError('STORE_SESSION_NOT_FOUND', `missing ${sessionId}`)
    return { sessionId, headSeq: asSeq((this.entries.get(sessionId) ?? []).length), document }
  }

  async readDocument(sessionId: SessionId): Promise<SessionDocument> {
    return (await this.readSummary(sessionId)).document
  }

  async readEntries(sessionId: SessionId, sinceSeq: ReturnType<typeof asSeq>, limit: number): Promise<EntryPage> {
    const all = this.entries.get(sessionId) ?? []
    const windowed = all.filter((entry) => entry.seq > sinceSeq)
    const page = windowed.slice(0, limit)
    return { sessionId, entries: page, truncated: windowed.length > page.length, headSeq: asSeq(all.length) }
  }

  async scanPendingTasks(sessionId?: SessionId): Promise<readonly TaskRecord[]> {
    const out: TaskRecord[] = []
    for (const [id, tasks] of this.tasks) {
      if (sessionId !== undefined && id !== sessionId) continue
      out.push(...tasks.filter((task) => task.status === 'pending' || task.status === 'running'))
    }
    return out
  }

  currentLease(sessionId: SessionId): WriterLease | undefined {
    return this.leases.get(sessionId)
  }

  addTask(sessionId: string, tool: string): void {
    const task: TaskRecord = {
      id: asTaskId(`task-${sessionId}-${tool}-${Date.now()}`),
      sessionId: asSessionId(sessionId),
      kind: 'tool',
      status: 'running',
      attempts: 1,
      maxAttempts: 3,
      startedAtSeq: asSeq(0),
      tool,
      createdAt: new Date(T0).toISOString(),
      updatedAt: new Date(T0).toISOString(),
    }
    const list = this.tasks.get(sessionId) ?? []
    list.push(task)
    this.tasks.set(sessionId, list)
  }
}

interface Harness {
  service: GovernanceService
  store: GovernanceStore
  sessions: FakeSessions
  clock: { now: number }
  ctx: (token: string) => Promise<RequestContext>
}

async function harness(
  overrides: {
    skillContent?: SkillContentStore
    onSessionsInvalidated?: (sessionIds: readonly string[]) => void
    toolCatalog?: { has(name: string): boolean; names?: () => readonly string[] }
    artifactStore?: ArtifactStorePort
  } = {},
): Promise<Harness> {
  const clock = { now: T0 }
  const sessions = new FakeSessions()
  const store = await GovernanceStore.open({
    now: () => clock.now,
    devTokens: true,
    dshVersion: '0.3.0-rc.4',
  })
  const service = new GovernanceService({
    store,
    sessions,
    commands: {
      cancel: async (sessionId) => {
        sessions.cancelled.push(sessionId)
      },
      archive: async (sessionId) => {
        sessions.archived.push(sessionId)
        const document = sessions.documents.get(sessionId)
        if (document !== undefined) sessions.documents.set(sessionId, { ...document, status: 'archived' })
      },
    },
    kernel: { activeCount: 2, maxActiveSessions: 128 },
    devTokens: true,
    now: () => clock.now,
    ...(overrides.skillContent === undefined ? {} : { skillContent: overrides.skillContent }),
    ...(overrides.onSessionsInvalidated === undefined
      ? {}
      : { onSessionsInvalidated: overrides.onSessionsInvalidated }),
    ...(overrides.toolCatalog === undefined ? {} : { toolCatalog: overrides.toolCatalog }),
    ...(overrides.artifactStore === undefined ? {} : { artifactStore: overrides.artifactStore }),
  })
  // 演示台账初始没有密钥；给种子 Provider 配上密钥，使模型进入“就绪”状态。
  const boot = await service.login('dev-owner-token')
  await service.setProviderSecret({ principal: boot.principal, requestId: 'seed' }, 'prov-deepseek', 'sk-demo-0000')
  return {
    service,
    store,
    sessions,
    clock,
    ctx: async (token: string) => {
      const result = await service.login(token)
      return { principal: result.principal, requestId: 'test' }
    },
  }
}

describe('治理域：认证与 RBAC', () => {
  it('开发令牌可登录，viewer 不能写，非法令牌被拒', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    expect(owner.principal.role).toBe('owner')

    const viewer = await h.ctx('dev-viewer-token')
    await expect(
      h.service.createMember(viewer, { name: 'X', email: 'x@example.internal', role: 'member' }),
    ).rejects.toMatchObject({ code: 'ADMIN_FORBIDDEN' })

    await expect(h.service.login('nope')).rejects.toMatchObject({ code: 'ADMIN_UNAUTHORIZED' })

    const audit = h.store.listAudit({ action: 'auth.login' })
    expect(audit.total).toBeGreaterThanOrEqual(2)
  })

  it('最后一名 owner 不可降级', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(h.service.updateMember(owner, 'u-owner', { role: 'admin' })).rejects.toMatchObject({
      code: 'ADMIN_CONFLICT',
    })
  })

  it('成员令牌只显示一次且响应不含哈希', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const created = await h.service.createMember(owner, {
      name: '测试成员',
      email: 'member@example.internal',
      role: 'member',
    })
    expect(created.token.startsWith('pb_')).toBe(true)
    expect(JSON.stringify(created.member)).not.toContain('tokenHash')
    expect(JSON.stringify(created.member)).not.toContain(created.token)
    const list = h.service.listMembers()
    expect(JSON.stringify(list)).not.toContain(created.token)
  })
})

describe('治理域：能力路由 fail-closed', () => {
  it('未注册能力拒绝', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const result = await h.service.simulateRoute(owner, 'unknown.tool', {
      mode: 'managed',
      complianceTier: 'standard',
    })
    expect(result.allowed).toBe(false)
    expect(result.reason).toContain('未注册')
  })

  it('device 能力按放置标签落到在线 worker', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const result = await h.service.simulateRoute(owner, 'fs.read', {
      mode: 'managed',
      complianceTier: 'standard',
      pool: 'pool-desktop',
      desktop: 'u-chen',
    })
    expect(result.allowed).toBe(true)
    expect(result.target.workerId).toBe('w-chen-mbp')
  })

  it('高合规禁止 device，code 强制容器，SSH 契约失败拒绝', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const highDevice = await h.service.simulateRoute(owner, 'fs.read', {
      mode: 'managed',
      complianceTier: 'high',
      pool: 'pool-desktop',
      desktop: 'u-chen',
    })
    expect(highDevice.allowed).toBe(false)
    expect(highDevice.reason).toContain('高合规')

    const code = await h.service.simulateRoute(owner, 'code.run', {
      mode: 'managed',
      complianceTier: 'high',
    })
    expect(code.allowed).toBe(true)
    expect(code.target.kind).toBe('container')

    const ssh = await h.service.simulateRoute(owner, 'ssh.run', {
      mode: 'managed',
      complianceTier: 'standard',
      pool: 'pool-ssh',
    })
    expect(ssh.allowed).toBe(false)
    expect(ssh.reason).toContain('无满足')
  })

  it('local 模式不参与控制面路由', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const result = await h.service.simulateRoute(owner, 'kb.search', { mode: 'local', complianceTier: 'standard' })
    expect(result.allowed).toBe(false)
    expect(result.reason).toContain('local')
  })

  it('能力页暴露部署目录与漏登记能力', async () => {
    const h = await harness({
      toolCatalog: {
        has: (name) => name === 'office.render' || name === 'platform.echo',
        names: () => ['office.render', 'platform.echo'],
      },
    })
    const view = h.service.listCapabilities() as { tools: string[]; unregisteredTools: string[] }
    expect(view.tools).toEqual(['office.render', 'platform.echo'])
    // office.render 已在种子里登记，platform.echo 只有部署登记 → 会话能声明、执行必拒。
    expect(view.unregisteredTools).toEqual(['platform.echo'])

    const withoutCatalog = await harness()
    const bare = withoutCatalog.service.listCapabilities() as { tools: string[]; unregisteredTools: string[] }
    expect(bare.tools).toEqual([])
    expect(bare.unregisteredTools).toEqual([])
  })
})

describe('治理域：管理台产物与 Store 对账（O4）', () => {
  it('产物页返回 Store 实况；执行清理同步回收并留痕', async () => {
    const calls = { purge: 0 }
    const row = {
      id: 'art-demo',
      sessionId: 'sess-demo',
      name: '周报.txt',
      mime: 'text/plain',
      size: 2048,
      status: 'available',
      createdAt: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + 86_400_000).toISOString(),
    }
    const h = await harness({
      artifactStore: {
        stats: async () => ({ count: 3, available: 1, expired: 1, deleted: 1, bytes: 2048 }),
        purgeExpired: async () => {
          calls.purge += 1
          return { removed: 1, bytes: 2048 }
        },
        list: async () => [row],
      },
    })
    const owner = await h.ctx('dev-owner-token')
    const view = await h.service.listArtifacts()
    expect(view['store']).toMatchObject({ count: 3, available: 1, expired: 1, deleted: 1, bytes: 2048 })
    expect(view['storeArtifacts']).toEqual([row])
    expect(view['storeError']).toBeNull()

    const dry = await h.service.cleanup(owner, 'artifacts', true)
    expect(calls.purge).toBe(0)
    expect(dry.storeRemoved).toBeUndefined()

    const applied = await h.service.cleanup(owner, 'artifacts', false)
    expect(calls.purge).toBe(1)
    expect(applied).toMatchObject({ storeRemoved: 1, storeFreedBytes: 2048 })
    const audit = h.store.listAudit({ action: 'cleanup.run' })
    expect(audit.total).toBe(2)
    expect(audit.events[0]?.detail).toMatchObject({ storeRemoved: 1, storeFreedBytes: 2048 })
  })

  it('Store 读取或回收失败不阻断台账，错误写进页面与审计', async () => {
    const h = await harness({
      artifactStore: {
        stats: async () => {
          throw new Error('store offline')
        },
        purgeExpired: async () => {
          throw new Error('store offline')
        },
      },
    })
    const owner = await h.ctx('dev-owner-token')
    const view = await h.service.listArtifacts()
    expect(view['store']).toBeNull()
    expect(view['storeArtifacts']).toBeNull()
    expect(view['storeError']).toContain('store offline')

    const task = await h.service.cleanup(owner, 'artifacts', false)
    expect(task.storeRemoved).toBeUndefined()
    expect(h.store.listAudit({ action: 'cleanup.run' }).events[0]?.detail).toMatchObject({
      storeError: 'store offline',
    })
  })
})

describe('治理域：PEP / DLP / egress', () => {
  it('DLP 阻断私钥并脱敏身份证', async () => {
    const h = await harness()
    const blocked = h.service.testDlp('-----BEGIN RSA PRIVATE KEY----- abc', 'context-pre')
    expect(blocked.blocked).toBe(true)
    expect((blocked.matches as unknown[]).length).toBeGreaterThan(0)

    const redacted = h.service.testDlp('身份证 11010519491231002X 请勿外传', 'tool-output')
    expect(String(redacted.redacted)).toContain('已脱敏')
    expect(String(redacted.redacted)).not.toContain('11010519491231002X')
  })

  it('非法正则被拒', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.addDlpRule(owner, { name: 'bad', scope: 'context-pre', pattern: '([', action: 'block' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('egress 白名单与私网拒绝', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const allowed = await h.service.checkEgress(owner, 'registry.npmjs.org')
    expect(allowed.allowed).toBe(true)
    const denied = await h.service.checkEgress(owner, '10.0.0.5')
    expect(denied.allowed).toBe(false)
    await expect(
      h.service.updateEgressPolicy(owner, { containerAllowlist: ['10.0.0.5'] }),
    ).rejects.toMatchObject({ code: 'ADMIN_POLICY_DENIED' })
  })
})

describe('治理域：策略版本', () => {
  it('变更生成新版本，回滚生成新版本而非删除历史', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const before = h.store.state.policyVersions.length
    await h.service.addDlpRule(owner, {
      name: '临时规则',
      scope: 'context-pre',
      pattern: 'SECRET_[0-9]+',
      action: 'block',
    })
    expect(h.store.state.policyVersions.length).toBe(before + 1)

    const result = await h.service.rollbackPolicy(owner, 1)
    expect(result.activeVersion).toBe(before + 2)
    expect(h.store.state.policies.dlp.some((rule) => rule.name === '临时规则')).toBe(false)
    expect(h.store.state.policyVersions.length).toBe(before + 2)
  })
})

describe('治理域：审批 fail-closed', () => {
  it('device 调用进入待审批，审批人通过后可还原审批链', async () => {
    const h = await harness()
    h.sessions.add('sess-a')
    const member = await h.ctx('dev-member-token')
    const request = await h.service.reportApproval(member, {
      sessionId: 'sess-a',
      callId: 'call-1',
      tool: 'fs.write',
      trustLevel: 'device',
      paramsSummary: '写入 /Users/chen/project/a.ts',
    })
    expect(request.status).toBe('pending')
    expect(request.paramsSummary).not.toContain('/Users/chen')

    const viewer = await h.ctx('dev-viewer-token')
    await expect(
      h.service.decideApproval(viewer, request.id, { decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'ADMIN_FORBIDDEN' })

    const admin = await h.ctx('dev-admin-token')
    const decided = await h.service.decideApproval(admin, request.id, {
      decision: 'approve',
      reason: '低风险写入',
      resultSummary: '写入成功 1 个文件',
    })
    expect(decided.status).toBe('approved')

    const chain = h.service.approvalChain('call-1')
    expect(chain.complete).toBe(true)
    expect((chain.chain as unknown[]).length).toBeGreaterThanOrEqual(2)
  })

  it('超时后扫描标记 expired 并拒绝执行', async () => {
    const h = await harness()
    h.sessions.add('sess-b')
    const member = await h.ctx('dev-member-token')
    const request = await h.service.reportApproval(member, {
      sessionId: 'sess-b',
      callId: 'call-timeout',
      tool: 'shell.exec',
      trustLevel: 'device',
      paramsSummary: 'rm -rf /tmp/x',
    })
    h.clock.now += 1000 * 1000
    const admin = await h.ctx('dev-admin-token')
    const swept = await h.service.sweepApprovals(admin)
    expect(swept.expired).toBe(1)
    await expect(h.service.decideApproval(admin, request.id, { decision: 'approve' })).rejects.toMatchObject({
      code: 'ADMIN_CONFLICT',
    })
    const stored = h.store.state.approvals.find((item) => item.id === request.id)
    expect(stored?.status).toBe('expired')
    expect(h.store.listAudit({ action: 'approval.timeout' }).total).toBe(1)
  })

  it('策略豁免的 trusted 调用自动通过', async () => {
    const h = await harness()
    h.sessions.add('sess-c')
    const member = await h.ctx('dev-member-token')
    const request = await h.service.reportApproval(member, {
      sessionId: 'sess-c',
      callId: 'call-exempt',
      tool: 'kb.search',
      trustLevel: 'trusted',
      paramsSummary: 'query=handbook',
    })
    expect(request.status).toBe('approved')
    expect(request.decidedBy).toBe('policy')
  })

  it('挂起等待：批准后恢复执行，拒绝后不执行', async () => {
    const h = await harness()
    h.sessions.add('sess-w')
    const member = await h.ctx('dev-member-token')
    const admin = await h.ctx('dev-admin-token')

    const first = await h.service.reportApproval(member, {
      sessionId: 'sess-w',
      callId: 'call-w1',
      tool: 'fs.write',
      trustLevel: 'device',
      paramsSummary: 'write /Users/chen/project/a.ts',
    })
    const approvedWaiter = h.service.waitApprovalDecision({ approvalId: first.id, pollMs: 25 })
    await new Promise((resolve) => setTimeout(resolve, 60))
    await h.service.decideApproval(admin, first.id, { decision: 'approve', reason: '允许一次写入' })
    await expect(approvedWaiter).resolves.toMatchObject({ approvalId: first.id, outcome: 'approved' })

    const second = await h.service.reportApproval(member, {
      sessionId: 'sess-w',
      callId: 'call-w2',
      tool: 'fs.write',
      trustLevel: 'device',
      paramsSummary: 'write /Users/chen/project/b.ts',
    })
    const deniedWaiter = h.service.waitApprovalDecision({ approvalId: second.id, pollMs: 25 })
    await new Promise((resolve) => setTimeout(resolve, 60))
    await h.service.decideApproval(admin, second.id, { decision: 'deny', reason: '不允许' })
    await expect(deniedWaiter).resolves.toMatchObject({ outcome: 'denied', reason: '不允许' })

    const authorize = h.store.listAudit({ action: 'tool.authorize' })
    expect(authorize.total).toBeGreaterThanOrEqual(2)
  })

  it('挂起等待：超时按 fail-closed 落 expired，取消则撤回审批', async () => {
    const h = await harness()
    h.sessions.add('sess-w2')
    const member = await h.ctx('dev-member-token')

    const timed = await h.service.reportApproval(member, {
      sessionId: 'sess-w2',
      callId: 'call-w3',
      tool: 'fs.write',
      trustLevel: 'device',
      paramsSummary: 'write a',
    })
    const timedWaiter = h.service.waitApprovalDecision({ approvalId: timed.id, pollMs: 25 })
    h.clock.now += 1_000_000
    await expect(timedWaiter).resolves.toMatchObject({ outcome: 'expired' })
    expect(h.store.state.approvals.find((item) => item.id === timed.id)?.status).toBe('expired')
    expect(h.store.listAudit({ action: 'approval.timeout' }).total).toBe(1)

    const cancelled = await h.service.reportApproval(member, {
      sessionId: 'sess-w2',
      callId: 'call-w4',
      tool: 'fs.write',
      trustLevel: 'device',
      paramsSummary: 'write b',
    })
    const controller = new AbortController()
    const cancelledWaiter = h.service.waitApprovalDecision({
      approvalId: cancelled.id,
      signal: controller.signal,
      pollMs: 25,
    })
    controller.abort()
    await expect(cancelledWaiter).resolves.toMatchObject({ outcome: 'cancelled' })
    expect(h.store.state.approvals.find((item) => item.id === cancelled.id)?.status).toBe('denied')
    expect(h.store.listAudit({ action: 'approval.cancelled' }).total).toBe(1)
  })
})

describe('治理域：门禁与降级', () => {
  it('只读降级拒绝新建会话与提交', async () => {
    const h = await harness()
    h.sessions.add('sess-x')
    const owner = await h.ctx('dev-owner-token')
    await h.service.updateSystemState(owner, 'read-only')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-flash' }),
    ).rejects.toMatchObject({ code: 'ADMIN_READ_ONLY' })
    await expect(h.service.guard.assertSubmit('sess-x')).rejects.toMatchObject({ code: 'ADMIN_READ_ONLY' })
    await h.service.updateSystemState(owner, 'normal')
    await expect(h.service.guard.assertSubmit('sess-x')).resolves.toBeUndefined()
  })

  it('个人模式默认关闭，开启后只允许白名单成员', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-flash', executionMode: 'local' }),
    ).rejects.toMatchObject({ code: 'ADMIN_POLICY_DENIED' })

    await h.service.updatePersonalPolicy(owner, { enabled: true, allowedMembers: ['u-chen'] })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-flash', executionMode: 'local' }),
    ).resolves.toBeUndefined()
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-he', model: 'prov-deepseek/deepseek-flash', executionMode: 'local' }),
    ).rejects.toMatchObject({ code: 'ADMIN_POLICY_DENIED' })
  })

  it('模型目录与可见性在门禁生效：未知模型、未授权、停用都被拒', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'other-model' }),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND' })

    // prov-deepseek/deepseek-v4-pro 种子只授权给 u-chen；u-he 看不到。
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-he', model: 'prov-deepseek/deepseek-v4-pro' }),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_VISIBLE' })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-v4-pro' }),
    ).resolves.toBeUndefined()

    // 需要工具的会话不能选不支持工具的模型。
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-v4-pro', tools: ['fs.read'] }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })

    await h.service.setModelStatus(owner, 'prov-deepseek/deepseek-flash', 'disabled')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-deepseek/deepseek-flash' }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })

    const denied = h.store.listAudit({ action: 'model.select.denied' })
    expect(denied.total).toBeGreaterThanOrEqual(4)
  })

  it('Provider 未就绪时其模型不可用于新建', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    // prov-internal 未配密钥 → qwen 模型即使已授权也不可用。
    await h.service.setModelVisibility(owner, 'prov-internal/qwen2.5-32b-instruct', { allMembers: true })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'prov-internal/qwen2.5-32b-instruct' }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })
    const models = h.service.listMemberModels('u-chen')
    expect(models.models.map((model) => model.id)).not.toContain('prov-internal/qwen2.5-32b-instruct')
  })
})

describe('治理域：会话监管与证据等级', () => {
  it('managed 投影剥离本地路径，local 只返回弱投影', async () => {
    const h = await harness()
    h.sessions.add('sess-managed')
    h.sessions.addEntry('sess-managed', 'user.message', {
      role: 'user',
      source: 'user',
      text: '请看 /Users/chen/project/secret.ts 并读取 192.168.1.9',
    })
    const projection = await h.service.sessionProjection('sess-managed', 20)
    expect(projection.grade).toBe('strong')
    const text = String(projection.entries[0]?.['text'])
    expect(text).not.toContain('/Users/chen')
    expect(text).not.toContain('192.168.1.9')

    h.sessions.add('sess-local', { mode: 'local' })
    const local = await h.service.sessionProjection('sess-local', 20)
    expect(local.grade).toBe('weak')
    expect(local.entries).toHaveLength(0)
    expect(local.warning).toContain('弱投影')
  })

  it('停止与归档操作产生审计，local 标记弱证据', async () => {
    const h = await harness()
    h.sessions.add('sess-local', { mode: 'local' })
    const member = await h.ctx('dev-member-token')
    await h.service.stopSession(member, 'sess-local')
    await h.service.archiveSession(member, 'sess-local')
    expect(h.sessions.cancelled).toContain('sess-local')
    expect(h.sessions.archived).toContain('sess-local')
    const events = h.store.listAudit({ action: 'session.stop' }).events
    expect(events[0]?.evidence).toBe('weak')
  })

  it('管理台拒绝写 transcript 并留痕', async () => {
    const h = await harness()
    h.sessions.add('sess-managed')
    const member = await h.ctx('dev-member-token')
    await expect(h.service.denyBoundary(member, 'sessions.entries.write', 'sess-managed')).rejects.toMatchObject({
      code: 'ADMIN_FORBIDDEN',
    })
    expect(h.store.listAudit({ action: 'boundary.denied' }).total).toBe(1)
  })
})

describe('治理域：Worker 与资源', () => {
  it('drain 未完成禁止下线，完成后允许', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(h.service.decommissionWorker(owner, 'w-chen-mbp')).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })
    await h.service.updateWorker(owner, 'w-chen-mbp', { pendingCalls: 0, leases: 0, used: 0 })
    const result = await h.service.decommissionWorker(owner, 'w-chen-mbp')
    expect(result.status).toBe('offline')
    expect(h.store.listAudit({ action: 'worker.decommission' }).total).toBe(2)
  })

  it('资源升级有引用时要求确认，锁定版本不被升级', async () => {
    const h = await harness()
    h.sessions.add('sess-r')
    const owner = await h.ctx('dev-owner-token')
    await h.service.reportMount(owner, 'res-skill-frontend-audit', { sessionId: 'sess-r', mode: 'locked' })
    await expect(
      h.service.upgradeResource(owner, 'res-skill-frontend-audit', { version: '1.5.0', acknowledge: false }),
    ).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })
    const upgraded = await h.service.upgradeResource(owner, 'res-skill-frontend-audit', {
      version: '1.5.0',
      acknowledge: true,
    })
    expect(upgraded.resource.version).toBe('1.5.0')
    const mounts = h.store.state.mounts.filter((mount) => mount.resourceId === 'res-skill-frontend-audit')
    expect(mounts[0]?.version).toBe('1.4.2')
    expect(h.store.listAudit({ action: 'resource.upgrade' }).total).toBe(2)
  })
})

describe('治理域：配额与审计导出', () => {
  it('配额超限返回 QUOTA_EXCEEDED 并带 429 语义', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await h.service.upsertQuota(owner, {
      scope: 'member',
      subject: 'u-chen',
      tokensPerMinute: 100,
      tokensPerDay: 1000,
      concurrency: 2,
      requestsPerSecond: 2,
      onExceed: 'reject-429',
    })
    await expect(
      h.service.checkQuota(owner, {
        memberId: 'u-chen',
        sessionId: 's',
        model: 'prov-deepseek/deepseek-flash',
        tokens: 500,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  it('删除配额后回落次优先策略，并写审计', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const quota = await h.service.upsertQuota(owner, {
      scope: 'member',
      subject: 'u-chen',
      tokensPerMinute: 100,
      tokensPerDay: 1000,
      concurrency: 2,
      requestsPerSecond: 2,
      onExceed: 'reject-429',
    })
    await expect(
      h.service.checkQuota(owner, {
        memberId: 'u-chen',
        sessionId: 's',
        model: 'prov-deepseek/deepseek-flash',
        tokens: 500,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })

    expect(await h.service.deleteQuota(owner, quota.id)).toEqual({ deleted: true })
    // 成员配额删除后回到 org 默认配额（120k/分），500 tokens 放行。
    const after = await h.service.checkQuota(owner, {
      memberId: 'u-chen',
      sessionId: 's',
      model: 'prov-deepseek/deepseek-flash',
      tokens: 500,
    })
    expect(after.decision.allowed).toBe(true)
    expect(after.decision.policyId).toBe('q-org-default')
    expect(h.store.listAudit({ action: 'quota.delete' }).total).toBe(1)

    await expect(h.service.deleteQuota(owner, quota.id)).rejects.toMatchObject({ code: 'ADMIN_NOT_FOUND' })
  })

  it('导出 NDJSON 并审计下载', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const record = await h.service.createExport(owner, { source: 'admin-api' })
    expect(record.count).toBeGreaterThan(0)
    const download = await h.service.downloadExport(owner, String(record.id))
    expect(download.content.split('\n').filter(Boolean).length).toBe(record.count)
    expect(h.store.listAudit({ action: 'audit.export.download' }).total).toBe(1)
  })
})

describe('治理域：技能包（S1–S7）', () => {
  it('内置技能免挂载即进入会话目录，不产生挂载记录', async () => {
    const h = await harness()
    await h.service.bootstrapSkills()
    h.sessions.add('sess-builtin', { owner: 'u-chen' })

    const catalog = await h.service.sessionSkillCatalog('sess-builtin')
    expect(catalog.map((entry) => entry.name)).toEqual(['document-outline', 'frontend-audit'])
    expect(catalog.every((entry) => entry.mode === 'follow-latest')).toBe(true)
    expect(h.store.state.mounts.filter((mount) => mount.sessionId === 'sess-builtin')).toHaveLength(0)

    const loaded = await h.service.loadSessionSkill('sess-builtin', 'document-outline')
    expect(loaded.body).toContain('公文提纲')
    // 目录之外的名字仍然拒绝：内置技能不等于「任意技能」。
    await expect(h.service.loadSessionSkill('sess-builtin', 'not-mounted')).rejects.toMatchObject({
      code: 'SKILL_NOT_MOUNTED',
    })
  })

  it('内容寻址 + 签名：加载通过；blob 被替换后校验与加载都 fail-closed', async () => {
    const content = new MemorySkillContentStore()
    const h = await harness({ skillContent: content })
    const owner = await h.ctx('dev-owner-token')
    h.sessions.add('sess-skill', { owner: 'u-owner' })

    const skill = await h.service.createSkill(owner, {
      version: '1.0.0',
      markdown: skillMarkdown('audit-demo', 'BODY-V1'),
      status: 'published',
      visibility: { allMembers: true },
    })
    expect(skill).toMatchObject({ verified: true, status: 'published', latestVersion: '1.0.0' })
    expect(skill.contentRef).toBe(skill.checksum)

    const verified = await h.service.verifySkill(owner, skill.id)
    expect(verified).toMatchObject({ ok: true, signatureValid: true, fileCount: 1 })

    await h.service.mountResource(owner, skill.id, { sessionId: 'sess-skill' })
    const catalog = await h.service.sessionSkillCatalog('sess-skill')
    expect(catalog.map((entry) => entry.name)).toEqual(['audit-demo'])
    const loaded = await h.service.loadSessionSkill('sess-skill', 'audit-demo')
    expect(loaded.body).toContain('BODY-V1')
    expect(h.store.listAudit({ action: 'skill.load', result: 'allowed' }).total).toBe(1)

    // 篡改：同一引用下的内容被替换，重算校验和必然不一致。
    const blobs = (content as unknown as { blobs: Map<string, { entry: string; files: Record<string, string> }> }).blobs
    blobs.set(String(skill.contentRef), {
      entry: 'SKILL.md',
      files: { 'SKILL.md': skillMarkdown('audit-demo', 'EVIL') },
    })
    const broken = await h.service.verifySkill(owner, skill.id)
    expect(broken.ok).toBe(false)
    expect(broken.issues.join(' ')).toMatch(/篡改/)
    await expect(h.service.loadSessionSkill('sess-skill', 'audit-demo')).rejects.toMatchObject({
      code: 'SKILL_INTEGRITY_FAILED',
    })
    expect(h.store.listAudit({ action: 'skill.load', result: 'failure' }).total).toBe(1)
  })

  it('发布新版本需确认；锁定会话不变、follow-latest 跟新并触发内核重建', async () => {
    const invalidated: string[] = []
    const h = await harness({ onSessionsInvalidated: (sessionIds) => invalidated.push(...sessionIds) })
    const owner = await h.ctx('dev-owner-token')
    h.sessions.add('sess-locked', { owner: 'u-owner' })
    h.sessions.add('sess-latest', { owner: 'u-owner' })

    const skill = await h.service.createSkill(owner, {
      version: '1.0.0',
      markdown: skillMarkdown('up-demo', 'BODY-V1'),
      status: 'published',
      visibility: { allMembers: true },
    })
    await h.service.mountResource(owner, skill.id, { sessionId: 'sess-locked' })
    await h.service.mountResource(owner, skill.id, { sessionId: 'sess-latest', mode: 'follow-latest' })
    // 挂载本身也会触发重建；这里只关心升级这次的影响面。
    invalidated.length = 0

    await expect(
      h.service.publishSkillVersion(owner, skill.id, {
        version: '2.0.0',
        markdown: skillMarkdown('up-demo', 'BODY-V2'),
      }),
    ).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })

    const published = await h.service.publishSkillVersion(owner, skill.id, {
      version: '2.0.0',
      markdown: skillMarkdown('up-demo', 'BODY-V2'),
      acknowledge: true,
    })
    expect([...published.affectedSessions].sort()).toEqual(['sess-latest', 'sess-locked'])
    expect([...invalidated].sort()).toEqual(['sess-latest', 'sess-locked'])
    expect(h.store.listAudit({ action: 'skill.upgrade', result: 'success' }).total).toBe(1)

    expect((await h.service.sessionSkillCatalog('sess-locked'))[0]?.version).toBe('1.0.0')
    expect((await h.service.sessionSkillCatalog('sess-latest'))[0]?.version).toBe('2.0.0')
    expect((await h.service.loadSessionSkill('sess-locked', 'up-demo')).body).toContain('BODY-V1')
    expect((await h.service.loadSessionSkill('sess-latest', 'up-demo')).body).toContain('BODY-V2')

    const rolled = await h.service.rollbackSkill(owner, skill.id, { version: '1.0.0', acknowledge: true })
    expect(rolled.skill.version).toBe('1.0.0')
    expect((await h.service.sessionSkillCatalog('sess-latest'))[0]?.version).toBe('1.0.0')
    expect(h.store.listAudit({ action: 'skill.rollback' }).total).toBe(1)
  })

  it('授权范围：团队可见、未授权不可见且挂载被拒并留痕；下线后目录立即剔除', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const chen = await h.ctx('dev-member-token')
    h.sessions.add('sess-team', { owner: 'u-chen' })
    h.sessions.add('sess-he', { owner: 'u-he' })

    const skill = await h.service.createSkill(owner, {
      version: '1.0.0',
      markdown: skillMarkdown('team-skill', 'TEAM'),
      status: 'published',
      visibility: { teamIds: ['team-case'] },
    })

    const chenView = await h.service.listMemberResources('u-chen')
    expect(chenView.resources.map((resource) => resource.id)).not.toContain(skill.id)
    await expect(h.service.mountResource(chen, skill.id, { sessionId: 'sess-team' })).rejects.toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
    })
    expect(h.store.listAudit({ action: 'resource.mount', result: 'denied' }).total).toBe(1)
    await expect(
      h.service.resolveSkillSelection(chen, 'u-chen', [skill.id]),
    ).rejects.toMatchObject({ code: 'RESOURCE_NOT_AUTHORIZED' })

    const heView = await h.service.listMemberResources('u-he')
    expect(heView.resources.map((resource) => resource.id)).toContain(skill.id)
    await h.service.mountResource(owner, skill.id, { sessionId: 'sess-he' })
    expect(await h.service.sessionSkillCatalog('sess-he')).toHaveLength(1)

    await h.service.updateSkill(owner, skill.id, { status: 'offline' })
    expect(await h.service.sessionSkillCatalog('sess-he')).toEqual([])
    await expect(h.service.loadSessionSkill('sess-he', 'team-skill')).rejects.toMatchObject({
      code: 'SKILL_NOT_MOUNTED',
    })
  })

  it('草稿技能不能挂载；工具描述带清单与枚举', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    h.sessions.add('sess-draft', { owner: 'u-owner' })

    const draft = await h.service.createSkill(owner, {
      version: '0.1.0',
      markdown: skillMarkdown('draft-demo', 'DRAFT'),
      visibility: { allMembers: true },
    })
    expect(draft.status).toBe('draft')
    await expect(h.service.mountResource(owner, draft.id, { sessionId: 'sess-draft' })).rejects.toMatchObject({
      code: 'RESOURCE_OFFLINE',
    })
    expect(await h.service.skillToolDescriptor('sess-draft')).toBeUndefined()

    await h.service.updateSkill(owner, draft.id, { status: 'published' })
    await h.service.mountResource(owner, draft.id, { sessionId: 'sess-draft' })
    const descriptor = await h.service.skillToolDescriptor('sess-draft')
    expect(descriptor?.name).toBe('skill')
    expect(descriptor?.description).toContain('draft-demo')
    expect(descriptor?.parameters).toMatchObject({
      properties: { name: { enum: ['draft-demo'] } },
      required: ['name'],
    })
  })

  it('通用资源登记拒绝技能包，避免覆盖内容引用与版本记录', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.upsertResource(owner, { name: 'legacy-skill', kind: 'skill', version: '1.0.0' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const skill = await h.service.createSkill(owner, {
      version: '1.0.0',
      markdown: skillMarkdown('kept-skill', 'KEEP'),
      status: 'published',
    })
    await expect(
      h.service.upsertResource(owner, { id: skill.id, name: skill.name, kind: 'skill', version: '9.9.9' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    const kept = h.store.state.resources.find((item) => item.id === skill.id)
    expect(kept?.version).toBe('1.0.0')
    expect(kept?.versions).toHaveLength(1)
    expect(kept?.contentRef).toBe(skill.contentRef)
  })
})

describe('治理域：专家（E1–E8）', () => {
  const config = (overrides: Record<string, unknown> = {}): never =>
    ({ modelId: 'prov-deepseek/deepseek-flash', systemPrompt: '你是测试专家', ...overrides }) as never

  it('草稿 → 发布：版本冻结、已发布不可原地改配置、删除只允许未发布草稿', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const created = await h.service.createExpert(owner, {
      displayName: '测试专家',
      config: config(),
    })
    expect(created).toMatchObject({ status: 'draft', version: '1.0.0', publishedVersion: null })
    expect(created.versions).toEqual([])
    expect(h.store.listAudit({ action: 'expert.create' }).total).toBe(1)

    const published = await h.service.publishExpert(owner, created.id, { message: '首次发布' })
    expect(published).toMatchObject({ status: 'published', version: '1.0.0', publishedVersion: '1.0.0' })
    expect(published.versionHistory).toHaveLength(1)
    expect(published.versionHistory[0]).toMatchObject({ current: true, modelId: 'prov-deepseek/deepseek-flash' })

    // 已发布：配置变更必须走新版本，元数据仍可更新。
    await expect(
      h.service.updateExpert(owner, created.id, {
        config: config({ systemPrompt: '原地覆盖' }),
      }),
    ).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })
    const renamed = await h.service.updateExpert(owner, created.id, { displayName: '测试专家 2', featured: true })
    expect(renamed.displayName).toBe('测试专家 2')
    expect(renamed.featured).toBe(true)

    // 重复版本号拒绝；新版本不改写历史快照。
    await expect(
      h.service.publishExpert(owner, created.id, { version: '1.0.0', config: config() }),
    ).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })
    const v2 = await h.service.publishExpert(owner, created.id, {
      version: '1.1.0',
      message: '升级口径',
      config: config({ systemPrompt: '新版提示' }),
    })
    expect(v2.versionHistory[0]?.current).toBe(true)
    expect(v2.versions.find((version) => version.version === '1.0.0')?.config.systemPrompt).toBe('你是测试专家')
    expect(v2.versions.find((version) => version.version === '1.1.0')?.config.systemPrompt).toBe('新版提示')
    expect(h.store.listAudit({ action: 'expert.publish' }).total).toBe(2)

    await expect(h.service.deleteExpert(owner, created.id)).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })

    const draftOnly = await h.service.createExpert(owner, { displayName: '可删草稿', config: config() })
    expect(await h.service.deleteExpert(owner, draftOnly.id)).toEqual({ deleted: true })
    expect(h.store.listAudit({ action: 'expert.delete' }).total).toBe(1)
  })

  it('配置校验：空提示、未知模型、未发布技能、未知工具都在写入前拒绝', async () => {
    const h = await harness({
      toolCatalog: { has: (name) => name === 'platform.echo', names: () => ['platform.echo'] },
    })
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.createExpert(owner, { displayName: '空提示', config: config({ systemPrompt: '   ' }) }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      h.service.createExpert(owner, { displayName: '未知模型', config: config({ modelId: 'missing-model' }) }),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND' })
    await expect(
      h.service.createExpert(owner, { displayName: '未知工具', config: config({ tools: ['nope'] }) }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const draftSkill = await h.service.createSkill(owner, {
      version: '0.1.0',
      markdown: skillMarkdown('expert-draft-skill'),
    })
    await expect(
      h.service.createExpert(owner, { displayName: '绑定草稿技能', config: config({ skills: [draftSkill.id] }) }),
    ).rejects.toMatchObject({ code: 'ADMIN_CONFLICT' })
  })

  it('端侧目录：广场只给已发布且授权；我的含草稿；团队授权与详情脱敏', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const expert = await h.service.createExpert(owner, {
      displayName: '团队专家',
      config: config({ systemPrompt: '团队专用提示' }),
      visibility: { teamIds: ['team-case'] },
    })

    // 草稿不进入任何人的广场。
    expect((await h.service.listMemberExperts('u-he')).experts.map((item) => item.id)).not.toContain(expert.id)
    await h.service.publishExpert(owner, expert.id)

    expect((await h.service.listMemberExperts('u-he')).experts.map((item) => item.id)).toContain(expert.id)
    expect((await h.service.listMemberExperts('u-chen')).experts.map((item) => item.id)).not.toContain(expert.id)
    const categories = (await h.service.listMemberExperts('u-he')).categories
    expect(categories).toContain('通用')

    const mine = await h.service.listMemberExperts('u-owner', { filter: 'mine' })
    expect(mine.experts.map((item) => item.id)).toContain(expert.id)

    const detail = await h.service.memberExpertDetail('u-he', expert.id)
    expect(detail.systemPrompt).toBeNull()
    expect(detail.visibilityNote).toContain('授权')
    const own = await h.service.memberExpertDetail('u-owner', expert.id)
    expect(own.systemPrompt).toBe('团队专用提示')
    expect(own.versions[0]).toMatchObject({ version: '1.0.0', current: true })

    await expect(h.service.memberExpertDetail('u-chen', expert.id)).rejects.toMatchObject({
      code: 'EXPERT_NOT_FOUND',
    })
  })

  it('会话解析：草稿 / 下架 / 越权 / 绑定技能未授权都 fail-closed 并留痕', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const expert = await h.service.createExpert(owner, {
      displayName: '受限专家',
      config: config(),
    })
    await expect(h.service.resolveExpertForSession(owner, 'u-owner', expert.id)).rejects.toMatchObject({
      code: 'EXPERT_NOT_READY',
    })

    await h.service.publishExpert(owner, expert.id)
    await expect(h.service.resolveExpertForSession(owner, 'u-chen', expert.id)).rejects.toMatchObject({
      code: 'EXPERT_NOT_AUTHORIZED',
    })

    await h.service.offlineExpert(owner, expert.id)
    await expect(h.service.resolveExpertForSession(owner, 'u-owner', expert.id)).rejects.toMatchObject({
      code: 'EXPERT_OFFLINE',
    })
    expect(h.store.listAudit({ action: 'expert.use', result: 'denied' }).total).toBeGreaterThanOrEqual(3)

    // 专家全员可见，但绑定技能只授权 team-case：u-chen（team-patrol）仍被拒。
    const skill = await h.service.createSkill(owner, {
      version: '1.0.0',
      markdown: skillMarkdown('case-only-skill'),
      status: 'published',
      visibility: { teamIds: ['team-case'] },
    })
    const limited = await h.service.createExpert(owner, {
      displayName: '技能受限专家',
      config: config({ skills: [skill.id] }),
      visibility: { allMembers: true },
    })
    await h.service.publishExpert(owner, limited.id)
    await expect(h.service.resolveExpertForSession(owner, 'u-chen', limited.id)).rejects.toMatchObject({
      code: 'SKILL_NOT_AUTHORIZED',
    })
    const resolved = await h.service.resolveExpertForSession(owner, 'u-he', limited.id)
    expect(resolved.skills.map((resource) => resource.id)).toEqual([skill.id])
  })

  it('绑定统计与版本引用：bind 累加使用量，sessionExpertRef 读 Document 绑定', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    const expert = await h.service.createExpert(owner, {
      displayName: '统计专家',
      config: config(),
      visibility: { allMembers: true },
    })
    await h.service.publishExpert(owner, expert.id)
    const resolved = await h.service.resolveExpertForSession(owner, 'u-chen', expert.id)

    const document = h.sessions.add('sess-expert', { owner: 'u-chen' })
    h.sessions.documents.set('sess-expert', { ...document, expert: { id: expert.id, version: '1.0.0' } })
    await h.service.bindExpertOnCreate(owner, 'sess-expert', 'u-chen', resolved)

    expect(await h.service.sessionExpertRef('sess-expert')).toMatchObject({
      id: expert.id,
      version: '1.0.0',
      displayName: '统计专家',
    })
    expect(h.service.expertRefOf(undefined)).toBeNull()
    const listed = h.service.listExperts()['experts'] as {
      id: string
      sessionCount: number
      uniqueMemberCount: number
    }[]
    const row = listed.find((item) => item.id === expert.id)
    expect(row).toMatchObject({ sessionCount: 1, uniqueMemberCount: 1 })
    expect(h.store.listAudit({ action: 'expert.bind', sessionId: 'sess-expert' }).total).toBe(1)
  })

  it('RBAC：成员与只读角色不能走管理端创建或发布专家', async () => {
    const h = await harness()
    const chen = await h.ctx('dev-member-token')
    const viewer = await h.ctx('dev-viewer-token')
    await expect(h.service.createExpert(chen, { displayName: 'x', config: config() })).rejects.toMatchObject({
      code: 'ADMIN_FORBIDDEN',
    })
    await expect(h.service.createExpert(viewer, { displayName: 'x', config: config() })).rejects.toMatchObject({
      code: 'ADMIN_FORBIDDEN',
    })
    const owner = await h.ctx('dev-owner-token')
    const expert = await h.service.createExpert(owner, { displayName: '权限专家', config: config() })
    await expect(h.service.publishExpert(chen, expert.id)).rejects.toMatchObject({ code: 'ADMIN_FORBIDDEN' })
  })
})

describe('权限模式（设计 §5）', () => {
  it('策略默认放开两个预设；非法模式与策略关闭的模式都被拒绝并审计', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')

    expect(h.service.permissionModesFor('member').map((item) => [item.id, item.allowed])).toEqual([
      ['default', true],
      ['full-access', true],
    ])

    await expect(
      h.service.guard.assertSessionCreate({
        owner: 'u-chen',
        model: 'prov-deepseek/deepseek-flash',
        permissionMode: 'root' as never,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_MODE_INVALID' })

    await h.service.updatePermissionPolicy(owner, { allowedModes: ['default'] })
    await expect(
      h.service.guard.assertSessionCreate({
        owner: 'u-chen',
        model: 'prov-deepseek/deepseek-flash',
        permissionMode: 'full-access',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_MODE_DENIED' })

    expect(h.service.permissionModesFor('member')[1]).toMatchObject({ allowed: false })
    expect(h.store.listAudit({ action: 'session.permission.denied' }).total).toBeGreaterThanOrEqual(2)
  })

  it('高合规会话拒绝 full-access，默认权限仍可用', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    h.sessions.add('sess-permission', { owner: 'u-chen' })
    await h.service.annotateSession(owner, 'sess-permission', { complianceTier: 'high' })

    await expect(
      h.service.assertPermissionChange({
        sessionId: 'sess-permission',
        owner: 'u-chen',
        role: 'member',
        mode: 'full-access',
        complianceTier: 'high',
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_MODE_DENIED' })

    await expect(
      h.service.assertPermissionChange({
        sessionId: 'sess-permission',
        owner: 'u-chen',
        role: 'member',
        mode: 'default',
        complianceTier: 'high',
      }),
    ).resolves.toBeUndefined()
  })

  it('工具 PEP：默认模式拒绝越界读写与放宽参数，full-access 放行', async () => {
    const h = await harness()
    h.sessions.add('sess-pep', { owner: 'u-chen' })
    const cwd = '/Users/chen/secret-workspace'

    const outside = await h.service.authorizeToolCall({
      sessionId: 'sess-pep',
      callId: 'call-1',
      tool: 'read',
      trustLevel: 'trusted',
      placement: 'in-process',
      paramsSummary: '{}',
      args: { path: '/etc/passwd' },
    })
    expect(outside).toMatchObject({ decision: 'deny', code: 'PERMISSION_MODE_DENIED' })
    expect(h.store.listAudit({ action: 'tool.permission.denied', sessionId: 'sess-pep' }).total).toBe(1)

    const inside = await h.service.authorizeToolCall({
      sessionId: 'sess-pep',
      callId: 'call-2',
      tool: 'read',
      trustLevel: 'trusted',
      placement: 'in-process',
      paramsSummary: '{}',
      args: { path: `${cwd}/notes/a.md` },
    })
    expect(inside.decision).toBe('deny')
    expect((inside as { code?: string }).code).not.toBe('PERMISSION_MODE_DENIED')

    const escalation = await h.service.authorizeToolCall({
      sessionId: 'sess-pep',
      callId: 'call-3',
      tool: 'write',
      trustLevel: 'trusted',
      placement: 'in-process',
      paramsSummary: '{}',
      args: { path: `${cwd}/a.md`, sandbox_permissions: 'danger-full-access' },
    })
    expect(escalation).toMatchObject({ decision: 'deny', code: 'PERMISSION_MODE_DENIED' })

    const shell = await h.service.authorizeToolCall({
      sessionId: 'sess-pep',
      callId: 'call-4',
      tool: 'bash',
      trustLevel: 'trusted',
      placement: 'in-process',
      paramsSummary: '{}',
      args: { command: 'cat /etc/passwd' },
    })
    expect(shell).toMatchObject({ decision: 'deny', code: 'PERMISSION_MODE_DENIED' })

    const document = h.sessions.documents.get('sess-pep') as SessionDocument
    h.sessions.documents.set('sess-pep', { ...document, permissionMode: 'full-access' })
    const allowed = await h.service.authorizeToolCall({
      sessionId: 'sess-pep',
      callId: 'call-5',
      tool: 'read',
      trustLevel: 'trusted',
      placement: 'in-process',
      paramsSummary: '{}',
      args: { path: '/etc/passwd' },
    })
    expect(allowed.decision).toBe('deny')
    expect((allowed as { code?: string }).code).not.toBe('PERMISSION_MODE_DENIED')
  })
})
