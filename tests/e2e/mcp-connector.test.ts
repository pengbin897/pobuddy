import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AttachClient, getJson, postJson, startTestPlatform, waitForEntries, type TestPlatform } from './helpers.ts'
import { asSessionId } from '@pobuddy/protocol'

/**
 * M1–M7 验收：连接器登记 → 测试连接 → 连接 → 工具出现在模型工具集并执行；
 * 断连/超时/越权 fail-closed；凭证明文不出现在接口与审计。
 */
const OWNER = 'dev-owner-token'
const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-mock-server.mjs', import.meta.url))
const CONNECTOR_TOKEN = 'mcp-secret-token-4321'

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

async function client(
  test: TestPlatform,
  memberId: string,
  path: string,
  init: { method?: string } = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'x-pobuddy-user': memberId },
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function createConnector(
  test: TestPlatform,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  const created = await admin(test, '/admin/api/connectors', {
    method: 'POST',
    body: {
      name: 'Mock 连接器',
      serverName: 'mock',
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      toolCallTimeoutMs: 2_000,
      visibility: { allMembers: true },
      ...overrides,
    },
  })
  expect(created.status).toBe(201)
  return created.json
}

async function connectWithSecret(test: TestPlatform, connector: any): Promise<any> {
  const secret = await admin(test, `/admin/api/connectors/${connector.id}/secret`, {
    method: 'PUT',
    body: { token: CONNECTOR_TOKEN },
  })
  expect(secret.status).toBe(200)
  expect(secret.json.credentialHint).toBe('••••4321')
  const connected = await admin(test, `/admin/api/connectors/${connector.id}/connect`, { method: 'POST' })
  expect(connected.status).toBe(200)
  expect(connected.json.status).toBe('connected')
  return connected.json
}

async function createSession(test: TestPlatform, owner: string, tools: string[]): Promise<string> {
  const created = await postJson(test.platform.url, '/sessions', {
    owner,
    model: 'test-model',
    cwd: '/tmp',
    tools,
  })
  expect(created.status).toBe(201)
  return created.json.sessionId
}

async function runTurn(test: TestPlatform, sessionId: string, text: string, memberId = 'u-chen'): Promise<any[]> {
  const clientNode = await AttachClient.connect(test.platform, {
    type: 'hello',
    sessionId: asSessionId(sessionId),
    role: 'editor',
    memberId,
  })
  await clientNode.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
  clientNode.send({ type: 'submit', submissionId: 'sub-1' as never, input: { text } })
  await clientNode.waitFor(
    (frames) =>
      frames.some(
        (frame) =>
          frame.type === 'event' &&
          frame.event.kind === 'entries' &&
          frame.event.entries.some((entry) => entry.type === 'tool.result'),
      ),
  )
  const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=200`)
  clientNode.close()
  return page.json.entries
}

describe('M1–M7 连接器 / MCP', () => {
  it('连接后 MCP 工具进入模型工具集并执行，结果与审计落库', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'mcp__mock__echo', arguments: { text: 'mcp-hi' } }] },
        { text: '工具已完成' },
      ],
      clientApp: { enabled: true },
    })
    try {
      const connector = await createConnector(test)

      const probed = await admin(test, `/admin/api/connectors/${connector.id}/probe`, { method: 'POST' })
      expect(probed.status).toBe(200)
      expect(probed.json).toMatchObject({ ok: true, toolCount: 4 })
      expect(probed.json.tools.map((tool: any) => tool.rawName)).toContain('echo')

      await connectWithSecret(test, connector)

      const listed = await admin(test, '/admin/api/connectors')
      const view = listed.json.connectors.find((item: any) => item.id === connector.id)
      expect(view).toMatchObject({ status: 'connected', connected: true, toolCount: 4 })
      expect(view.credentialHint).toBe('••••4321')

      const capabilities = await admin(test, '/admin/api/capabilities')
      const echoCapability = capabilities.json.capabilities.find((item: any) => item.name === 'mcp__mock__echo')
      expect(echoCapability).toMatchObject({ trustLevel: 'trusted', enabled: true })

      const sessionId = await createSession(test, 'u-chen', ['mcp__mock__echo'])
      const entries = await runTurn(test, sessionId, '调用 MCP 工具')
      await waitForEntries(test.platform.url, sessionId, 4)

      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'mcp__mock__echo', ok: true })
      expect(String(toolResult.data.summary)).toContain('echo:mcp-hi')

      // 模型只看到本会话声明的 MCP 工具（其余 3 个连接器工具不暴露）。
      expect(test.script.received[0]?.tools?.map((tool) => tool.name)).toEqual(['mcp__mock__echo'])

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&limit=50`)
      const actions = audit.json.events.map((event: any) => event.action)
      expect(actions).toContain('tool.authorize')
      expect(actions).toContain('tool.result')
      expect(actions).toContain('connector.tool.token')
      const tokenEvent = audit.json.events.find((event: any) => event.action === 'connector.tool.token')
      expect(tokenEvent.detail).toMatchObject({ tokenId: expect.any(String), tool: 'mcp__mock__echo' })

      // 凭证明文不出现在任何管理端响应或审计里。
      const serialized = JSON.stringify(listed.json) + JSON.stringify(audit.json)
      expect(serialized).not.toContain(CONNECTOR_TOKEN)
    } finally {
      await test.close()
    }
  })

  it('断开连接器后调用返回结构化失败并审计；未注册工具创建会话即被拒', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'mcp__mock__echo', arguments: { text: 'after-disconnect' } }] },
        { text: '已失败' },
      ],
    })
    try {
      const unregistered = await postJson(test.platform.url, '/sessions', {
        owner: 'u-chen',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['mcp__mock__echo'],
      })
      expect(unregistered.status).toBe(400)
      expect(unregistered.json.error.code).toBe('BAD_REQUEST')

      const connector = await createConnector(test)
      await connectWithSecret(test, connector)
      const sessionId = await createSession(test, 'u-chen', ['mcp__mock__echo'])

      const disconnected = await admin(test, `/admin/api/connectors/${connector.id}/disconnect`, { method: 'POST' })
      expect(disconnected.status).toBe(200)
      expect(disconnected.json.status).toBe('disconnected')

      const entries = await runTurn(test, sessionId, '断连后调用')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ ok: false, errorCode: 'CONNECTOR_NOT_CONNECTED' })

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&action=tool.route&limit=10`)
      expect(audit.json.events[0].detail).toMatchObject({ code: 'CONNECTOR_NOT_CONNECTED' })
    } finally {
      await test.close()
    }
  })

  it('越权：未授权成员的工具调用被拒，端侧不返回；本人断开即时生效', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'mcp__mock__echo', arguments: { text: 'denied' } }] },
        { text: '已失败' },
      ],
      clientApp: { enabled: true },
    })
    try {
      const connector = await createConnector(test, { visibility: { allMembers: false, memberIds: ['u-admin'] } })
      await connectWithSecret(test, connector)

      const sessionId = await createSession(test, 'u-chen', ['mcp__mock__echo'])
      const entries = await runTurn(test, sessionId, '越权调用')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ ok: false, errorCode: 'CONNECTOR_NOT_AUTHORIZED' })

      const forbidden = await client(test, 'u-chen', '/app/api/connectors')
      expect(forbidden.status).toBe(200)
      expect(forbidden.json.connectors).toEqual([])
      const allowed = await client(test, 'u-admin', '/app/api/connectors?filter=connected')
      expect(allowed.json.connectors.map((item: any) => item.id)).toEqual([connector.id])
      expect(allowed.json.connectors[0]).not.toHaveProperty('url')
      expect(allowed.json.connectors[0]).not.toHaveProperty('command')

      // 管理员把授权范围放开后，成员可见并可断开；断开立即影响工具受理。
      const granted = await admin(test, `/admin/api/connectors/${connector.id}/visibility`, {
        method: 'PUT',
        body: { allMembers: true },
      })
      expect(granted.status).toBe(200)
      const visible = await client(test, 'u-chen', '/app/api/connectors')
      expect(visible.json.connectors.map((item: any) => item.id)).toEqual([connector.id])

      const cut = await client(test, 'u-chen', `/app/api/connectors/${connector.id}/disconnect`, { method: 'POST' })
      expect(cut.status).toBe(200)
      expect(cut.json.disconnectedByMember).toBe(true)
      const after = await client(test, 'u-chen', '/app/api/connectors')
      expect(after.json.connectors).toEqual([])

      const audit = await admin(test, '/admin/api/audit?action=connector.member.disconnect&limit=10')
      expect(audit.json.events.length).toBeGreaterThan(0)
    } finally {
      await test.close()
    }
  })

  it('工具调用超时返回 MCP_TIMEOUT 结构化失败', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-1', name: 'mcp__mock__slow', arguments: { ms: 5_000 } }] },
        { text: '已超时' },
      ],
    })
    try {
      const connector = await createConnector(test, { toolCallTimeoutMs: 1_000 })
      await connectWithSecret(test, connector)
      const sessionId = await createSession(test, 'u-chen', ['mcp__mock__slow'])
      const entries = await runTurn(test, sessionId, '慢调用')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ ok: false, errorCode: 'MCP_TIMEOUT' })
    } finally {
      await test.close()
    }
  })
})
