import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  PobuddyError,
  type AgentConfig,
  type EntryPayloadMap,
  type EntryType,
  type JsonObject,
  type NewEntry,
  type PobuddyErrorCode,
  type SessionId,
} from '@pobuddy/protocol'
import { composeKernel, services, type KernelAgentHandle, type KernelContext } from './composition.ts'
import { GatewayLlmAdapter, type ModelContextInfo } from './gateway-adapter.ts'

export interface KernelHostOptions {
  /** DSH 会话日志目录。 */
  readonly sessionRoot: string
  /** 模型网关基址。 */
  readonly gatewayUrl: string
  readonly gatewayToken?: string
  /** provider 路由名（内核侧只见此名）。 */
  readonly route?: string
  /** 网关侧上游 provider 路由。 */
  readonly upstreamProvider?: string
  /** 静态上下文窗口（无模型目录时的兜底；生产应由目录提供）。 */
  readonly contextWindow?: number
  /** 从模型目录解析上下文窗口（未命中时回落到 adapter 自带配置）。 */
  readonly resolveModelContext?: (model: string) => ModelContextInfo | undefined
  readonly personaPrefix?: string
  /** 同时活跃的会话内核上限；超出按 LRU 逐出（状态已落库，逐出无损）。 */
  readonly maxActiveSessions?: number
  readonly logger?: (line: string) => void
  /** 允许注入自定义适配器（测试用）。 */
  readonly adapter?: GatewayLlmAdapter
}

export interface KernelEntryEmission {
  readonly sessionId: SessionId
  readonly entry?: NewEntry
  /** 内核投影出的用量增量（来自 assistant/message 的 usage）。 */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
  /** 内核侧状态跃迁。 */
  readonly status?: 'running' | 'idle'
  /**
   * agent/error 未归一失败。DSH 的 driver 会吞掉异常，控制面必须靠该字段
   * 把失败落成系统提示，否则端侧只能看到"沉默"。
   */
  readonly error?: unknown
}

/**
 * 未提交的模型输出增量（DSH `agent/assistant-stream` 的投影）。
 *
 * 只在进程内流转，不落库：`assistant.message` 条目提交后即被取代。
 * 拆成 start/delta/end 三个阶段，便于上层按 attempt 聚合与清理。
 */
export interface KernelStreamDelta {
  readonly sessionId: SessionId
  readonly attemptId: string
  readonly phase: 'start' | 'delta' | 'end'
  readonly text?: string
  readonly reasoning?: string
  readonly outcome?: 'committed' | 'abandoned'
}

export interface KernelSessionSpec {
  readonly sessionId: SessionId
  readonly agent: AgentConfig
}

interface ActiveKernel {
  handle: KernelAgentHandle
  readonly dispose: () => unknown
  lastUsedAt: number
}

/**
 * Kernel Host Service（设计 §3.2）。
 *
 * - 每个活跃会话一个 agent scope（等价"一个 kernel 实例"），空闲按 LRU 逐出；
 * - 逐出无损：所有可观察状态都在 Session Store，重新激活时从已提交前缀重建；
 * - 事件投影：把 DSH 会话事件翻译成控制面的 Entry，交给上层提交线落库；
 * - 取消传播：cancel → agent.cancel → llm adapter 的 AbortSignal → 网关 → 上游。
 */
export class DshKernelHost {
  private readonly options: KernelHostOptions
  private readonly route: string
  private readonly maxActive: number
  private readonly log: (line: string) => void
  private readonly listeners = new Set<(emission: KernelEntryEmission) => void>()
  private readonly streamListeners = new Set<(delta: KernelStreamDelta) => void>()
  private readonly active = new Map<SessionId, ActiveKernel>()
  private kernel: KernelContext | undefined
  private booting: Promise<KernelContext> | undefined
  private readonly inflight = new Set<Promise<unknown>>()

  constructor(options: KernelHostOptions) {
    this.options = options
    this.route = options.route ?? 'pobuddy-gateway'
    this.maxActive = options.maxActiveSessions ?? 128
    this.log = options.logger ?? (() => undefined)
  }

  onEmission(listener: (emission: KernelEntryEmission) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 订阅未提交的输出增量（流式渲染）；返回取消订阅函数。 */
  onStream(listener: (delta: KernelStreamDelta) => void): () => void {
    this.streamListeners.add(listener)
    return () => this.streamListeners.delete(listener)
  }

  /** 惰性启动内核组合；多次调用共享同一次启动。 */
  async start(): Promise<void> {
    await this.ensureKernel()
  }

  get activeCount(): number {
    return this.active.size
  }

  get maxActiveSessions(): number {
    return this.maxActive
  }

  /** 确保会话在内核中有活跃 agent。 */
  async ensureSession(spec: KernelSessionSpec): Promise<void> {
    if (this.active.has(spec.sessionId)) {
      this.touch(spec.sessionId)
      return
    }
    const ctx = await this.ensureKernel()
    const registry = services(ctx.ctx)['agents'] as AnyAgents
    const created = await registry.create({
      sessionId: spec.sessionId,
      meta: { cwd: spec.agent.cwd },
      agentOptions: {
        provider: this.route,
        model: spec.agent.model,
        ...(spec.agent.reasoningEffort === undefined ? {} : { reasoningEffort: spec.agent.reasoningEffort }),
      },
    })
    this.active.set(spec.sessionId, {
      handle: created.agent as KernelAgentHandle,
      dispose: created.dispose,
      lastUsedAt: Date.now(),
    })
    this.log(`kernel.activate session=${spec.sessionId} active=${this.active.size}`)
    await this.evictIfNeeded()
  }

  /** 提交一条用户输入；返回该轮结束的 promise。 */
  async submit(sessionId: SessionId, text: string): Promise<void> {
    const entry = this.requireActive(sessionId)
    this.touch(sessionId)
    entry.handle.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const run = (async () => {
      this.emit({ sessionId, status: 'running' })
      try {
        await entry.handle.whenIdle()
      } finally {
        this.emit({ sessionId, status: 'idle' })
      }
    })()
    this.inflight.add(run)
    try {
      await run
    } finally {
      this.inflight.delete(run)
    }
  }

  /** 取消当前轮；返回后适配器的 AbortSignal 已触发。 */
  async cancel(sessionId: SessionId): Promise<void> {
    const entry = this.active.get(sessionId)
    if (entry === undefined) return
    entry.handle.cancel({ kind: 'user' })
    this.log(`kernel.cancel session=${sessionId}`)
  }

  /** 逐出单个会话内核（无损）。 */
  async evict(sessionId: SessionId): Promise<void> {
    const entry = this.active.get(sessionId)
    if (entry === undefined) return
    this.active.delete(sessionId)
    await disposeAgent(entry.dispose)
    this.log(`kernel.evict session=${sessionId} active=${this.active.size}`)
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.inflight])
    for (const sessionId of [...this.active.keys()]) await this.evict(sessionId)
    if (this.kernel !== undefined) {
      await this.kernel.dispose()
      this.kernel = undefined
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private async ensureKernel(): Promise<KernelContext> {
    if (this.kernel !== undefined) return this.kernel
    if (this.booting !== undefined) return this.booting
    this.booting = (async () => {
      const adapter =
        this.options.adapter ??
        new GatewayLlmAdapter({
          baseUrl: this.options.gatewayUrl,
          route: this.route,
          ...(this.options.gatewayToken === undefined ? {} : { bearerToken: this.options.gatewayToken }),
          ...(this.options.upstreamProvider === undefined ? {} : { upstreamProvider: this.options.upstreamProvider }),
          ...(this.options.contextWindow === undefined ? {} : { contextWindow: this.options.contextWindow }),
          ...(this.options.resolveModelContext === undefined
            ? {}
            : { resolveModelContext: this.options.resolveModelContext }),
        })
      const kernel = await composeKernel({
        sessionRoot: this.options.sessionRoot,
        adapter,
        ...(this.options.personaPrefix === undefined ? {} : { personaPrefix: this.options.personaPrefix }),
        logger: this.log,
      })
      this.kernel = kernel
      this.attachEventBridge(kernel)
      return kernel
    })()
    return this.booting
  }

  private attachEventBridge(kernel: KernelContext): void {
    const ctx = services(kernel.ctx)
    const on = ctx['on'] as (name: string, listener: (...args: unknown[]) => void) => void
    on('session/event', (session: unknown, event: unknown) => {
      const sessionId = (session as { id?: string } | undefined)?.id
      if (typeof sessionId !== 'string') return
      const projected = projectKernelEvent(sessionId as SessionId, event as DshSessionEvent)
      if (projected !== undefined) this.emit(projected)
    })
    // agent/error 带 agent 主体；driver 随后会吞掉异常，这里必须先转发。
    on('agent/error', (payload: unknown) => {
      const typed = payload as { agent?: { session?: { id?: string } }; error?: unknown } | undefined
      const sessionId = typed?.agent?.session?.id
      if (typeof sessionId !== 'string') return
      this.emit({ sessionId: sessionId as SessionId, error: toEmissionError(typed?.error) })
    })
    // 逐块输出：DSH 的 attempt 帧是进程内瞬态事件，这里只投影成增量，不落库。
    on('agent/assistant-stream', (payload: unknown) => {
      const typed = payload as { agent?: { session?: { id?: string } }; frame?: DshStreamFrame } | undefined
      const sessionId = typed?.agent?.session?.id
      if (typeof sessionId !== 'string' || typed?.frame === undefined) return
      const projected = projectStreamFrame(sessionId as SessionId, typed.frame)
      if (projected !== undefined) this.emitStream(projected)
    })
  }

  private requireActive(sessionId: SessionId): ActiveKernel {
    const entry = this.active.get(sessionId)
    if (entry === undefined) throw new Error(`session ${sessionId} has no active kernel; call ensureSession first`)
    return entry
  }

  private touch(sessionId: SessionId): void {
    const entry = this.active.get(sessionId)
    if (entry !== undefined) entry.lastUsedAt = Date.now()
  }

  private async evictIfNeeded(): Promise<void> {
    while (this.active.size > this.maxActive) {
      let oldest: { sessionId: SessionId; lastUsedAt: number } | undefined
      for (const [sessionId, entry] of this.active) {
        if (oldest === undefined || entry.lastUsedAt < oldest.lastUsedAt) {
          oldest = { sessionId, lastUsedAt: entry.lastUsedAt }
        }
      }
      if (oldest === undefined) return
      await this.evict(oldest.sessionId)
    }
  }

  private emit(emission: KernelEntryEmission): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(emission)
      } catch (error) {
        this.log(`kernel.emission_failed ${describe(error)}`)
      }
    }
  }

  private emitStream(delta: KernelStreamDelta): void {
    for (const listener of [...this.streamListeners]) {
      try {
        listener(delta)
      } catch (error) {
        this.log(`kernel.stream_failed ${describe(error)}`)
      }
    }
  }
}

interface AnyAgents {
  create(options: Record<string, unknown>): Promise<{ agent: unknown; dispose: () => unknown }>
}

interface DshSessionEvent {
  readonly type?: string
  readonly seq?: number
  readonly data?: Record<string, unknown>
}

/** DSH `agent/assistant-stream` 的帧形状（只取投影需要的字段）。 */
interface DshStreamFrame {
  readonly type?: string
  readonly attemptId?: unknown
  readonly chunk?: { readonly type?: string; readonly text?: unknown }
  readonly outcome?: { readonly kind?: string }
}

/** 把一次 attempt 的流式帧投影成控制面增量；工具调用等其余块不进入端侧展示。 */
export function projectStreamFrame(sessionId: SessionId, frame: DshStreamFrame): KernelStreamDelta | undefined {
  const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : ''
  if (attemptId.length === 0) return undefined
  if (frame.type === 'start') return { sessionId, attemptId, phase: 'start' }
  if (frame.type === 'chunk') {
    const chunk = frame.chunk
    if (typeof chunk?.text !== 'string' || chunk.text.length === 0) return undefined
    if (chunk.type === 'text-delta') return { sessionId, attemptId, phase: 'delta', text: chunk.text }
    if (chunk.type === 'reasoning-delta') return { sessionId, attemptId, phase: 'delta', reasoning: chunk.text }
    return undefined
  }
  if (frame.type === 'end') {
    return {
      sessionId,
      attemptId,
      phase: 'end',
      outcome: frame.outcome?.kind === 'committed' ? 'committed' : 'abandoned',
    }
  }
  return undefined
}

/** 把 DSH 会话事件投影成控制面的 Entry（模型可见的事实 → 不可变 transcript）。 */
export function projectKernelEvent(sessionId: SessionId, event: DshSessionEvent): KernelEntryEmission | undefined {
  const type = event.type
  if (type === undefined) return undefined
  const data = event.data ?? {}

  if (type === 'user/message') {
    const message = data as { content?: unknown }
    const text = extractText(message.content)
    if (text.length === 0) return undefined
    return entryOf<'user.message'>(sessionId, 'user.message', { role: 'user', text, source: 'user' })
  }

  if (type === 'assistant/message') {
    const message = (data['message'] ?? data) as { content?: unknown; source?: { model?: string } }
    const text = extractText(message.content)
    const reasoning = extractText(message.content, 'reasoning')
    const usage = data['usage'] as { inputTokens?: number; outputTokens?: number } | undefined
    const calls = extractToolCalls(message.content)
    if (text.length === 0 && reasoning.length === 0 && calls.length === 0) return undefined
    return {
      sessionId,
      ...(usage === undefined
        ? {}
        : { usage: { inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0) } }),
      entry: {
        type: 'assistant.message',
        data: {
          role: 'assistant',
          text,
          ...(reasoning.length === 0 ? {} : { reasoning }),
          ...(message.source?.model === undefined ? {} : { model: message.source.model }),
          ...(calls.length === 0 ? {} : { toolCalls: calls }),
        } as JsonObject,
      },
    }
  }

  if (type === 'tool/result') {
    const message = (data['message'] ?? data) as { toolCallId?: string; name?: string; content?: unknown; isError?: boolean }
    const summary = extractText(message.content)
    return {
      sessionId,
      entry: {
        type: 'tool.result',
        data: {
          callId: String(message.toolCallId ?? 'unknown'),
          tool: String(message.name ?? 'unknown'),
          ok: message.isError !== true,
          summary: summary.slice(0, 2000),
        } as JsonObject,
      },
    }
  }

  return undefined
}

function entryOf<T extends EntryType>(
  sessionId: SessionId,
  type: T,
  data: EntryPayloadMap[T],
): KernelEntryEmission {
  return { sessionId, entry: { type, data: data as unknown as JsonObject } }
}

function extractText(content: unknown, kind: 'text' | 'reasoning' = 'text'): string {
  if (typeof content === 'string') return kind === 'text' ? content : ''
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (typeof block === 'object' && block !== null && (block as { type?: string }).type === kind) {
      const value = (block as { text?: unknown }).text
      if (typeof value === 'string') text += value
    }
  }
  return text
}

function extractToolCalls(content: unknown): { callId: string; tool: string }[] {
  if (!Array.isArray(content)) return []
  const calls: { callId: string; tool: string }[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: string; id?: string; name?: string }
    if (typed.type === 'tool-call' && typeof typed.id === 'string' && typeof typed.name === 'string') {
      calls.push({ callId: typed.id, tool: typed.name })
    }
  }
  return calls
}

const EMISSION_CODES: ReadonlySet<string> = new Set<string>([
  'GATEWAY_UNAUTHORIZED',
  'GATEWAY_RATE_LIMITED',
  'GATEWAY_UPSTREAM_FAILED',
  'GATEWAY_CONFIG_STALE',
  'MODEL_NOT_FOUND',
  'MODEL_NOT_VISIBLE',
  'MODEL_DISABLED',
  'MODEL_CONTEXT_EXCEEDED',
  'PROVIDER_UNAUTHORIZED',
  'PROVIDER_UNREACHABLE',
  'QUOTA_EXCEEDED',
  'ADMIN_READ_ONLY',
  'BAD_REQUEST',
])

const RETRYABLE_CODES: ReadonlySet<string> = new Set<string>([
  'GATEWAY_RATE_LIMITED',
  'GATEWAY_UPSTREAM_FAILED',
  'PROVIDER_UNREACHABLE',
  'QUOTA_EXCEEDED',
])

/** DSH 会把适配器异常包成 LlmError；从 failure.code 恢复端侧错误码。 */
function toEmissionError(error: unknown): PobuddyError {
  const typed = error as
    | { code?: unknown; message?: unknown; failure?: { code?: unknown; message?: unknown } }
    | undefined
  const failure = typed?.failure
  const rawCode =
    typeof failure?.code === 'string' ? failure.code : typeof typed?.code === 'string' ? typed.code : ''
  const message =
    typeof failure?.message === 'string'
      ? failure.message
      : error instanceof Error
        ? error.message
        : String(error ?? 'agent error')
  const code = EMISSION_CODES.has(rawCode) ? (rawCode as PobuddyErrorCode) : 'KERNEL_AGENT_FAILED'
  return new PobuddyError(code, message, { retryable: RETRYABLE_CODES.has(code) })
}

async function disposeAgent(dispose: (() => unknown) | undefined): Promise<void> {  try {
    await Promise.resolve(dispose?.())
  } catch {
    // 逐出失败不影响逐出决策：可观察状态已在存储侧。
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export { GatewayLlmAdapter }
