import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Context } from '@deepseek-ai/cordis'
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client'
import type { ExecHost, ExecInvokeRequest, ExecInvokeResult, JsonObject, SessionId } from '@pobuddy/protocol'

/**
 * MCP 连接器运行时（M1/M4/M5/M7）。
 *
 * 职责边界：
 * - 本模块是全仓唯一直接 import `@modelcontextprotocol` 与 `@deepseek-ai/dsh-mcp-client` 的位置；
 * - 连接池按连接器 ID 持有，调用走 MCP 协议；工具注册与治理（能力、审批、审计）不在本模块；
 * - 超时、取消、断连都必须变成结构化失败，交给 `KernelToolRuntime` 落成 `tool.result.errorCode`。
 *
 * 命名契约：模型可见名为 `mcp__<serverName>__<rawName>`（与 `dsh-mcp-client` 的
 * `publicToolName` 同规则：非法字符替换、超 64 字符附 12 位哈希后缀）。
 */
export interface McpServerSpec {
  readonly connectorId: string
  readonly serverName: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly command?: string | null
  readonly args?: readonly string[]
  readonly cwd?: string | null
  readonly url?: string | null
  /** 已解密的请求头；只在进程内使用，永不落库。 */
  readonly headers?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly toolCallTimeoutMs?: number
}

export interface McpToolInfo {
  readonly name: string
  readonly rawName: string
  readonly description: string
  readonly parameters: JsonObject
}

export interface McpToolOutcome {
  readonly ok: boolean
  readonly tools: readonly McpToolInfo[]
  readonly serverInfo: { readonly name: string; readonly version: string } | null
  readonly durationMs: number
  /** 已脱敏的失败原因；成功为 null。 */
  readonly message: string | null
}

export interface McpCallOutcome {
  readonly ok: boolean
  readonly output?: JsonObject
  readonly error?: { readonly code: string; readonly message: string }
}

export interface McpRuntimeOptions {
  readonly ctx: Context
  readonly logger?: (line: string) => void
  /** 默认单次调用预算；连接器可覆盖。 */
  readonly defaultToolCallTimeoutMs?: number
}

interface McpConnection {
  readonly spec: McpServerSpec
  readonly client: Client
  /** 模型可见名 → MCP 原始工具名。 */
  readonly toolNames: Map<string, string>
  closed: boolean
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000
/**
 * 连接/探测的握手预算：与工具调用预算解耦。
 * 工具调用预算可低至 1s（治理域下限），若拿它做握手超时，起进程/列工具会被误判为连接失败。
 */
const CONNECT_TIMEOUT_MS = 10_000
const MAX_MESSAGE_CHARS = 400

/** `mcp__<serverName>__<rawName>`；非法字符替换，超长附哈希，保证确定性。 */
export function mcpPublicToolName(serverName: string, rawName: string): string {
  const base = `mcp__${serverName}__${rawName}`
  const cleaned = base.replace(/[^A-Za-z0-9_-]/g, '-')
  if (cleaned === base && cleaned.length <= 64) return cleaned
  const hash = createHash('sha256').update(`${serverName}\u0000${rawName}`).digest('hex').slice(0, 12)
  return `${cleaned.slice(0, 51)}_${hash}`
}

/** 从工具名前缀反推 serverName：`mcp__<server>__<raw>`。 */
export function mcpServerNameOf(tool: string): string | null {
  if (!tool.startsWith('mcp__')) return null
  const rest = tool.slice('mcp__'.length)
  const separator = rest.indexOf('__')
  if (separator <= 0) return null
  return rest.slice(0, separator)
}

export class McpRuntime {
  private readonly ctx: Context
  private readonly log: (line: string) => void
  private readonly defaultTimeout: number
  private readonly connections = new Map<string, McpConnection>()
  private host: McpClientHost | undefined
  private hostFailed = false

  constructor(options: McpRuntimeOptions) {
    this.ctx = options.ctx
    this.log = options.logger ?? (() => undefined)
    this.defaultTimeout = options.defaultToolCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
  }

  /** `dsh-mcp-client` 的配置校验（serverName、超时、transport 字段）。 */
  validate(spec: McpServerSpec): void {
    const host = this.ensureHost()
    if (host === undefined) return
    const timeout = spec.toolCallTimeoutMs ?? this.defaultTimeout
    const input =
      spec.transport === 'stdio'
        ? {
            transport: 'stdio' as const,
            serverName: spec.serverName,
            command: spec.command ?? '',
            args: [...(spec.args ?? [])],
            ...(spec.cwd === null || spec.cwd === undefined ? {} : { cwd: spec.cwd }),
            env: { ...(spec.env ?? {}) },
            toolCallTimeoutMs: timeout,
            expandTemplates: false,
            failOnStartupError: true,
          }
        : {
            transport: 'streamable-http' as const,
            serverName: spec.serverName,
            url: spec.url ?? '',
            headers: { ...(spec.headers ?? {}) },
            toolCallTimeoutMs: timeout,
            expandTemplates: false,
            failOnStartupError: true,
          }
    host.validate(input, ['connectors', spec.connectorId])
  }

  /** 测试连接：一次连接 + 列工具 + 关闭，不占用连接池。 */
  async probe(spec: McpServerSpec, signal?: AbortSignal): Promise<McpToolOutcome> {
    const startedAt = Date.now()
    let client: Client | undefined
    try {
      this.validate(spec)
      client = this.createClient(spec)
      await client.connect(this.createTransport(spec), {
        timeout: CONNECT_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      })
      const tools = await this.listTools(client, spec)
      const version = client.getServerVersion()
      return {
        ok: true,
        tools,
        serverInfo:
          version === undefined ? null : { name: String(version.name ?? 'mcp'), version: String(version.version ?? '') },
        durationMs: Date.now() - startedAt,
        message: null,
      }
    } catch (error) {
      return {
        ok: false,
        tools: [],
        serverInfo: null,
        durationMs: Date.now() - startedAt,
        message: this.describeError(error, spec),
      }
    } finally {
      await client?.close().catch(() => undefined)
    }
  }

  /** 真实连接：成功后工具清单进入连接池，供 `invoke` 使用。 */
  async connect(spec: McpServerSpec): Promise<McpToolOutcome> {
    await this.disconnect(spec.connectorId)
    const startedAt = Date.now()
    try {
      this.validate(spec)
      const client = this.createClient(spec)
      await client.connect(this.createTransport(spec), { timeout: CONNECT_TIMEOUT_MS })
      const tools = await this.listTools(client, spec)
      const connection: McpConnection = {
        spec,
        client,
        toolNames: new Map(tools.map((tool) => [tool.name, tool.rawName])),
        closed: false,
      }
      client.onclose = () => {
        connection.closed = true
        this.log(`mcp.connection_closed connector=${spec.connectorId}`)
      }
      client.onerror = (error: Error) => {
        this.log(`mcp.connection_error connector=${spec.connectorId} ${this.describeError(error, spec)}`)
      }
      this.connections.set(spec.connectorId, connection)
      const version = client.getServerVersion()
      this.log(`mcp.connected connector=${spec.connectorId} server=${spec.serverName} tools=${tools.length}`)
      return {
        ok: true,
        tools,
        serverInfo:
          version === undefined ? null : { name: String(version.name ?? 'mcp'), version: String(version.version ?? '') },
        durationMs: Date.now() - startedAt,
        message: null,
      }
    } catch (error) {
      const message = this.describeError(error, spec)
      this.log(`mcp.connect_failed connector=${spec.connectorId} ${message}`)
      return { ok: false, tools: [], serverInfo: null, durationMs: Date.now() - startedAt, message }
    }
  }

  async disconnect(connectorId: string): Promise<void> {
    const connection = this.connections.get(connectorId)
    if (connection === undefined) return
    this.connections.delete(connectorId)
    connection.closed = true
    await connection.client.close().catch(() => undefined)
    this.log(`mcp.disconnected connector=${connectorId}`)
  }

  /** `connected` 需要连接仍在池内且未被对端关闭。 */
  status(connectorId: string): 'connected' | 'disconnected' {
    const connection = this.connections.get(connectorId)
    return connection !== undefined && !connection.closed ? 'connected' : 'disconnected'
  }

  hasTool(connectorId: string, publicName: string): boolean {
    return this.connections.get(connectorId)?.toolNames.has(publicName) ?? false
  }

  /** 调用一个 MCP 工具；断连、超时、取消都返回结构化失败。 */
  async invoke(
    connectorId: string,
    publicName: string,
    args: JsonObject,
    signal?: AbortSignal,
  ): Promise<McpCallOutcome> {
    const connection = this.connections.get(connectorId)
    if (connection === undefined || connection.closed) {
      return {
        ok: false,
        error: { code: 'CONNECTOR_NOT_CONNECTED', message: `连接器 ${connectorId} 未连接或已断开` },
      }
    }
    const rawName = connection.toolNames.get(publicName)
    if (rawName === undefined) {
      return {
        ok: false,
        error: { code: 'MCP_TOOL_FAILED', message: `工具 ${publicName} 不在连接器当前工具清单内` },
      }
    }
    try {
      const result = await connection.client.callTool(
        { name: rawName, arguments: args as Record<string, unknown> },
        {
          timeout: connection.spec.toolCallTimeoutMs ?? this.defaultTimeout,
          ...(signal === undefined ? {} : { signal }),
        },
      )
      const output = toOutput(result)
      if (result.isError === true) {
        return {
          ok: false,
          error: { code: 'MCP_TOOL_FAILED', message: this.describeError(output.text, connection.spec) },
        }
      }
      return { ok: true, output }
    } catch (error) {
      return { ok: false, error: { code: this.codeOf(error), message: this.describeError(error, connection.spec) } }
    }
  }

  async close(): Promise<void> {
    for (const connectorId of [...this.connections.keys()]) await this.disconnect(connectorId)
  }

  private ensureHost(): McpClientHost | undefined {
    if (this.host !== undefined) return this.host
    if (this.hostFailed) return undefined
    try {
      this.host = new McpClientHost(this.ctx)
      return this.host
    } catch (error) {
      this.hostFailed = true
      this.log(`mcp.host_unavailable ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  private createClient(spec: McpServerSpec): Client {
    return new Client(
      { name: `pobuddy-mcp-${spec.serverName}`, version: '0.1.0' },
      { capabilities: {} },
    )
  }

  private createTransport(spec: McpServerSpec): StdioClientTransport | StreamableHTTPClientTransport {
    if (spec.transport === 'stdio') {
      if (spec.command === null || spec.command === undefined || spec.command.length === 0) {
        throw new Error('stdio transport requires a command')
      }
      return new StdioClientTransport({
        command: spec.command,
        args: [...(spec.args ?? [])],
        ...(spec.cwd === null || spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        env: { PATH: process.env['PATH'] ?? '', ...(spec.env ?? {}) },
        stderr: 'pipe',
      })
    }
    if (spec.url === null || spec.url === undefined || spec.url.length === 0) {
      throw new Error('streamable-http transport requires a url')
    }
    return new StreamableHTTPClientTransport(new URL(spec.url), {
      ...(spec.headers === undefined ? {} : { requestInit: { headers: { ...spec.headers } } }),
    })
  }

  private async listTools(client: Client, spec: McpServerSpec): Promise<McpToolInfo[]> {
    // 列工具属于建连握手，不占用单次调用预算。
    const listed = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS })
    const tools: McpToolInfo[] = []
    for (const tool of listed.tools) {
      const rawName = String(tool.name)
      tools.push({
        name: mcpPublicToolName(spec.serverName, rawName),
        rawName,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: toJsonObject(tool.inputSchema),
      })
    }
    return tools
  }

  private codeOf(error: unknown): string {
    const typed = error as { code?: unknown; name?: unknown; message?: unknown } | undefined
    const message = typeof typed?.message === 'string' ? typed.message : typeof error === 'string' ? error : ''
    if (typed?.name === 'AbortError' || /aborterror|\baborted\b/i.test(message)) return 'MCP_ABORTED'
    const code = typeof typed?.code === 'string' ? typed.code : ''
    if (/timeout/i.test(code) || /timed?\s*out/i.test(message)) return 'MCP_TIMEOUT'
    return 'MCP_TOOL_FAILED'
  }

  /** 错误文本脱敏：去掉请求头值（可能是令牌），并截断。 */
  private describeError(error: unknown, spec: McpServerSpec): string {
    const raw =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : error === null || error === undefined
            ? 'unknown MCP failure'
            : safeStringify(error)
    let text = raw
    for (const value of Object.values(spec.headers ?? {})) {
      if (value.length >= 4) text = text.split(value).join('••••')
    }
    return text.length <= MAX_MESSAGE_CHARS ? text : `${text.slice(0, MAX_MESSAGE_CHARS)}…`
  }
}

/**
 * MCP 工具的执行端：`KernelToolRuntime` 只认 `ExecHost`，这里把调用转发到连接池。
 * `kind` 记为 `in-process`：MCP 传输在控制面进程内发起，不是远端执行端。
 */
export class McpToolExecHost implements ExecHost {
  readonly kind = 'in-process' as const
  private readonly resolve: (tool: string) => { readonly connectorId: string } | undefined
  private readonly call: (input: {
    readonly connectorId: string
    readonly tool: string
    readonly args: JsonObject
    readonly signal: AbortSignal
  }) => Promise<McpCallOutcome>
  private readonly issueToken:
    | ((input: { readonly connectorId: string; readonly sessionId: SessionId; readonly tool: string }) => {
        readonly tokenId: string
      } | undefined)
    | undefined
  private readonly consumeToken:
    | ((tokenId: string, input: { connectorId: string; sessionId: SessionId }) => boolean)
    | undefined

  constructor(options: {
    readonly resolve: (tool: string) => { readonly connectorId: string } | undefined
    readonly call: (input: {
      readonly connectorId: string
      readonly tool: string
      readonly args: JsonObject
      readonly signal: AbortSignal
    }) => Promise<McpCallOutcome>
    readonly issueToken?: (input: {
      readonly connectorId: string
      readonly sessionId: SessionId
      readonly tool: string
    }) => { readonly tokenId: string } | undefined
    readonly consumeToken?: (tokenId: string, input: { connectorId: string; sessionId: SessionId }) => boolean
  }) {
    this.resolve = options.resolve
    this.call = options.call
    this.issueToken = options.issueToken
    this.consumeToken = options.consumeToken
  }

  async invoke(request: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult> {
    const target = this.resolve(request.tool)
    if (target === undefined) {
      return {
        callId: request.callId,
        ok: false,
        error: { code: 'CONNECTOR_NOT_FOUND', message: `工具 ${request.tool} 没有匹配的连接器` },
      }
    }
    // 工具级短期令牌（M3）：一次性、60 秒；消费失败即拒绝执行。
    const token = this.issueToken?.({
      connectorId: target.connectorId,
      sessionId: request.sessionId,
      tool: request.tool,
    })
    if (token !== undefined && this.consumeToken !== undefined) {
      const consumed = this.consumeToken(token.tokenId, {
        connectorId: target.connectorId,
        sessionId: request.sessionId,
      })
      if (!consumed) {
        return {
          callId: request.callId,
          ok: false,
          error: { code: 'CONNECTOR_NOT_AUTHORIZED', message: '工具级短期令牌无效或已过期' },
        }
      }
    }
    const outcome = await this.call({
      connectorId: target.connectorId,
      tool: request.tool,
      args: request.args,
      signal,
    })
    if (!outcome.ok) {
      return {
        callId: request.callId,
        ok: false,
        error: outcome.error ?? { code: 'MCP_TOOL_FAILED', message: `工具 ${request.tool} 执行失败` },
      }
    }
    return { callId: request.callId, ok: true, output: outcome.output ?? {} }
  }

  async cancel(): Promise<void> {
    // 单次调用以 AbortSignal 传播取消；连接级取消由连接器断开统一处理。
  }
}

function toOutput(result: { content?: unknown; structuredContent?: unknown }): JsonObject & { text: string } {
  const blocks = Array.isArray(result.content) ? result.content : []
  const texts: string[] = []
  const other: unknown[] = []
  for (const block of blocks) {
    const typed = block as { type?: unknown; text?: unknown }
    if (typed.type === 'text' && typeof typed.text === 'string') texts.push(typed.text)
    else other.push(block)
  }
  const text = texts.join('\n')
  const structured =
    result.structuredContent === undefined || result.structuredContent === null
      ? undefined
      : toJsonValue(result.structuredContent)
  const output: JsonObject & { text: string } = {
    text: texts.length === 0 && other.length > 0 ? safeStringify(other) : text,
    ...(structured === undefined ? {} : { structured }),
  }
  return output
}

function toJsonObject(value: unknown): JsonObject {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject
  return { type: 'object', properties: {}, additionalProperties: true }
}

function toJsonValue(value: unknown): JsonObject[keyof JsonObject] {
  try {
    return JSON.parse(JSON.stringify(value)) as JsonObject[keyof JsonObject]
  } catch {
    return String(value)
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
