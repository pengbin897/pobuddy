import { describe, expect, it } from 'vitest'
import { createEchoTool } from '@pobuddy/control-plane'
import { asSessionId } from '@pobuddy/protocol'
import { AttachClient, getJson, postJson, startTestPlatform, waitForEntries, type TestPlatform } from './helpers.ts'

const OWNER = 'dev-owner-token'

async function admin(
  test: TestPlatform,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { authorization: `Bearer ${OWNER}` }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function registerEchoCapability(test: TestPlatform): Promise<void> {
  const registered = await admin(test, '/admin/api/capabilities', {
    method: 'POST',
    body: { name: 'platform.echo', trustLevel: 'trusted' },
  })
  expect(registered.status).toBe(200)
}

async function entriesOf(test: TestPlatform, sessionId: string): Promise<any[]> {
  const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=200`)
  return page.json.entries
}

/** 轮询管理台账，等某个会话出现 pending 审批（挂起由模型调用触发，异步出现）。 */
async function waitForApproval(test: TestPlatform, sessionId: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pending = await admin(test, '/admin/api/approvals?status=pending')
    const approval = pending.json.approvals?.find((item: any) => item.sessionId === sessionId)
    if (approval !== undefined) return approval
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not produce a pending approval within ${timeoutMs}ms`)
}

/**
 * G1–G4 / G3a 验收：声明 → 模型可见/可调用 → ExecHost 执行 → tool.result 落库 → 审计；
 * 审批命中时挂起 turn，批准/拒绝/取消后解挂。
 * 不依赖外网：模型侧仍是 ScriptedUpstream，工具侧是进程内 echo。
 */
describe('G1–G4 工具执行链路', () => {
  it('声明工具后执行成功，结果与审计一致落库', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'hi-tool' } }] },
        { text: '工具已完成' },
      ],
      tools: [createEchoTool()],
    })
    try {
      await registerEchoCapability(test)
      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      expect(created.status).toBe(201)
      const sessionId = created.json.sessionId

      const client = await AttachClient.connect(test.platform, {
        type: 'hello',
        sessionId: asSessionId(sessionId),
        role: 'editor',
      })
      await client.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
      client.send({ type: 'submit', submissionId: 'sub-1' as never, input: { text: '调用工具' } })
      await client.waitFor(
        (frames) =>
          frames.some(
            (frame) =>
              frame.type === 'event' &&
              frame.event.kind === 'entries' &&
              frame.event.entries.some((entry) => entry.type === 'tool.result'),
          ),
      )
      await waitForEntries(test.platform.url, sessionId, 4)

      const entries = await entriesOf(test, sessionId)
      expect(entries.map((entry) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
        'tool.result',
        'assistant.message',
      ])
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'platform.echo', ok: true })
      expect(String(toolResult.data.summary)).toContain('hi-tool')

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&limit=50`)
      expect(audit.status).toBe(200)
      const actions = audit.json.events.map((event: { action: string }) => event.action)
      expect(actions).toContain('tool.authorize')
      expect(actions).toContain('tool.result')
      const resultEvent = audit.json.events.find((event: { action: string }) => event.action === 'tool.result')
      expect(resultEvent.result).toBe('allowed')
      expect(resultEvent.detail).toMatchObject({ callId: 'call-1', ok: true })

      // 未声明的工具不会出现在模型工具集：网关请求里只有声明过的工具。
      expect(test.script.received[0]?.tools?.map((tool) => tool.name)).toEqual(['platform.echo'])
      client.close()
    } finally {
      await test.close()
    }
  })

  it('未注册能力 fail-closed，工具结果带结构化错误码', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'x' } }] },
        { text: '已失败' },
      ],
      tools: [createEchoTool()],
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      const sessionId = created.json.sessionId
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '调用' })
      await waitForEntries(test.platform.url, sessionId, 4)

      const entries = await entriesOf(test, sessionId)
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_REGISTERED' })

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&action=tool.route&limit=10`)
      expect(audit.json.events.length).toBeGreaterThan(0)
      expect(audit.json.events[0].detail).toMatchObject({ code: 'CAPABILITY_NOT_REGISTERED' })
    } finally {
      await test.close()
    }
  })

  it('审批策略命中时挂起当前 turn，批准后原调用继续执行且审批被兑换', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'need-approval' } }] },
        { text: '审批后执行成功' },
      ],
      tools: [createEchoTool()],
    })
    try {
      await registerEchoCapability(test)
      const policy = await admin(test, '/admin/api/policies/approval', {
        method: 'PUT',
        body: { toolPatterns: ['platform.echo'] },
      })
      expect(policy.status).toBe(200)

      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      const sessionId = created.json.sessionId

      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '调用工具' })
      const approval = await waitForApproval(test, sessionId)

      // 挂起中：模型已发出工具调用，但没有 tool.result（同一 turn 仍在等待决策）。
      await waitForEntries(test.platform.url, sessionId, 2)
      const suspended = await entriesOf(test, sessionId)
      expect(suspended.map((entry) => entry.type)).toEqual(['user.message', 'assistant.message'])
      expect(suspended[1].data.toolCalls).toMatchObject([{ callId: 'call-1', tool: 'platform.echo' }])

      const decided = await admin(test, `/admin/api/approvals/${approval.id}/decide`, {
        method: 'POST',
        body: { decision: 'approve', reason: '验收用例' },
      })
      expect(decided.status).toBe(200)
      expect(decided.json.status).toBe('approved')

      // 解挂后同一个 call 直接执行，模型无需重试。
      await waitForEntries(test.platform.url, sessionId, 4)
      const entries = await entriesOf(test, sessionId)
      expect(entries.map((entry) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
        'tool.result',
        'assistant.message',
      ])
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ callId: 'call-1', tool: 'platform.echo', ok: true })
      expect(String(toolResult.data.summary)).toContain('need-approval')

      const approved = await admin(test, '/admin/api/approvals?status=approved')
      const redeemed = approved.json.approvals.find((item: any) => item.id === approval.id)
      expect(redeemed?.redeemedAt).toBeTruthy()

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&action=tool.authorize&limit=20`)
      const allowed = audit.json.events.find((event: any) => event.result === 'allowed' && event.detail?.approvalId === approval.id)
      expect(allowed).toBeDefined()
    } finally {
      await test.close()
    }
  })

  it('审批拒绝时解挂并返回结构化错误，工具不执行', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'reject-me' } }] },
        { text: '审批被拒绝' },
      ],
      tools: [createEchoTool()],
    })
    try {
      await registerEchoCapability(test)
      const policy = await admin(test, '/admin/api/policies/approval', {
        method: 'PUT',
        body: { toolPatterns: ['platform.echo'] },
      })
      expect(policy.status).toBe(200)

      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      const sessionId = created.json.sessionId

      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '调用工具' })
      const approval = await waitForApproval(test, sessionId)
      const decided = await admin(test, `/admin/api/approvals/${approval.id}/decide`, {
        method: 'POST',
        body: { decision: 'deny', reason: '验收：不允许' },
      })
      expect(decided.status).toBe(200)
      expect(decided.json.status).toBe('denied')

      await waitForEntries(test.platform.url, sessionId, 4)
      const entries = await entriesOf(test, sessionId)
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ callId: 'call-1', ok: false, errorCode: 'APPROVAL_REJECTED' })
      expect(entries.map((entry) => entry.type)).toEqual([
        'user.message',
        'assistant.message',
        'tool.result',
        'assistant.message',
      ])

      const denied = await admin(test, '/admin/api/approvals?status=denied')
      expect(denied.json.approvals.some((item: any) => item.id === approval.id)).toBe(true)
    } finally {
      await test.close()
    }
  })

  it('挂起期间取消 turn：解挂为 aborted，pending 审批撤回', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'cancel-me' } }] },
        { text: '不会到达' },
      ],
      tools: [createEchoTool()],
    })
    try {
      await registerEchoCapability(test)
      const policy = await admin(test, '/admin/api/policies/approval', {
        method: 'PUT',
        body: { toolPatterns: ['platform.echo'] },
      })
      expect(policy.status).toBe(200)

      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      const sessionId = created.json.sessionId

      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '调用工具' })
      const approval = await waitForApproval(test, sessionId)
      await postJson(test.platform.url, `/sessions/${sessionId}/cancel`, {})
      await waitForEntries(test.platform.url, sessionId, 3)

      const entries = await entriesOf(test, sessionId)
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ callId: 'call-1', ok: false, errorCode: 'ABORTED_BEFORE_DISPATCH' })

      const denied = await admin(test, '/admin/api/approvals?status=denied')
      expect(denied.json.approvals.some((item: any) => item.id === approval.id)).toBe(true)
      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&action=approval.cancelled&limit=10`)
      expect(audit.json.events.length).toBeGreaterThan(0)
    } finally {
      await test.close()
    }
  })

  it('挂起未决时关闭平台：取消挂起并有界收尾', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'platform.echo', arguments: { text: 'close-while-pending' } }] },
        { text: '不会到达' },
      ],
      tools: [createEchoTool()],
    })
    let closed = false
    try {
      await registerEchoCapability(test)
      const policy = await admin(test, '/admin/api/policies/approval', {
        method: 'PUT',
        body: { toolPatterns: ['platform.echo'] },
      })
      expect(policy.status).toBe(200)

      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      const sessionId = created.json.sessionId
      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '调用工具' })
      await waitForApproval(test, sessionId)

      const startedAt = Date.now()
      await test.close()
      closed = true
      expect(Date.now() - startedAt).toBeLessThan(8_000)
    } finally {
      if (!closed) await test.close()
    }
  })

  it('会话级声明与功能开关都在创建时拦截', async () => {
    const test = await startTestPlatform({
      turns: [{ text: 'unused' }],
      tools: [createEchoTool()],
    })
    try {
      const unknown = await postJson(test.platform.url, '/sessions', {
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.missing'],
      })
      expect(unknown.status).toBe(400)
      expect(unknown.json.error.code).toBe('BAD_REQUEST')

      const disabled = await admin(test, '/admin/api/system/settings', {
        method: 'PUT',
        body: { featureFlags: { 'tools.execute': false } },
      })
      expect(disabled.status).toBe(200)
      const blocked = await postJson(test.platform.url, '/sessions', {
        owner: 'alice',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.echo'],
      })
      expect(blocked.status).toBe(403)
      expect(blocked.json.error.code).toBe('ADMIN_POLICY_DENIED')

      const audit = await admin(test, '/admin/api/audit?action=session.create.tools&limit=10')
      expect(audit.json.events.length).toBeGreaterThan(0)
    } finally {
      await test.close()
    }
  })
})
