import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  PobuddyError,
  type AgentConfig,
  type ArtifactRef,
  type EntryPayloadMap,
  type EntryType,
  type JsonObject,
  type NewEntry,
  type PermissionMode,
  type PobuddyErrorCode,
  type SessionId,
} from '@pobuddy/protocol'
import { composeKernel, services, type KernelAgentHandle, type KernelContext } from './composition.ts'
import {
  GatewayLlmAdapter,
  type GatewayImageRef,
  type GatewayRequestImage,
  type ModelContextInfo,
} from './gateway-adapter.ts'
import { McpRuntime } from './mcp.ts'
import { createSkillRuntime, type KernelSkillPort, type KernelSkillRuntime } from './skills.ts'
import {
  createKernelToolRuntime,
  type KernelApprovalOutcome,
  type KernelToolDescriptor,
  type KernelToolPolicy,
  type KernelToolResult,
  type KernelToolRouteResolver,
  type KernelToolRuntime,
} from './tools.ts'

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
  /**
   * 工具目录：按会话声明的 `AgentConfig.tools` 返回描述符（G1/G4）。
   * 省略即本部署没有工具；声明了目录外的工具不会暴露给模型。
   */
  readonly toolProvider?: (input: {
    readonly sessionId: SessionId
    readonly agent: AgentConfig
  }) => readonly KernelToolDescriptor[] | undefined | Promise<readonly KernelToolDescriptor[] | undefined>
  /** 工具名 → 执行端；返回 undefined 表示放置拒绝（fail-closed，G2）。 */
  readonly resolveToolRoute?: KernelToolRouteResolver
  /** 受理策略（放置/审批/审计，G3）；省略时工具调用直接放行。 */
  readonly toolPolicy?: KernelToolPolicy
  /**
   * 技能目录端口（S2/S3）：只暴露本会话挂载的技能。
   * 省略时内核不挂载 `dsh-skill` 的会话 provider，`skill` 工具也无法加载。
   */
  readonly skillPort?: KernelSkillPort
  /** 把附件引用解析成请求图片字节；省略时图片一律按不支持处理。 */
  readonly readImage?: (ref: GatewayImageRef, model: string) => Promise<GatewayRequestImage | null>
  /** 当前模型是否接受图片输入；省略按不接受处理。 */
  readonly acceptsImage?: (model: string) => boolean
}

/** 提交时携带的图片引用：消息里只放引用，字节由适配器按路由解析。 */
export interface KernelImageSnippet {
  readonly id: string
  readonly name: string
  readonly mime: string
  readonly bytes: number
  readonly width: number
  readonly height: number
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
  /**
   * 本轮以 `max-tokens` 结束：模型撞到单次输出上限被截断。
   * 这不是失败（assistant 条目照常落库），但必须让端侧知道"内容没写完"。
   */
  readonly truncated?: true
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
  /** 会话归属成员（X2/T8）：随网关请求上报，用于成员维度配额。 */
  readonly owner?: string
  /**
   * 权限模式（设计 §5）：执行面按此 pin 住；模式变化时重建 agent 作用域，
   * 让系统提示与工具策略同步切换，不把两种模式混在同一个内核会话里。
   */
  readonly permissionMode?: PermissionMode
}

interface ActiveKernel {
  handle: KernelAgentHandle
  readonly dispose: () => unknown
  readonly toolRuntime?: KernelToolRuntime
  readonly skillRuntime?: KernelSkillRuntime
  readonly permissionMode: PermissionMode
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
  /** 会话归属：网关按成员维度判配额，逐出时随会话一起回收（X2/T8）。 */
  private readonly owners = new Map<SessionId, string>()
  /** `tool/call` 先到、`tool/result` 后到：用 callId 回填工具名，避免投影丢失。 */
  private readonly toolNames = new Map<string, string>()
  /** 工具产出的大对象只在 `tool.result` 前暂存引用，随后立即回收。 */
  private readonly toolArtifacts = new Map<string, readonly ArtifactRef[]>()
  private kernel: KernelContext | undefined
  private booting: Promise<KernelContext> | undefined
  private mcpInstance: McpRuntime | undefined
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

  /**
   * MCP 连接器运行时（M1/M5）：与内核共享同一 context，`dsh-mcp-client` 的配置校验与
   * 探测依赖它；连接池由控制面按治理域台账驱动。
   */
  async mcp(): Promise<McpRuntime> {
    const kernel = await this.ensureKernel()
    if (this.mcpInstance === undefined) {
      this.mcpInstance = new McpRuntime({ ctx: kernel.ctx, logger: this.log })
    }
    return this.mcpInstance
  }

  get activeCount(): number {
    return this.active.size
  }

  get maxActiveSessions(): number {
    return this.maxActive
  }

  /** 确保会话在内核中有活跃 agent。 */
  async ensureSession(spec: KernelSessionSpec): Promise<void> {
    if (spec.owner !== undefined && spec.owner.length > 0) this.owners.set(spec.sessionId, spec.owner)
    const mode = spec.permissionMode ?? 'default'
    const existing = this.active.get(spec.sessionId)
    if (existing !== undefined) {
      if (existing.permissionMode === mode) {
        this.touch(spec.sessionId)
        return
      }
      // 模式已变化：文档是真源，先丢弃旧作用域再按新模式重建。
      this.log(`kernel.repin session=${spec.sessionId} ${existing.permissionMode}->${mode}`)
      await this.evict(spec.sessionId)
      // evict 会回收归属映射；重建前恢复，否则网关成员维度配额会丢失。
      if (spec.owner !== undefined && spec.owner.length > 0) this.owners.set(spec.sessionId, spec.owner)
    }
    const ctx = await this.ensureKernel()
    const registry = services(ctx.ctx)['agents'] as AnyAgents
    const toolRuntime = await this.createToolRuntime(spec)
    // 技能 provider 必须注册在 agent 作用域：只对本会话可见，逐出时随作用域回收。
    let skillRuntime: KernelSkillRuntime | undefined
    const toolSetup =
      toolRuntime !== undefined && toolRuntime.definitions.length > 0 ? toolRuntime : undefined
    const hasSystemPrompt = (spec.agent.systemPrompt ?? '').trim().length > 0
    const permissionNote = mode === 'default' ? DEFAULT_PERMISSION_PROMPT : ''
    const setup =
      toolSetup === undefined && !hasSystemPrompt && permissionNote.length === 0
        ? {}
        : {
            setup: (agentCtx: unknown): void => {
              if (toolSetup !== undefined) {
                skillRuntime = this.installSkills(agentCtx, toolSetup, spec)
                this.installTools(agentCtx, toolSetup)
              }
              this.installSystemPrompt(agentCtx, spec.agent.systemPrompt)
              this.installPermissionNote(agentCtx, permissionNote)
            },
          }
    const created = await registry.create({
      sessionId: spec.sessionId,
      meta: { cwd: spec.agent.cwd, permissionMode: mode },
      agentOptions: {
        provider: this.route,
        model: spec.agent.model,
        ...(spec.agent.reasoningEffort === undefined ? {} : { reasoningEffort: spec.agent.reasoningEffort }),
      },
      ...setup,
    })
    this.active.set(spec.sessionId, {
      handle: created.agent as KernelAgentHandle,
      dispose: created.dispose,
      ...(toolRuntime === undefined ? {} : { toolRuntime }),
      ...(skillRuntime === undefined ? {} : { skillRuntime }),
      permissionMode: mode,
      lastUsedAt: Date.now(),
    })
    this.log(`kernel.activate session=${spec.sessionId} active=${this.active.size} tools=${toolRuntime?.definitions.length ?? 0} permission=${mode}`)
    await this.evictIfNeeded()
  }

  /** 提交一条用户输入；返回该轮结束的 promise。 */
  async submit(sessionId: SessionId, text: string, images: readonly KernelImageSnippet[] = []): Promise<void> {
    const entry = this.requireActive(sessionId)
    this.touch(sessionId)
    const content = [
      { type: 'text', text },
      ...images.map((image) => ({
        type: 'image',
        attachment: {
          attachmentId: image.id,
          mediaType: image.mime,
          bytes: image.bytes,
          width: image.width,
          height: image.height,
          ...(image.name.length === 0 ? {} : { name: image.name }),
        },
      })),
    ] as never
    entry.handle.followup(createUserMessage({ content, source: { kind: 'user' } }))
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
    this.owners.delete(sessionId)
    entry.toolRuntime?.dispose()
    entry.skillRuntime?.dispose()
    for (const key of this.toolNames.keys()) {
      if (key.startsWith(`${sessionId}\u0000`)) this.toolNames.delete(key)
    }
    for (const key of this.toolArtifacts.keys()) {
      if (key.startsWith(`${sessionId}\u0000`)) this.toolArtifacts.delete(key)
    }
    await disposeAgent(entry.dispose)
    this.log(`kernel.evict session=${sessionId} active=${this.active.size}`)
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.inflight])
    for (const sessionId of [...this.active.keys()]) await this.evict(sessionId)
    if (this.mcpInstance !== undefined) {
      await this.mcpInstance.close().catch((error: unknown) => {
        this.log(`mcp.shutdown_failed ${describe(error)}`)
      })
      this.mcpInstance = undefined
    }
    if (this.kernel !== undefined) {
      await this.kernel.dispose()
      this.kernel = undefined
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  /** 只为「本会话声明的工具」建运行时；同名描述符以第一条为准。 */
  private async createToolRuntime(spec: KernelSessionSpec): Promise<KernelToolRuntime | undefined> {
    const provider = this.options.toolProvider
    const resolveRoute = this.options.resolveToolRoute
    if (provider === undefined || resolveRoute === undefined) return undefined
    const declared = new Set(spec.agent.tools)
    const seen = new Set<string>()
    const descriptors: KernelToolDescriptor[] = []
    const provided = await provider({ sessionId: spec.sessionId, agent: spec.agent })
    for (const descriptor of provided ?? []) {
      if (!declared.has(descriptor.name)) continue
      if (seen.has(descriptor.name)) continue
      seen.add(descriptor.name)
      descriptors.push(descriptor)
    }
    for (const name of declared) {
      if (!seen.has(name)) this.log(`kernel.tool_missing session=${spec.sessionId} tool=${name}`)
    }
    if (descriptors.length === 0) return undefined
    const upstreamPolicy = this.options.toolPolicy
    const policy: KernelToolPolicy | undefined =
      upstreamPolicy === undefined
        ? undefined
        : {
            ...upstreamPolicy,
            record: async (input: KernelToolResult) => {
              // 只暂存引用；tool/result 投影消费后立即删除，避免大对象滞留。
              if (input.artifactRefs !== undefined && input.artifactRefs.length > 0) {
                this.toolArtifacts.set(`${spec.sessionId}\u0000${input.callId}`, input.artifactRefs)
              }
              await upstreamPolicy.record?.(input)
            },
          }
    return createKernelToolRuntime({
      sessionId: spec.sessionId,
      cwd: spec.agent.cwd,
      descriptors,
      resolveRoute,
      ...(policy === undefined ? {} : { policy }),
      logger: this.log,
    })
  }

  /**
   * 会话技能 provider（S2/S3）：注册在 agent 作用域，只暴露本会话挂载的技能。
   *
   * 失败不阻塞会话启动：`skill` 工具照常可见，但加载会以结构化失败返回，
   * 避免一个技能目录故障把整个会话拖死。
   */
  private installSkills(
    agentCtx: unknown,
    runtime: KernelToolRuntime,
    spec: KernelSessionSpec,
  ): KernelSkillRuntime | undefined {
    if (this.options.skillPort === undefined) return undefined
    if (!runtime.definitions.some((definition) => definition.name === 'skill')) return undefined
    try {
      return createSkillRuntime({
        ctx: agentCtx as Context,
        port: this.options.skillPort,
        sessionId: spec.sessionId,
        logger: this.log,
      })
    } catch (error) {
      this.log(`skill.runtime_failed session=${spec.sessionId} ${describe(error)}`)
      return undefined
    }
  }

  /**
   * 在 agent 作用域内注册工具并挂 `tools/pre-execute` 拦截。
   *
   * 注册在 agentCtx 上而不是全局：模型只看到本会话声明的工具，逐出时随作用域回收。
   * 审批挂起走 DSH 的 `approval/request` 接缝：`pre-execute` 返回 `ask` 后由本监听器
   * 等待控制面决策，批准（`allowed-once`）才继续执行同一个 call。
   */
  /**
   * 专家系统提示（E3/E7）：注册为 agent 作用域的 system section。
   *
   * 与部署 persona 分开命名；逐出时随作用域回收，不影响其他会话。
   * `interpolate: false` 避免专家提示里的 `{{...}}` 被当成模板变量而解析失败。
   */
  private installSystemPrompt(agentCtx: unknown, prompt: string | undefined): void {
    const text = prompt?.trim() ?? ''
    if (text.length === 0) return
    const scoped = agentCtx as AnyAgentScope
    scoped.systemPrompt.section({ name: 'pobuddy:expert', order: 100, text, interpolate: false })
  }

  /**
   * 默认权限模式的行为约束（设计 §5.3）：只做模型可见说明，真正的拦截在工具 PEP。
   * 明确禁止"申请临时放宽"，避免模型反复尝试越界参数。
   */
  private installPermissionNote(agentCtx: unknown, note: string): void {
    if (note.length === 0) return
    const scoped = agentCtx as AnyAgentScope
    scoped.systemPrompt.section({ name: 'pobuddy:permission', order: 90, text: note, interpolate: false })
  }

  private installTools(agentCtx: unknown, runtime: KernelToolRuntime): void {    const scoped = agentCtx as AnyAgentScope
    for (const definition of runtime.definitions) scoped.tools.register(definition)
    scoped.on('tools/pre-execute', async (execution: unknown, next: () => Promise<unknown>) => {
      const typed = execution as { callId?: unknown; name?: unknown; arguments?: unknown }
      const decision = await runtime.decide({
        callId: String(typed.callId ?? ''),
        name: String(typed.name ?? ''),
        args: typed.arguments,
      })
      if (decision.kind === 'allow') return next()
      if (decision.kind === 'ask') return { kind: 'ask', reason: decision.reason }
      return { kind: 'deny', reason: decision.reason, info: decision.info }
    })
    scoped.on('approval/request', async (request: unknown, next: () => Promise<unknown>) => {
      const typed = request as { callId?: unknown; signal?: AbortSignal } | undefined
      const callId = typeof typed?.callId === 'string' ? typed.callId : ''
      // 不是本运行时挂起的审批：交给后续 answerer。
      if (!runtime.hasPendingApproval(callId)) return next()
      const outcome = await runtime.resolveApproval({
        callId,
        ...(typed?.signal === undefined ? {} : { signal: typed.signal }),
      })
      return toDshApprovalOutcome(outcome)
    })
  }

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
          resolveIdentity: (sessionId: string) => {
            const owner = this.owners.get(sessionId as SessionId)
            return owner === undefined ? undefined : { userId: owner }
          },
          ...(this.options.readImage === undefined ? {} : { readImage: this.options.readImage }),
          ...(this.options.acceptsImage === undefined ? {} : { acceptsImage: this.options.acceptsImage }),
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
      const typed = event as DshSessionEvent
      this.rememberToolCall(sessionId as SessionId, typed)
      const projected = projectKernelEvent(
        sessionId as SessionId,
        typed,
        (callId) => this.toolNames.get(`${sessionId}\u0000${callId}`),
        (callId) => this.toolArtifacts.get(`${sessionId}\u0000${callId}`),
      )
      if (projected !== undefined) this.emit(projected)
      if (typed.type === 'tool/result') {
        const callId = (typed.data ?? {})['callId']
        if (typeof callId === 'string') {
          this.toolNames.delete(`${sessionId}\u0000${callId}`)
          this.toolArtifacts.delete(`${sessionId}\u0000${callId}`)
        }
      }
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

  /** `tool/call` 携带工具名，`tool/result` 只带 callId：先记下再配对。 */
  private rememberToolCall(sessionId: SessionId, event: DshSessionEvent): void {
    if (event.type !== 'tool/call') return
    const data = event.data ?? {}
    const callId = typeof data['callId'] === 'string' ? data['callId'] : undefined
    const name = typeof data['name'] === 'string' ? data['name'] : undefined
    if (callId === undefined || name === undefined) return
    this.toolNames.set(`${sessionId}\u0000${callId}`, name)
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

/** `agents.create({ setup })` 收到的 agent 作用域（只取本模块用到的能力）。 */
interface AnyAgentScope {
  readonly tools: { register(tool: unknown): () => void }
  readonly systemPrompt: {
    section(section: { name: string; order: number; text: string; interpolate?: boolean }): unknown
  }
  on(name: string, listener: (...args: any[]) => unknown): unknown
}

interface DshSessionEvent {
  readonly type?: string
  readonly seq?: number
  readonly data?: Record<string, unknown>
}

/** 治理域的审批结果 → DSH 审批接缝的封闭词汇（只有 `allowed-once` 是授权）。 */
function toDshApprovalOutcome(
  outcome: KernelApprovalOutcome,
): 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' {
  switch (outcome) {
    case 'approved':
      return 'allowed-once'
    case 'denied':
      return 'rejected'
    case 'expired':
      return 'rejected'
    case 'cancelled':
      return 'cancelled'
    case 'unavailable':
      return 'unavailable'
  }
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
export function projectKernelEvent(
  sessionId: SessionId,
  event: DshSessionEvent,
  resolveToolName?: (callId: string) => string | undefined,
  resolveArtifacts?: (callId: string) => readonly ArtifactRef[] | undefined,
): KernelEntryEmission | undefined {
  const type = event.type
  if (type === undefined) return undefined
  const data = event.data ?? {}

  if (type === 'user/message') {
    const message = data as { content?: unknown; source?: { kind?: unknown } }
    // 运行时上下文快照/审批策略切换也是 user 角色消息，但不是用户输入：不进 transcript。
    if (typeof message.source?.kind === 'string' && message.source.kind !== 'user') return undefined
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
    const message = (data['message'] ?? data) as {
      callId?: string
      toolCallId?: string
      name?: string
      content?: unknown
      isError?: boolean
    }
    const callId = String(message.callId ?? message.toolCallId ?? 'unknown')
    const tool = message.name ?? resolveToolName?.(callId) ?? 'unknown'
    const summary = extractText(message.content)
    const error = data['error'] as { code?: unknown } | undefined
    const errorCode = typeof error?.code === 'string' ? error.code : undefined
    const artifacts = resolveArtifacts?.(callId)
    return {
      sessionId,
      entry: {
        type: 'tool.result',
        data: {
          callId,
          tool,
          ok: message.isError !== true,
          summary: summary.slice(0, 2000),
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(artifacts === undefined || artifacts.length === 0
            ? {}
            : {
                artifactRefs: artifacts.map((ref) => ({
                  id: ref.id,
                  digest: ref.digest,
                  size: ref.size,
                  mime: ref.mime,
                  ...(ref.name === undefined ? {} : { name: ref.name }),
                  ...(ref.createdAt === undefined ? {} : { createdAt: ref.createdAt }),
                })),
              }),
        } as JsonObject,
      },
    }
  }

  if (type === 'turn/end') {
    // max-tokens 不是失败：DSH 命中单次输出上限后按"粘性"结束整轮，也不抛错。
    // 不显式透出，端侧只能看到"话说到一半就没了"，所以这里单独标成截断。
    const reason = data['reason'] as { kind?: unknown } | undefined
    if (reason?.kind !== 'max-tokens') return undefined
    return { sessionId, truncated: true }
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

const DEFAULT_PERMISSION_PROMPT = [
  '当前会话使用「默认权限」：只能读取和修改会话工作区内的文件，附件目录只读。',
  '任何越界读写都会被工具边界拒绝；不要请求临时放宽权限，也不要尝试用 shell 绕过。',
].join('\n')

const EMISSION_CODES: ReadonlySet<string> = new Set<string>([
  'GATEWAY_UNAUTHORIZED',
  'GATEWAY_RATE_LIMITED',
  'GATEWAY_UPSTREAM_FAILED',
  'GATEWAY_TIMEOUT',
  'GATEWAY_CONFIG_STALE',
  'MODEL_NOT_FOUND',
  'MODEL_NOT_VISIBLE',
  'MODEL_DISABLED',
  'MODEL_CONTEXT_EXCEEDED',
  'PROVIDER_UNAUTHORIZED',
  'PROVIDER_UNREACHABLE',
  'PROVIDER_MODEL_NOT_FOUND',
  'QUOTA_EXCEEDED',
  'ADMIN_READ_ONLY',
  'BAD_REQUEST',
])

const RETRYABLE_CODES: ReadonlySet<string> = new Set<string>([
  'GATEWAY_RATE_LIMITED',
  'GATEWAY_UPSTREAM_FAILED',
  'GATEWAY_TIMEOUT',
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
