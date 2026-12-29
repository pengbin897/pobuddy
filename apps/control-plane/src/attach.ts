import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  PobuddyError,
  asSeq,
  asSessionId,
  asSubmissionId,
  toErrorShape,
  type AttachClientFrame,
  type AttachRole,
  type AttachServerFrame,
  type CommitEvent,
  type PobuddyErrorCode,
  type SessionDocument,
  type SessionStore,
  type UploadRecord,
} from '@pobuddy/protocol'
import type { ControlPlane, SubmissionEntry } from './runtime.ts'
import { buildBacklog } from './http.ts'
import type { LiveStreams } from './live.ts'
import { toAttachmentRef, type UploadService } from '@pobuddy/attachments'

export interface AttachMember {
  readonly id: string
  readonly role: 'owner' | 'admin' | 'member' | 'viewer'
  readonly status: 'active' | 'disabled'
}

export interface AttachOptions {
  readonly plane: ControlPlane
  readonly store: SessionStore
  /** 首屏与续传窗口（条数）。 */
  readonly backlogWindow?: number
  readonly logger?: (line: string) => void
  /** attach 路径，默认 /attach。 */
  readonly path?: string
  /** 端侧严格身份模式：hello 必须带 memberId，服务端据此做 owner 校验。 */
  readonly strictIdentity?: boolean
  /** 成员解析（治理域），用于严格身份与角色判定。 */
  readonly identity?: { lookup(memberId: string): AttachMember | null }
  /** 全局只读状态（治理域降级）。 */
  readonly readOnly?: () => boolean
  /** 当前写权，用于在 welcome 中下发 epoch（并发接管时端侧据此判断新旧）。 */
  readonly lease?: (sessionId: ReturnType<typeof asSessionId>) => { readonly epoch: number } | undefined
  /** 未提交的输出实时流；缺省时端侧只看到已提交条目。 */
  readonly live?: LiveStreams
  /** 附件服务（设计 §6.3）：提供时 submit 帧可携带 uploadIds。 */
  readonly uploads?: UploadService
}

interface Connection {
  readonly socket: WebSocket
  readonly sessionId: ReturnType<typeof asSessionId>
  readonly memberId: string | null
  role: AttachRole
  readOnly: boolean
  readOnlyReason: string | null
  lastSeq: number
  readonly sent: Set<string>
  readonly pending: CommitEvent[]
  ready: boolean
  unsubscribe: () => void
  unsubscribeLive: () => void
}

/**
 * Client Attach 协议 v1（设计 §3.7 / 任务 1.5）。
 *
 * - 订阅提交序列：只转发尚未发送过的已提交事件（同一 seq 可含 entries/document/task）；
 * - 断线续传：按 `cursor` 从存储补发，缺太多时回 `resync_required` 让客户端走 HTTP 拉取；
 * - 只读：viewer、全局降级、归档会话的任何写操作被拒并落审计样式的结构化日志；
 * - 严格身份：端侧测试形态启用时，hello 必须带 memberId，角色由服务端决定，不再信任客户端自报。
 */
export class AttachHub {
  private readonly options: AttachOptions
  private readonly log: (line: string) => void
  private readonly wss: WebSocketServer
  private readonly connections = new Map<WebSocket, Connection>()

  constructor(options: AttachOptions) {
    this.options = options
    this.log = options.logger ?? (() => undefined)
    this.wss = new WebSocketServer({ noServer: true })
    this.wss.on('connection', (socket) => {
      socket.on('close', () => this.cleanup(socket))
      socket.on('error', () => this.cleanup(socket))
      socket.on('message', (raw) => {
        void this.onFrame(socket, raw.toString())
      })
    })
  }

  /** 处理 HTTP upgrade；非 attach 路径返回 false 由调用方决定。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    if (path !== (this.options.path ?? '/attach')) return false
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req)
    })
    return true
  }

  async close(): Promise<void> {
    for (const connection of this.connections.values()) {
      connection.unsubscribe()
      connection.unsubscribeLive()
    }
    this.connections.clear()
    // 先终止残留客户端，否则 `wss.close()` 会一直等待它们断开。
    for (const client of this.wss.clients) client.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }

  get size(): number {
    return this.connections.size
  }

  private async onFrame(socket: WebSocket, raw: string): Promise<void> {
    let frame: AttachClientFrame
    try {
      frame = JSON.parse(raw) as AttachClientFrame
    } catch {
      this.send(socket, { type: 'error', error: toErrorShape(new PobuddyError('ATTACH_BAD_FRAME', 'invalid JSON frame')) })
      return
    }

    try {
      switch (frame.type) {
        case 'hello':
          await this.onHello(socket, frame)
          return
        case 'submit':
          await this.onSubmit(socket, frame)
          return
        case 'cancel':
          await this.onCancel(socket)
          return
        case 'resume':
          await this.onResume(socket, Number(frame.cursor))
          return
        case 'ping':
          this.send(socket, { type: 'pong' })
          return
        default:
          throw new PobuddyError('ATTACH_BAD_FRAME', `unknown frame type ${String((frame as { type?: string }).type)}`)
      }
    } catch (error) {
      const shape = toErrorShape(error)
      this.log(`attach.error ${shape.code}: ${shape.message}`)
      this.send(socket, { type: 'error', error: shape })
    }
  }

  private async onHello(socket: WebSocket, frame: Extract<AttachClientFrame, { type: 'hello' }>): Promise<void> {
    const sessionId = asSessionId(frame.sessionId)
    const cursor = Number(frame.cursor ?? 0)
    const memberId =
      typeof frame.memberId === 'string' && frame.memberId.trim().length > 0 ? frame.memberId.trim() : null

    // 读会话前先解析身份；严格模式下缺身份直接拒绝，不暴露会话是否存在。
    let member: AttachMember | null = null
    if (memberId !== null && this.options.identity !== undefined) {
      member = this.options.identity.lookup(memberId)
      if (member === null || member.status !== 'active') {
        this.reject(socket, 'ADMIN_UNAUTHORIZED', 'member identity is invalid')
        return
      }
    }
    if (this.options.strictIdentity === true && member === null) {
      this.reject(socket, 'ADMIN_UNAUTHORIZED', 'member identity is required')
      return
    }

    const summary = await this.options.store.readSummary(sessionId)
    if (member !== null && summary.document.owner !== member.id) {
      this.reject(socket, 'STORE_SESSION_NOT_FOUND', 'session not found')
      return
    }

    const role: AttachRole = member === null ? (frame.role === 'viewer' ? 'viewer' : 'editor') : member.role === 'viewer' ? 'viewer' : 'editor'
    const readOnlyReasons: string[] = []
    if (summary.document.status === 'archived') readOnlyReasons.push('已归档，恢复后可继续')
    if (role === 'viewer') readOnlyReasons.push('当前账号为只读')
    if (this.options.readOnly?.() === true) readOnlyReasons.push('服务端只读维护中')
    const readOnly = readOnlyReasons.length > 0
    const readOnlyReason = readOnlyReasons[0] ?? null

    this.cleanup(socket)

    const connection: Connection = {
      socket,
      sessionId,
      memberId,
      role,
      readOnly,
      readOnlyReason,
      lastSeq: cursor,
      sent: new Set<string>(),
      pending: [],
      ready: false,
      unsubscribe: () => undefined,
      unsubscribeLive: () => undefined,
    }
    connection.unsubscribe = this.options.store.subscribe((event) => this.enqueue(connection, event))

    let backlog: Awaited<ReturnType<typeof buildBacklog>>
    try {
      backlog = await buildBacklog(
        this.options.store,
        sessionId,
        this.options.backlogWindow ?? 200,
      )
    } catch (error) {
      connection.unsubscribe()
      throw error
    }
    const { fromSeq, headSeq, document } = backlog
    // 游标早于首屏窗口下界：历史缺太多，要求客户端改走 HTTP 拉取。
    if (cursor > 0 && cursor < fromSeq - 1) {
      this.send(socket, { type: 'resync_required', fromSeq: asSeq(fromSeq) })
    }
    const replay = backlog.backlog.filter((event) => Number(event.seq) > cursor)
    for (const event of replay) connection.sent.add(eventSignature(event))
    connection.lastSeq = Math.max(cursor, Number(headSeq))
    connection.role = role
    connection.readOnly = readOnly
    connection.readOnlyReason = readOnlyReason

    // 先订阅再取快照：两者在同一同步段内完成，快照与后续增量之间不留空窗。
    connection.unsubscribeLive =
      this.options.live?.subscribe(sessionId, (delta) => {
        if (!connection.ready) return
        this.send(connection.socket, { type: 'stream', delta })
      }) ?? (() => undefined)
    const liveSnapshot = this.options.live?.snapshot(sessionId) ?? null

    const epoch = this.options.lease?.(sessionId)?.epoch
    this.send(socket, {
      type: 'welcome',
      sessionId,
      role,
      headSeq: asSeq(headSeq),
      fromSeq: asSeq(fromSeq),
      document: member === null ? document : clientDocument(document),
      backlog: replay,
      // 无写者时 epoch=0；有写权后随接管递增，客户端据此判断写权是否转移。
      epoch: Number(epoch ?? 0),
      readOnly,
      readOnlyReason,
      ...(liveSnapshot === null ? {} : { stream: liveSnapshot }),
    })

    this.connections.set(socket, connection)
    connection.ready = true
    for (const event of connection.pending.splice(0)) this.deliver(connection, event)
    this.log(`attach.open session=${sessionId} role=${role} cursor=${cursor} head=${headSeq} readOnly=${readOnly}`)
  }

  private async onSubmit(socket: WebSocket, frame: Extract<AttachClientFrame, { type: 'submit' }>): Promise<void> {
    const connection = this.requireConnection(socket)
    await this.assertWritable(connection, 'submit')
    const submissionId = asSubmissionId(frame.submissionId)
    const text = frame.input?.text
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new PobuddyError('BAD_REQUEST', 'submission text is required')
    }
    await this.options.plane.precheckSubmit(connection.sessionId)
    const summary = await this.options.store.readSummary(connection.sessionId)
    const uploadIds = Array.isArray(frame.input?.uploadIds)
      ? frame.input.uploadIds.filter((id): id is string => typeof id === 'string')
      : []
    let modelText = text
    let entry: SubmissionEntry | undefined
    let records: readonly UploadRecord[] = []
    if (uploadIds.length > 0) {
      if (this.options.uploads === undefined) {
        throw new PobuddyError('BAD_REQUEST', 'attachments are not enabled on this deployment')
      }
      // 装配在 ack 之前完成：附件校验失败直接回错误，不产生"已提交"的假象。
      const assembled = await this.options.uploads.assemble({
        sessionId: connection.sessionId,
        owner: summary.document.owner,
        text,
        uploadIds,
      })
      modelText = assembled.submission.text
      records = assembled.records
      entry = {
        text,
        attachments: assembled.records.map(toAttachmentRef),
        ...(assembled.submission.context.length === 0 ? {} : { context: assembled.submission.context }),
      }
    }
    this.send(socket, { type: 'submission_ack', submissionId, seq: summary.headSeq })
    if (records.length > 0 && this.options.uploads !== undefined) {
      // 已确认的消息不能再被删除：先绑定，再异步执行本轮。
      await this.options.uploads.bind(records).catch((error: unknown) => {
        this.log(`attach.bind_failed session=${connection.sessionId} ${describe(error)}`)
      })
    }
    this.log(`attach.submit session=${connection.sessionId} submission=${submissionId} uploads=${uploadIds.length}`)
    void this.options.plane.submit(connection.sessionId, modelText, entry).catch((error: unknown) => {
      this.send(socket, {
        type: 'error',
        error: toErrorShape(error instanceof PobuddyError ? error : new PobuddyError('KERNEL_AGENT_FAILED', describe(error))),
      })
    })
  }

  private async onCancel(socket: WebSocket): Promise<void> {
    const connection = this.requireConnection(socket)
    await this.assertWritable(connection, 'cancel')
    await this.options.plane.cancel(connection.sessionId)
  }

  private async onResume(socket: WebSocket, cursor: number): Promise<void> {
    const connection = this.requireConnection(socket)
    const page = await this.options.store.readEntries(connection.sessionId, asSeq(cursor), this.options.backlogWindow ?? 200)
    const fromSeq = page.entries[0] === undefined ? Number(page.headSeq) : Number(page.entries[0].seq)
    if (cursor > 0 && cursor < fromSeq - 1) {
      this.send(socket, { type: 'resync_required', fromSeq: asSeq(fromSeq) })
    }
    for (const entry of page.entries) {
      this.deliver(connection, {
        kind: 'entries',
        sessionId: connection.sessionId,
        seq: entry.seq,
        entries: [entry],
      })
    }
    const summary = await this.options.store.readSummary(connection.sessionId)
    this.deliver(connection, {
      kind: 'document',
      sessionId: connection.sessionId,
      seq: summary.headSeq,
      document: connection.memberId === null ? summary.document : clientDocument(summary.document),
    })
    connection.lastSeq = Math.max(connection.lastSeq, Number(page.headSeq))
    this.log(`attach.resume session=${connection.sessionId} cursor=${cursor} head=${Number(page.headSeq)}`)
  }

  private enqueue(connection: Connection, event: CommitEvent): void {
    if (event.sessionId !== connection.sessionId) return
    if (!connection.ready) {
      connection.pending.push(event)
      return
    }
    this.deliver(connection, event)
  }

  /** 同一 seq 可能同时有 entries/document/task；按事件签名去重，不能只按 seq 丢弃。 */
  private deliver(connection: Connection, event: CommitEvent): void {
    if (event.sessionId !== connection.sessionId) return
    const signature = eventSignature(event)
    if (connection.sent.has(signature)) return
    connection.sent.add(signature)
    if (Number(event.seq) > connection.lastSeq) connection.lastSeq = Number(event.seq)
    this.send(connection.socket, { type: 'event', seq: event.seq, event })
  }

  private async assertWritable(connection: Connection, action: string): Promise<void> {
    if (connection.role === 'viewer') {
      this.log(`audit.attach_denied session=${connection.sessionId} role=viewer action=${action} reason=read-only`)
      throw new PobuddyError('ATTACH_FORBIDDEN', `viewer cannot ${action}`)
    }
    if (this.options.readOnly?.() === true) {
      this.log(`audit.attach_denied session=${connection.sessionId} action=${action} reason=degraded-read-only`)
      throw new PobuddyError('ADMIN_READ_ONLY', 'control plane is in read-only degraded mode')
    }
    const summary = await this.options.store.readSummary(connection.sessionId)
    if (summary.document.status === 'archived' || summary.document.status === 'closed') {
      this.log(`audit.attach_denied session=${connection.sessionId} action=${action} reason=${summary.document.status}`)
      throw new PobuddyError('ADMIN_READ_ONLY', `session is ${summary.document.status}`)
    }
  }

  private requireConnection(socket: WebSocket): Connection {
    const connection = this.connections.get(socket)
    if (connection === undefined) throw new PobuddyError('ATTACH_BAD_FRAME', 'send hello first')
    return connection
  }

  private reject(socket: WebSocket, code: PobuddyErrorCode, message: string): void {
    this.send(socket, { type: 'error', error: toErrorShape(new PobuddyError(code, message)) })
    setTimeout(() => {
      if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) socket.close(4401, code)
    }, 0).unref?.()
  }

  private send(socket: WebSocket, frame: AttachServerFrame): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame))
  }

  private cleanup(socket: WebSocket): void {
    const connection = this.connections.get(socket)
    if (connection === undefined) return
    this.connections.delete(socket)
    connection.unsubscribe()
    connection.unsubscribeLive()
    this.log(`attach.close session=${connection.sessionId}`)
  }
}

/** 端侧只拿到业务字段：不暴露本机路径与 system prompt。 */
function clientDocument(document: SessionDocument): SessionDocument {
  const { systemPrompt: _systemPrompt, ...agent } = document.agent
  return {
    ...document,
    agent: { ...agent, cwd: '<workspace>' },
  }
}

function eventSignature(event: CommitEvent): string {
  if (event.kind === 'entries') {
    return `entries:${Number(event.seq)}:${event.entries.map((entry) => String(entry.id)).join(',')}`
  }
  if (event.kind === 'task') return `task:${Number(event.seq)}:${event.task.id}`
  return `document:${Number(event.seq)}:${event.document.version}`
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
