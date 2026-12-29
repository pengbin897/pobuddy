import WebSocket from 'ws'
import {
  StaticCatalogSource,
  TokenBucketRateLimiter,
  startModelGateway,
  type GatewayModelRoute,
  type RunningGateway,
} from '@pobuddy/model-gateway'
import { startPlatform, type Platform, type PlatformOptions, type PlatformTool } from '@pobuddy/control-plane'
import { ScriptedUpstream } from '@pobuddy/test-support'
import type { AttachClientFrame, AttachServerFrame } from '@pobuddy/protocol'

export interface TestPlatform {
  readonly gateway: RunningGateway
  readonly platform: Platform
  readonly script: ScriptedUpstream
  close(): Promise<void>
}

/** 测试目录：模型经网关转发到 ScriptedUpstream，不触碰真实上游。 */
function testCatalog(timeoutMs = 30_000): GatewayModelRoute[] {
  const route = (modelId: string, supportsVision = false): GatewayModelRoute => ({
    modelId,
    upstreamModel: modelId,
    displayName: modelId,
    providerId: 'prov-deepseek',
    providerName: 'DeepSeek',
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'sk-test',
    timeoutMs,
    maxRetries: 0,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    defaultMaxTokens: 4_096,
    supportsTools: true,
    supportsVision,
    status: 'enabled',
    providerStatus: 'enabled',
  })
  return [
    route('test-model', true),
    route('prov-deepseek/deepseek-flash', true),
    route('prov-deepseek/deepseek-v4-pro', false),
  ]
}

/**
 * 让治理台账进入可创建会话的状态：给种子 Provider 配密钥，并登记 test-model。
 * 走真实管理 API，顺带覆盖 Provider/模型目录接口。
 */
async function bootstrapCatalog(baseUrl: string, token: string): Promise<void> {
  const call = async (path: string, method: string, body: unknown): Promise<void> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`catalog bootstrap ${method} ${path} failed: ${response.status} ${text}`)
    }
  }
  await call('/admin/api/providers/prov-deepseek/secret', 'PUT', { apiKey: 'sk-e2e-catalog' })
  await call('/admin/api/models', 'POST', {
    id: 'test-model',
    providerId: 'prov-deepseek',
    displayName: 'Test Model',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsVision: true,
  })
  await call('/admin/api/models/test-model/visibility', 'PUT', { allMembers: true })
}

export async function startTestPlatform(options: {
  turns: ConstructorParameters<typeof ScriptedUpstream>[0]['turns']
  cycle?: boolean
  dataDir?: string
  backlogWindow?: number
  maxActiveSessions?: number
  leaseTtlMs?: number
  admin?: { enabled?: boolean; token?: string; devTokens?: boolean; dshVersion?: string; secretKey?: string; validateModelIds?: boolean }
  clientApp?: { enabled?: boolean; envLabel?: string; workspace?: string; version?: string }
  tools?: readonly PlatformTool[]
  artifacts?: PlatformOptions['artifacts']
  artifactDemo?: boolean
  office?: PlatformOptions['office']
  mcp?: { allowedCommands?: readonly string[]; defaultToolCallTimeoutMs?: number }
  /** 网关到上游的超时（毫秒）；用于复现超时提示。 */
  routeTimeoutMs?: number
}): Promise<TestPlatform> {
  const script = new ScriptedUpstream({
    turns: options.turns,
    ...(options.cycle === undefined ? {} : { cycle: options.cycle }),
  })
  const gateway = await startModelGateway({
    catalog: new StaticCatalogSource(testCatalog(options.routeTimeoutMs)),
    limiter: new TokenBucketRateLimiter({ capacity: 1_000, refillPerSecond: 1_000 }),
    upstream: script as never,
  })
  const platform = await startPlatform({
    gatewayUrl: gateway.url,
    upstreamProvider: 'test-upstream',
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.backlogWindow === undefined ? {} : { backlogWindow: options.backlogWindow }),
    ...(options.maxActiveSessions === undefined ? {} : { maxActiveSessions: options.maxActiveSessions }),
    ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
    ...(options.admin === undefined
      ? {}
      : { admin: { validateModelIds: false, ...options.admin } }),
    ...(options.clientApp === undefined ? {} : { clientApp: options.clientApp }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    ...(options.artifactDemo === undefined ? {} : { artifactDemo: options.artifactDemo }),
    ...(options.office === undefined ? {} : { office: options.office }),
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
  })
  if (options.admin?.enabled !== false) {
    const token = options.admin?.token ?? 'dev-owner-token'
    await bootstrapCatalog(platform.url, token)
  }
  return {
    gateway,
    platform,
    script,
    async close() {
      await platform.close()
      await gateway.close()
    },
  }
}

export async function postJson(base: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

export async function getJson(base: string, path: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

/** 轮询直到会话条目数达到期望（避免固定 sleep 带来的不确定性）。 */
export async function waitForEntries(base: string, sessionId: string, count: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const page = await getJson(base, `/sessions/${sessionId}/entries?since=0&limit=200`)
    if (Array.isArray(page.json?.entries) && page.json.entries.length >= count) return
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not reach ${count} entries within ${timeoutMs}ms`)
}

/** 极简 attach 客户端：收集帧，便于断言事件序列。 */
export class AttachClient {
  readonly frames: AttachServerFrame[] = []
  private readonly socket: WebSocket
  private readonly waiters: { predicate: (frames: AttachServerFrame[]) => boolean; resolve: () => void }[] = []

  private constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', (raw) => {
      this.frames.push(JSON.parse(raw.toString()) as AttachServerFrame)
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(this.frames)) {
          waiter.resolve()
          this.waiters.splice(this.waiters.indexOf(waiter), 1)
        }
      }
    })
  }

  static async connect(platform: Platform, frame: AttachClientFrame): Promise<AttachClient> {
    const socket = new WebSocket(platform.attachUrl)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    const client = new AttachClient(socket)
    client.send(frame)
    return client
  }

  send(frame: AttachClientFrame): void {
    this.socket.send(JSON.stringify(frame))
  }

  waitFor(predicate: (frames: AttachServerFrame[]) => boolean, timeoutMs = 10_000): Promise<void> {
    if (predicate(this.frames)) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`attach waitFor timeout; frames=${JSON.stringify(this.frames)}`)), timeoutMs)
      this.waiters.push({
        predicate,
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
      })
    })
  }

  /** 仅统计 welcome 之后推送的事件帧。 */
  entries(): { type: string; text: string }[] {
    const out: { type: string; text: string }[] = []
    for (const frame of this.frames) {
      if (frame.type !== 'event') continue
      if (frame.event.kind !== 'entries') continue
      for (const entry of frame.event.entries) {
        out.push({ type: entry.type, text: String(entry.data['text'] ?? entry.data['summary'] ?? '') })
      }
    }
    return out
  }

  /** welcome 里随首屏/续传一并下发的 backlog 条目。 */
  backlogEntries(): { type: string; text: string }[] {
    const out: { type: string; text: string }[] = []
    for (const frame of this.frames) {
      if (frame.type !== 'welcome') continue
      for (const event of frame.backlog) {
        if (event.kind !== 'entries') continue
        for (const entry of event.entries) {
          out.push({ type: entry.type, text: String(entry.data['text'] ?? entry.data['summary'] ?? '') })
        }
      }
    }
    return out
  }

  /** backlog（续传内容）+ 实时事件，用于"无重复、无丢失"整体断言。 */
  allEntries(): { type: string; text: string }[] {
    return [...this.backlogEntries(), ...this.entries()]
  }

  hasError(code: string): boolean {
    return this.frames.some((frame) => frame.type === 'error' && frame.error.code === code)
  }

  close(): void {
    this.socket.close()
  }
}
