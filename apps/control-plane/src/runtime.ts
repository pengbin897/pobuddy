import {
  PobuddyError,
  asSessionId,
  asSeq,
  asWriterId,
  assertJsonValue,
  createDocument,
  permissionModeOf,
  toErrorShape,
  withDocumentVersion,
  type AgentConfig,
  type CommitEvent,
  type NewEntry,
  type PermissionMode,
  type PobuddyErrorShape,
  type SessionDocument,
  type SessionId,
  type SessionStore,
  type SessionSummary,
  type UserAttachmentRef,
  type UserId,
  type WriterId,
  type WriterLease,
} from '@pobuddy/protocol'
import { withWriter } from '@pobuddy/session-store'
import type { DshKernelHost, KernelEntryEmission } from '@pobuddy/dsh-kernel'
import type { ControlGuard } from '@pobuddy/governance'
import { LiveStreams } from './live.ts'

export interface ControlPlaneOptions {
  readonly store: SessionStore
  readonly kernel: DshKernelHost
  /** 写权租约时长与续约间隔。 */
  readonly leaseTtlMs?: number
  readonly now?: () => number
  readonly logger?: (line: string) => void
  /** 治理门禁：只读降级、模型白名单、个人模式在真正写入前校验。 */
  readonly guard?: ControlGuard
  /** 全局只读状态（来自治理域），供端侧摘要与 attach 展示。 */
  readonly readOnly?: () => boolean
  /** 实时流缓冲；省略时按默认参数新建（测试可注入自定义合批间隔）。 */
  readonly live?: LiveStreams
  /**
   * 工具目录（G4）：创建会话时校验声明的工具都存在。
   * 省略即本部署没有工具，任何非空声明都会被拒绝。
   */
  readonly toolCatalog?: { has(name: string): boolean }
}

interface SessionRuntimeState {
  readonly lease: WriterLease
  readonly renewTimer: NodeJS.Timeout
  queue: Promise<void>
  /** 单会话发射串行链：保证内核事件按发生顺序落库（assistant 消息先于其后的提示）。 */
  emissions: Promise<void>
}

/**
 * 一次提交的附件上下文（设计 §6.5）。
 *
 * 模型收到的是装配后的全文（含附件正文），但 transcript 里保留用户原文，
 * 附件正文以 `context` 单独保存，历史气泡与"查看送入模型的内容"各自取所需。
 */
export interface SubmissionEntry {
  readonly text: string
  readonly attachments: readonly UserAttachmentRef[]
  readonly context?: string
}

/**
 * 控制面运行时（Kernel Host Service 与单提交线的粘合层）。
 *
 * 提交权责：
 * - 内核产出的每个事实（用户消息/模型响应/工具结果）由本层经持有写权的
 *   `commit` 落库后才可见——不存在"内存态"第二个事实源；
 * - 提交输入进入会话 inbox 队列串行化（多人 steer 不丢不乱）；
 * - 写权租约自动续约，实例宕机后由其他实例按纪元接管。
 */
export class ControlPlane {
  /** 未提交的输出实时流：只服务端内存持有，不是事实源。 */
  readonly live: LiveStreams
  private readonly store: SessionStore
  private readonly kernel: DshKernelHost
  private readonly leaseTtlMs: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly guard: ControlGuard | undefined
  private readonly readOnly: () => boolean
  private readonly toolCatalog: { has(name: string): boolean } | undefined
  private readonly runtimes = new Map<SessionId, SessionRuntimeState>()
  /** 已入队、尚未被内核投影成 user.message 的提交上下文；按会话 FIFO 消费。 */
  private readonly pendingUserEntries = new Map<SessionId, SubmissionEntry[]>()
  private readonly phase = new Map<SessionId, 'running' | 'idle'>()
  private readonly writerId: WriterId = asWriterId(`cp-${process.pid}`)
  private readonly unsubscribe: () => void
  private readonly unsubscribeStream: () => void
  private closed = false

  constructor(options: ControlPlaneOptions) {
    this.store = options.store
    this.kernel = options.kernel
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000
    this.now = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
    this.guard = options.guard
    this.readOnly = options.readOnly ?? (() => false)
    this.toolCatalog = options.toolCatalog
    this.live = options.live ?? new LiveStreams({ logger: this.log })
    this.unsubscribe = this.kernel.onEmission((emission) => {
      const state = this.runtimes.get(emission.sessionId)
      if (state === undefined) {
        void this.persistEmission(emission)
        return
      }
      // 同一会话的发射串行落库：否则相邻事件（assistant 消息与其后的截断提示）
      // 可能因并发提交而颠倒顺序。
      const task = state.emissions.then(() => this.persistEmission(emission))
      state.emissions = task.catch(() => undefined)
      void task
    })
    this.unsubscribeStream = this.kernel.onStream((delta) => this.live.receive(delta))
  }

  async createSession(input: {
    readonly sessionId?: string
    readonly owner?: string
    readonly title?: string
    readonly agent: AgentConfig
    readonly executionMode?: 'managed' | 'local'
    /** 权限模式（设计 §5）：缺省 `default`；由调用方先经治理门禁校验。 */
    readonly permissionMode?: PermissionMode
    /** 工作区归属（设计 §4）：创建时写入、之后不可变。 */
    readonly workspaceId?: string
    /** 专家绑定（E3）：与版本一起写入 Document，后续发布不影响本会话。 */
    readonly expert?: { readonly id: string; readonly version: string }
  }): Promise<SessionSummary> {
    const sessionId = asSessionId(input.sessionId ?? `sess-${crypto.randomUUID()}`)
    const owner = (input.owner ?? 'anonymous') as UserId
    this.assertToolsDeclared(input.agent.tools)
    await this.guard?.assertSessionCreate({
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      model: input.agent.model,
      tools: input.agent.tools,
      ...(input.executionMode === undefined ? {} : { executionMode: input.executionMode }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    })
    const document = createDocument({
      sessionId,
      owner,
      agent: input.agent,
      now: new Date(this.now()).toISOString(),
      ...(input.executionMode === undefined ? {} : { executionMode: input.executionMode }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.expert === undefined ? {} : { expert: input.expert }),
    })
    await this.store.createSession(document)
    this.log(`session.create id=${sessionId} owner=${owner} permission=${permissionModeOf(document)}`)
    return { sessionId, headSeq: asSeq(0), document }
  }

  /** 分叉：从已提交前缀创建独立会话，原会话不受影响（任务 1.6）。 */
  async forkSession(sessionId: SessionId, options: { fromSeq?: number; owner?: string } = {}): Promise<SessionSummary> {
    const parent = await this.store.readSummary(sessionId)
    const fromSeq = options.fromSeq ?? parent.headSeq
    if (fromSeq > parent.headSeq) {
      throw new PobuddyError('BAD_REQUEST', `fromSeq ${fromSeq} exceeds head ${parent.headSeq}`)
    }
    const childId = asSessionId(`sess-${crypto.randomUUID()}`)
    const now = new Date(this.now()).toISOString()
    const childDocument: SessionDocument = {
      ...parent.document,
      sessionId: childId,
      version: 0,
      status: 'active',
      owner: (options.owner ?? parent.document.owner) as UserId,
      createdAt: now,
      updatedAt: now,
      usage: { inputTokens: 0, outputTokens: 0, requests: 0 },
    }
    await this.store.createSession(childDocument)

    if (fromSeq > 0) {
      const page = await this.store.readEntries(sessionId, asSeq(0), Number(fromSeq))
      await withWriter(this.store, childId, this.writerId, async (lease) => {
        const entries = page.entries.map((entry) => ({
          type: entry.type,
          data: entry.data,
        }))
        if (entries.length > 0) {
          await this.store.commit({ sessionId: childId, epoch: lease.epoch, entries }, this.now())
        }
      })
    }
    this.log(`session.fork parent=${sessionId} child=${childId} fromSeq=${fromSeq}`)
    return this.store.readSummary(childId)
  }

  /** reset：写入一条 reset 标记，模型可见窗口从该点之后重新开始。 */
  async resetSession(sessionId: SessionId, reason?: string): Promise<CommitEvent> {
    const result = await withWriter(this.store, sessionId, this.writerId, async (lease) =>
      this.store.commit(
        {
          sessionId,
          epoch: lease.epoch,
          entries: [{ type: 'session.reset', data: reason === undefined ? {} : { reason } }],
        },
        this.now(),
      ),
    )
    await this.dropRuntime(sessionId)
    return result.events[0] as CommitEvent
  }

  async archiveSession(sessionId: SessionId): Promise<void> {
    await this.setStatus(sessionId, 'archived')
    await this.dropRuntime(sessionId)
    this.phase.delete(sessionId)
  }

  /**
   * 会话级工具声明（S3）：后挂载技能时把 `skill` 加入会话工具集。
   *
   * 只增不减：卸载后工具声明保留，但内核目录里没有技能时不会注册该工具，
   * 模型仍然看不到它（避免为了卸载再写一次会话文档）。
   */
  async declareTool(sessionId: SessionId, tool: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const document = await this.store.readDocument(sessionId)
      if (document.agent.tools.includes(tool)) return
      const next = withDocumentVersion(
        document,
        { agent: { ...document.agent, tools: [...document.agent.tools, tool] } },
        new Date(this.now()).toISOString(),
      )
      const mutation = { expectedVersion: document.version, next }
      const state = this.runtimes.get(sessionId)
      if (state !== undefined) {
        await this.store.commit({ sessionId, epoch: state.lease.epoch, document: mutation }, this.now())
        return
      }
      const committed = await withWriter(this.store, sessionId, this.writerId, async (lease) => {
        await this.store.commit({ sessionId, epoch: lease.epoch, document: mutation }, this.now())
        return true
      }).catch((error: unknown) => {
        if (error instanceof PobuddyError && error.code === 'STORE_DOCUMENT_VERSION_CONFLICT') return false
        throw error
      })
      if (committed === true) {
        this.log(`session.declare_tool id=${sessionId} tool=${tool}`)
        return
      }
    }
    throw new PobuddyError('STORE_DOCUMENT_VERSION_CONFLICT', `cannot declare tool for ${sessionId}`)
  }

  /**
   * 切换会话权限模式（设计 §5.6）。
   *
   * 文档是唯一真源：CAS 更新后不打断进行中的 turn；内核在下一次 `ensureSession`
   * 发现模式变化时丢弃旧作用域并按新模式重建，因此"下一次工具调用生效"。
   * 门禁与审计由调用方完成。
   */
  async setPermissionMode(sessionId: SessionId, mode: PermissionMode): Promise<SessionSummary> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const document = await this.store.readDocument(sessionId)
      if (permissionModeOf(document) === mode) return this.store.readSummary(sessionId)
      const next = withDocumentVersion(document, { permissionMode: mode }, new Date(this.now()).toISOString())
      const mutation = { expectedVersion: document.version, next }
      const state = this.runtimes.get(sessionId)
      if (state !== undefined) {
        await this.store.commit({ sessionId, epoch: state.lease.epoch, document: mutation }, this.now())
        this.log(`session.permission id=${sessionId} mode=${mode} active=true`)
        return this.store.readSummary(sessionId)
      }
      const committed = await withWriter(this.store, sessionId, this.writerId, async (lease) => {
        await this.store.commit({ sessionId, epoch: lease.epoch, document: mutation }, this.now())
        return true
      }).catch((error: unknown) => {
        if (error instanceof PobuddyError && error.code === 'STORE_DOCUMENT_VERSION_CONFLICT') return false
        throw error
      })
      if (committed === true) {
        this.log(`session.permission id=${sessionId} mode=${mode} active=false`)
        return this.store.readSummary(sessionId)
      }
    }
    throw new PobuddyError('STORE_DOCUMENT_VERSION_CONFLICT', `cannot change permission mode for ${sessionId}`)
  }

  /** 恢复归档会话：重新校验模型可见性与只读状态，失败时保持归档。 */
  async resumeSession(sessionId: SessionId): Promise<SessionSummary> {
    const document = await this.store.readDocument(sessionId)
    if (document.status !== 'archived') return this.store.readSummary(sessionId)
    await this.guard?.assertSubmit(sessionId)
    await this.setStatus(sessionId, 'active')
    this.log(`session.resume id=${sessionId}`)
    return this.store.readSummary(sessionId)
  }

  /** 端侧展示用运行态；仅来自服务端进程内状态，不由客户端推断。 */
  statusOf(sessionId: SessionId): 'running' | 'idle' {
    return this.phase.get(sessionId) ?? 'idle'
  }

  isReadOnly(): boolean {
    return this.readOnly()
  }

  /** 提交用户输入：进入 inbox 队列串行执行，返回该轮结束的 promise。 */
  /**
   * 提交前门禁的同步预检：让治理拒绝（只读、模型停用、授权撤销）能直接体现在 HTTP 状态码上，
   * 而不是先回 202、失败只留在日志里。
   */
  async precheckSubmit(sessionId: SessionId): Promise<void> {
    await this.guard?.assertSubmit(sessionId)
  }

  /**
   * 提交用户输入：进入 inbox 队列串行执行，返回该轮结束的 promise。
   *
   * `modelText` 是装配了附件上下文的全文；`entry` 给出时用于把内核投影出的
   * user.message 还原成"用户原文 + 附件引用 + 附件上下文"。
   */
  async submit(sessionId: SessionId, modelText: string, entry?: SubmissionEntry): Promise<void> {
    const runtime = await this.ensureRuntime(sessionId)
    const task = runtime.queue.then(async () => {
      await this.guard?.assertSubmit(sessionId)
      const document = await this.store.readDocument(sessionId)
      if (document.status === 'archived' || document.status === 'closed') {
        throw new PobuddyError('BAD_REQUEST', `session ${sessionId} is ${document.status}`)
      }
      this.phase.set(sessionId, 'running')
      if (entry !== undefined) this.pushPendingEntry(sessionId, entry)
      try {
        await this.kernel.ensureSession({
          sessionId,
          agent: document.agent,
          owner: String(document.owner),
          permissionMode: permissionModeOf(document),
        })
        // 图片只交出引用：字节由适配器按当前模型路由解析，transcript 与文档里都不存。
        const images = (entry?.attachments ?? []).flatMap((attachment) => {
          const image = attachment.image
          if (attachment.kind !== 'image' || image === undefined) return []
          return [
            {
              id: attachment.id,
              name: attachment.name,
              mime: attachment.mime,
              bytes: attachment.bytes,
              width: image.width,
              height: image.height,
            },
          ]
        })
        await this.kernel.submit(sessionId, modelText, images)
      } catch (error) {
        // 内核没有产出 user.message 时上下文不会被消费，必须撤回，避免污染下一轮。
        if (entry !== undefined) this.dropPendingEntry(sessionId, entry)
        await this.recordTurnFailure(sessionId, error)
        throw error
      } finally {
        this.phase.set(sessionId, 'idle')
      }
    })
    runtime.queue = task.catch(() => undefined)
    await task
  }

  async cancel(sessionId: SessionId): Promise<void> {
    await this.kernel.cancel(sessionId)
  }

  /** 冷启动：扫描未终结任务并逐会话恢复内核（设计 §4.3）。 */
  async recover(): Promise<{ resumed: number }> {
    const pending = await this.store.scanPendingTasks()
    const sessionIds = new Set(pending.map((task) => task.sessionId))
    for (const sessionId of sessionIds) {
      try {
        await this.ensureRuntime(sessionId)
      } catch (error) {
        this.log(`recover.failed session=${sessionId} ${describe(error)}`)
      }
    }
    return { resumed: sessionIds.size }
  }

  async close(): Promise<void> {
    this.closed = true
    this.unsubscribe()
    this.unsubscribeStream()
    this.live.close()
    for (const sessionId of [...this.runtimes.keys()]) await this.dropRuntime(sessionId)
    // 关闭不应被挂起的 turn 无限期拖住：有界等待后强制收尾。
    await Promise.race([
      this.kernel.shutdown(),
      new Promise<void>((resolve) => {
        setTimeout(() => {
          this.log('runtime.shutdown_timeout')
          resolve()
        }, 3_000).unref?.()
      }),
    ])
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private pushPendingEntry(sessionId: SessionId, entry: SubmissionEntry): void {
    const queue = this.pendingUserEntries.get(sessionId)
    if (queue === undefined) this.pendingUserEntries.set(sessionId, [entry])
    else queue.push(entry)
  }

  private dropPendingEntry(sessionId: SessionId, entry: SubmissionEntry): void {
    const queue = this.pendingUserEntries.get(sessionId)
    if (queue === undefined) return
    const index = queue.indexOf(entry)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) this.pendingUserEntries.delete(sessionId)
  }

  /**
   * 内核投影的 user.message 只带装配文本；这里换回用户原文并附上附件元数据。
   * 只有 `source: 'user'` 的提交会消费队列，系统注入消息不会错配。
   */
  private decorateUserEntry(sessionId: SessionId, entry: NewEntry): NewEntry {
    if (entry.type !== 'user.message') return entry
    if (entry.data['source'] !== 'user') return entry
    const queue = this.pendingUserEntries.get(sessionId)
    if (queue === undefined || queue.length === 0) return entry
    const next = queue.shift() as SubmissionEntry
    if (queue.length === 0) this.pendingUserEntries.delete(sessionId)
    return {
      ...entry,
      data: {
        ...entry.data,
        text: next.text,
        ...(next.attachments.length === 0
          ? {}
          : { attachments: assertJsonValue(next.attachments.map((item) => ({ ...item })), 'user.message.attachments') }),
        ...(next.context === undefined || next.context.length === 0 ? {} : { context: next.context }),
      },
    }
  }

  /** 会话级能力声明（G4）：目录外/未配置目录的工具一律拒绝，避免"声明了但永不执行"。 */
  private assertToolsDeclared(tools: readonly string[]): void {
    if (tools.length === 0) return
    const catalog = this.toolCatalog
    if (catalog === undefined) {
      throw new PobuddyError('BAD_REQUEST', `tool catalog is not configured; cannot declare tools: ${tools.join(', ')}`)
    }
    const unknown = tools.filter((tool) => !catalog.has(tool))
    if (unknown.length > 0) {
      throw new PobuddyError('BAD_REQUEST', `unknown tools: ${unknown.join(', ')}`)
    }
  }


  private async ensureRuntime(sessionId: SessionId): Promise<SessionRuntimeState> {
    if (this.closed) throw new PobuddyError('KERNEL_UNAVAILABLE', 'control plane is closed')
    const existing = this.runtimes.get(sessionId)
    if (existing !== undefined) {
      await this.store.readDocument(sessionId) // 确认会话仍存在
      return existing
    }
    const ttlMs = this.leaseTtlMs
    const lease = await this.acquireLeaseWithRetry(sessionId, ttlMs)
    const renewTimer = setInterval(() => {
      void this.store
        .renewWriter(lease, ttlMs, this.now())
        .catch((error: unknown) => this.log(`lease.renew_failed session=${sessionId} ${describe(error)}`))
    }, Math.max(1_000, Math.floor(ttlMs / 3)))
    renewTimer.unref?.()

    const state: SessionRuntimeState = { lease, renewTimer, queue: Promise.resolve(), emissions: Promise.resolve() }
    this.runtimes.set(sessionId, state)
    this.log(`runtime.activate session=${sessionId} epoch=${lease.epoch}`)
    return state
  }

  private async acquireLeaseWithRetry(sessionId: SessionId, ttlMs: number): Promise<WriterLease> {
    let lastError: unknown
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        return await this.store.acquireWriter(sessionId, this.writerId, ttlMs, this.now())
      } catch (error) {
        lastError = error
        if (!(error instanceof PobuddyError) || !error.retryable) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    throw lastError ?? new PobuddyError('STORE_WRITER_HELD', `cannot acquire writer for ${sessionId}`)
  }

  private async dropRuntime(sessionId: SessionId): Promise<void> {
    const state = this.runtimes.get(sessionId)
    this.phase.delete(sessionId)
    this.pendingUserEntries.delete(sessionId)
    // 运行时消失后未提交的增量不可能再结算：让端侧撤掉流式气泡。
    this.live.clear(sessionId)
    if (state === undefined) return
    this.runtimes.delete(sessionId)
    clearInterval(state.renewTimer)
    // 等待审批的 turn 可能挂起很久：先取消，再有界等待队列收尾（G3a）。
    await this.kernel.cancel(sessionId).catch(() => undefined)
    await settleBounded(Promise.all([state.queue, state.emissions]), 3_000)
    await this.store.releaseWriter(state.lease).catch(() => undefined)
    await this.kernel.evict(sessionId).catch(() => undefined)
    this.log(`runtime.deactivate session=${sessionId}`)
  }

  /** 内核事实 → 单提交线。只有成功提交后才对 attach 可见。 */
  private async persistEmission(emission: KernelEntryEmission): Promise<void> {
    if (emission.status !== undefined) this.phase.set(emission.sessionId, emission.status)
    if (emission.error !== undefined) await this.recordTurnFailure(emission.sessionId, emission.error)
    if (emission.truncated === true) await this.recordTruncation(emission.sessionId)
    const state = this.runtimes.get(emission.sessionId)
    if (state === undefined) {
      this.log(`emission.dropped session=${emission.sessionId} reason=no-runtime`)
      return
    }
    try {
      if (emission.entry !== undefined) {
        const entry = this.decorateUserEntry(emission.sessionId, emission.entry)
        await this.store.commit(
          { sessionId: emission.sessionId, epoch: state.lease.epoch, entries: [entry] },
          this.now(),
        )
      }
      if (emission.usage !== undefined) {
        await this.accumulateUsage(emission.sessionId, emission.usage.inputTokens, emission.usage.outputTokens)
      }
    } catch (error) {
      this.log(`emission.persist_failed session=${emission.sessionId} ${describe(error)}`)
    }
  }

  private async accumulateUsage(sessionId: SessionId, inputTokens: number, outputTokens: number): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const document = await this.store.readDocument(sessionId)
      const next = withDocumentVersion(
        document,
        {
          usage: {
            inputTokens: document.usage.inputTokens + inputTokens,
            outputTokens: document.usage.outputTokens + outputTokens,
            requests: document.usage.requests + 1,
          },
        },
        new Date(this.now()).toISOString(),
      )
      const state = this.runtimes.get(sessionId)
      if (state === undefined) return
      try {
        await this.store.commit(
          { sessionId, epoch: state.lease.epoch, document: { expectedVersion: document.version, next } },
          this.now(),
        )
        return
      } catch (error) {
        if (!(error instanceof PobuddyError) || error.code !== 'STORE_DOCUMENT_VERSION_CONFLICT') throw error
      }
    }
  }

  /** 本轮失败要可见：提交一条系统提示（取消/中止除外），再向调用方抛出。 */
  private async recordTurnFailure(sessionId: SessionId, error: unknown): Promise<void> {
    if (error instanceof Error && error.name === 'AbortError') return
    const shape = toErrorShape(error)
    if (shape.code === 'GATEWAY_ABORTED') return
    await this.commitNoticeEntry(sessionId, {
      type: 'system.notice',
      data: {
        level: 'warning',
        text: noticeText(shape),
        code: shape.code,
        retryable: shape.retryable,
      },
    })
  }

  /**
   * 本轮以 `max-tokens` 结束：回答被单次输出上限截断。
   * 不是失败（assistant 条目已落库），但不提示就会被当成"会话被掐断"。
   */
  private async recordTruncation(sessionId: SessionId): Promise<void> {
    await this.commitNoticeEntry(sessionId, {
      type: 'system.notice',
      data: {
        level: 'warning',
        text: noticeText({ code: 'OUTPUT_TRUNCATED', message: '', retryable: false }),
        code: 'OUTPUT_TRUNCATED',
        retryable: false,
      },
    })
  }

  /** 提示条目的统一落库口：有活跃运行时用其写权，否则临时持权。 */
  private async commitNoticeEntry(sessionId: SessionId, entry: NewEntry): Promise<void> {
    const at = this.now()
    try {
      const state = this.runtimes.get(sessionId)
      if (state !== undefined) {
        await this.store.commit({ sessionId, epoch: state.lease.epoch, entries: [entry] }, at)
        return
      }
      await withWriter(this.store, sessionId, this.writerId, async (lease) => {
        await this.store.commit({ sessionId, epoch: lease.epoch, entries: [entry] }, at)
      })
    } catch (failure) {
      this.log(`submit.notice_failed session=${sessionId} ${describe(failure)}`)
    }
  }

  /** CAS 修改会话状态；有活跃运行时用该写权，否则临时持权。 */
  private async setStatus(sessionId: SessionId, status: SessionDocument['status']): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const document = await this.store.readDocument(sessionId)
      const next = withDocumentVersion(document, { status }, new Date(this.now()).toISOString())
      const mutation = { expectedVersion: document.version, next }
      const state = this.runtimes.get(sessionId)
      if (state !== undefined) {
        await this.store.commit({ sessionId, epoch: state.lease.epoch, document: mutation }, this.now())
        return
      }
      const committed = await withWriter(this.store, sessionId, this.writerId, async (lease) => {
        await this.store.commit({ sessionId, epoch: lease.epoch, document: mutation }, this.now())
        return true
      }).catch((error: unknown) => {
        if (error instanceof PobuddyError && error.code === 'STORE_DOCUMENT_VERSION_CONFLICT') return false
        throw error
      })
      if (committed === true) return
    }
    throw new PobuddyError('STORE_DOCUMENT_VERSION_CONFLICT', `cannot update status for ${sessionId}`)
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 有界等待：取消后仍未收尾的 turn 不应无限期阻塞 reset/archive/close。 */
function settleBounded(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    void promise.catch(() => undefined).then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const NOTICE_COPY: Partial<Record<PobuddyErrorShape['code'], string>> = {
  MODEL_NOT_VISIBLE: '模型授权已撤销，无法继续提交',
  MODEL_DISABLED: '模型已停用，请选择其他模型',
  MODEL_NOT_FOUND: '模型已下线，请选择其他模型',
  MODEL_CONTEXT_EXCEEDED: '输入超出模型窗口，请压缩会话或减小输入',
  QUOTA_EXCEEDED: '配额已用尽，请稍后重试',
  GATEWAY_RATE_LIMITED: '请求过于频繁，请稍后重试',
  GATEWAY_CONFIG_STALE: '服务端模型配置同步中，暂不可提交',
  GATEWAY_UPSTREAM_FAILED: '模型服务暂不可用',
  GATEWAY_TIMEOUT: '模型响应超时，已生成内容未完成，请重试或把任务拆小',
  OUTPUT_TRUNCATED: '输出达到模型单次上限，本轮内容被截断；发送「继续」可接着写，或把任务拆成更小的步骤',
  PROVIDER_UNREACHABLE: '模型服务暂不可用',
  PROVIDER_MODEL_NOT_FOUND: '上游模型 ID 配置有误，请联系管理员核对',
  ADMIN_READ_ONLY: '服务端只读维护中',
  KERNEL_AGENT_FAILED: '本轮执行失败，请重试',
}

function noticeText(shape: PobuddyErrorShape): string {
  // 配额超限的 message 由网关生成，含命中维度、限额与可重试时间，比固定文案更有用；
  // 其余错误码仍用归一化文案，避免把上游原文或内部细节带进会话。
  if (shape.code === 'QUOTA_EXCEEDED' && shape.message.trim().length > 0) return shape.message
  return NOTICE_COPY[shape.code] ?? '本轮执行失败，请重试或联系管理员'
}
