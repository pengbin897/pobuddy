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
import { GovernanceService } from './service.ts'
import { GovernanceStore } from './store.ts'
import type { RequestContext } from './types.ts'

const T0 = Date.parse('2026-12-23T00:00:00.000Z')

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
      agent: { model: 'deepseek-chat', tools: [], cwd: '/Users/chen/secret-workspace' },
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

async function harness(): Promise<Harness> {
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
})

describe('治理域：门禁与降级', () => {
  it('只读降级拒绝新建会话与提交', async () => {
    const h = await harness()
    h.sessions.add('sess-x')
    const owner = await h.ctx('dev-owner-token')
    await h.service.updateSystemState(owner, 'read-only')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-chat' }),
    ).rejects.toMatchObject({ code: 'ADMIN_READ_ONLY' })
    await expect(h.service.guard.assertSubmit('sess-x')).rejects.toMatchObject({ code: 'ADMIN_READ_ONLY' })
    await h.service.updateSystemState(owner, 'normal')
    await expect(h.service.guard.assertSubmit('sess-x')).resolves.toBeUndefined()
  })

  it('个人模式默认关闭，开启后只允许白名单成员', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-chat', executionMode: 'local' }),
    ).rejects.toMatchObject({ code: 'ADMIN_POLICY_DENIED' })

    await h.service.updatePersonalPolicy(owner, { enabled: true, allowedMembers: ['u-chen'] })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-chat', executionMode: 'local' }),
    ).resolves.toBeUndefined()
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-he', model: 'deepseek-chat', executionMode: 'local' }),
    ).rejects.toMatchObject({ code: 'ADMIN_POLICY_DENIED' })
  })

  it('模型目录与可见性在门禁生效：未知模型、未授权、停用都被拒', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'other-model' }),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_FOUND' })

    // deepseek-reasoner 种子只授权给 u-chen；u-he 看不到。
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-he', model: 'deepseek-reasoner' }),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_VISIBLE' })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-reasoner' }),
    ).resolves.toBeUndefined()

    // 需要工具的会话不能选不支持工具的模型。
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-reasoner', tools: ['fs.read'] }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })

    await h.service.setModelStatus(owner, 'deepseek-chat', 'disabled')
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'deepseek-chat' }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })

    const denied = h.store.listAudit({ action: 'model.select.denied' })
    expect(denied.total).toBeGreaterThanOrEqual(4)
  })

  it('Provider 未就绪时其模型不可用于新建', async () => {
    const h = await harness()
    const owner = await h.ctx('dev-owner-token')
    // prov-internal 未配密钥 → qwen 模型即使已授权也不可用。
    await h.service.setModelVisibility(owner, 'qwen2.5-32b-instruct', { allMembers: true })
    await expect(
      h.service.guard.assertSessionCreate({ owner: 'u-chen', model: 'qwen2.5-32b-instruct' }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' })
    const models = h.service.listMemberModels('u-chen')
    expect(models.models.map((model) => model.id)).not.toContain('qwen2.5-32b-instruct')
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
        model: 'deepseek-chat',
        tokens: 500,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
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
