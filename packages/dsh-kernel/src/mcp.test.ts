import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { McpRuntime, mcpPublicToolName, mcpServerNameOf, type McpServerSpec } from './mcp.ts'

const FIXTURE = fileURLToPath(new URL('../../../tests/e2e/fixtures/mcp-mock-server.mjs', import.meta.url))
const TOKEN = 'super-secret-token-9876'

function spec(overrides: Partial<McpServerSpec> = {}): McpServerSpec {
  return {
    connectorId: 'cnr-test',
    serverName: 'mock',
    transport: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    headers: { authorization: `Bearer ${TOKEN}` },
    toolCallTimeoutMs: 2_000,
    ...overrides,
  }
}

describe('MCP 运行时（M1/M5）', () => {
  let runtime: McpRuntime | null = null

  afterEach(async () => {
    await runtime?.close()
    runtime = null
  })

  it('模型可见名确定性且符合函数名约束', () => {
    expect(mcpPublicToolName('mock', 'echo')).toBe('mcp__mock__echo')
    expect(mcpPublicToolName('mock', 'read file')).toBe(mcpPublicToolName('mock', 'read file'))
    expect(mcpPublicToolName('mock', 'read file')).not.toBe('mcp__mock__read file')
    const long = mcpPublicToolName('mock', 'x'.repeat(120))
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(mcpServerNameOf('mcp__mock__echo')).toBe('mock')
    expect(mcpServerNameOf('platform.echo')).toBeNull()
  })

  it('测试连接返回工具清单与服务器信息', async () => {
    runtime = new McpRuntime({ ctx: new Context() })
    const result = await runtime.probe(spec())
    expect(result.ok).toBe(true)
    expect(result.tools.map((tool) => tool.rawName)).toEqual(['echo', 'slow', 'fail', 'whoami'])
    expect(result.tools[0]?.name).toBe('mcp__mock__echo')
    expect(result.tools[0]?.parameters).toMatchObject({ type: 'object' })
    expect(result.serverInfo).toEqual({ name: 'pobuddy-mock-mcp', version: '1.0.0' })
  })

  it('连接后调用成功，MCP 结果转换为文本；失败结果是结构化错误', async () => {
    runtime = new McpRuntime({ ctx: new Context() })
    const connected = await runtime.connect(spec())
    expect(connected.ok).toBe(true)
    expect(runtime.status('cnr-test')).toBe('connected')

    const echo = await runtime.invoke('cnr-test', 'mcp__mock__echo', { text: 'hello' })
    expect(echo).toMatchObject({ ok: true, output: { text: 'echo:hello' } })

    const failed = await runtime.invoke('cnr-test', 'mcp__mock__fail', {})
    expect(failed.ok).toBe(false)
    expect(failed.error?.code).toBe('MCP_TOOL_FAILED')

    const whoami = await runtime.invoke('cnr-test', 'mcp__mock__whoami', {})
    expect(JSON.stringify(whoami)).not.toContain(TOKEN)
  })

  it('调用超时返回 MCP_TIMEOUT，取消返回 MCP_ABORTED', async () => {
    runtime = new McpRuntime({ ctx: new Context() })
    // 小预算只约束单次调用：握手与列工具仍用独立预算，否则连接会被误判为失败。
    const connected = await runtime.connect(spec({ toolCallTimeoutMs: 300 }))
    expect(connected.ok).toBe(true)
    const timedOut = await runtime.invoke('cnr-test', 'mcp__mock__slow', { ms: 5_000 })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.error?.code).toBe('MCP_TIMEOUT')

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const aborted = await runtime.invoke('cnr-test', 'mcp__mock__slow', { ms: 5_000 }, controller.signal)
    expect(aborted.ok).toBe(false)
    expect(aborted.error?.code).toBe('MCP_ABORTED')
  })

  it('断开后调用 fail-closed，连接失败保留脱敏原因', async () => {
    runtime = new McpRuntime({ ctx: new Context() })
    await runtime.connect(spec())
    await runtime.disconnect('cnr-test')
    expect(runtime.status('cnr-test')).toBe('disconnected')
    const after = await runtime.invoke('cnr-test', 'mcp__mock__echo', { text: 'x' })
    expect(after.ok).toBe(false)
    expect(after.error?.code).toBe('CONNECTOR_NOT_CONNECTED')

    const broken = await runtime.connect(
      spec({ connectorId: 'cnr-broken', serverName: 'broken', env: { MCP_MOCK_STARTUP_FAIL: '1' } }),
    )
    expect(broken.ok).toBe(false)
    expect(broken.message).not.toContain(TOKEN)
  })
})
