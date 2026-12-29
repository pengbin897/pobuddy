import { ClientError } from './errors.js'
import { eventSignature } from './projection.js'

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
const FATAL_CODES = new Set([
  'ADMIN_UNAUTHORIZED',
  'STORE_SESSION_NOT_FOUND',
  'ATTACH_FORBIDDEN',
  'ATTACH_BAD_FRAME',
])

/**
 * Client Attach 协议 v1 客户端。
 *
 * - 状态机：connecting → open → reconnecting（1/2/4/8/16/30s 退避）→ closed；
 * - 鉴权/无权错误视为终结状态，不自动重连；
 * - 前台恢复立即重试；页面隐藏期间不发起重连；
 * - 事件按签名去重，游标只前进不后退；
 * - epoch 变化表示写权转移：通知上层通过 HTTP 重拉历史。
 */
export class AttachClient {
  constructor(options) {
    this.options = options
    this.url = options.url
    this.sessionId = options.sessionId
    this.memberId = options.memberId ?? null
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
    }
    this.onState = options.onState ?? (() => undefined)
    this.onWelcome = options.onWelcome ?? (() => undefined)
    this.onEvent = options.onEvent ?? (() => undefined)
    this.onStream = options.onStream ?? (() => undefined)
    this.onError = options.onError ?? (() => undefined)
    this.onResync = options.onResync ?? (() => undefined)
    this.onAck = options.onAck ?? (() => undefined)
    this.createId = options.createId ?? defaultId

    this.state = 'closed'
    this.ready = false
    this.outbox = []
    this.cursor = Number(options.cursor ?? 0)
    this.epoch = null
    this.role = 'editor'
    this.readOnly = false
    this.readOnlyReason = null
    this.fatal = false
    this.visible = true
    this.stopped = true
    this.socket = null
    this.attempt = 0
    this.retryTimer = null
    this.pingTimer = null
    this.pendingResync = null
    this.seen = new Set()
    this.acks = new Map()
  }

  get snapshot() {
    return {
      state: this.state,
      cursor: this.cursor,
      epoch: this.epoch,
      role: this.role,
      readOnly: this.readOnly,
      readOnlyReason: this.readOnlyReason,
    }
  }

  start() {
    this.stopped = false
    this.fatal = false
    this.open()
  }

  stop() {
    this.stopped = true
    this.ready = false
    this.outbox.length = 0
    this.clearRetry()
    this.stopPing()
    this.rejectAcks(new ClientError('NETWORK_UNAVAILABLE', '连接已关闭', { retryable: false }))
    this.closeSocket()
    this.setState('closed')
  }

  retryNow() {
    if (this.fatal) return
    this.stopped = false
    this.attempt = 0
    this.clearRetry()
    this.open()
  }

  /** 页面可见性：隐藏时暂停重连，恢复可见立即重试。 */
  setVisible(visible) {
    this.visible = visible
    if (visible && this.state === 'reconnecting' && this.retryTimer === null) this.retryNow()
    if (!visible) this.clearRetry()
  }

  submit(text, uploadIds = []) {
    if (this.state !== 'open' || this.socket === null) {
      return Promise.reject(new ClientError('NETWORK_UNAVAILABLE', '连接未就绪，当前只读', { retryable: true }))
    }
    if (this.readOnly) {
      return Promise.reject(new ClientError('ADMIN_READ_ONLY', this.readOnlyReason ?? '当前只读'))
    }
    const submissionId = this.createId()
    const promise = new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.acks.delete(submissionId)
        reject(new ClientError('SUBMIT_TIMEOUT', '提交未被服务端确认', { retryable: true }))
      }, 15_000)
      this.acks.set(submissionId, { resolve, reject, timer })
    })
    const input = { text, ...(uploadIds.length === 0 ? {} : { uploadIds }) }
    const sent = this.send({ type: 'submit', submissionId, input })
    if (!sent) {
      this.rejectAcks(new ClientError('NETWORK_UNAVAILABLE', '连接已断开', { retryable: true }))
      return Promise.reject(new ClientError('NETWORK_UNAVAILABLE', '连接已断开', { retryable: true }))
    }
    return promise
  }

  cancel() {
    this.send({ type: 'cancel' })
  }

  ping() {
    this.send({ type: 'ping' })
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  open() {
    if (this.stopped || this.fatal) return
    if (typeof this.WebSocketImpl !== 'function') {
      this.setState('closed')
      this.onError(new ClientError('NETWORK_UNAVAILABLE', 'WebSocket 不可用', { retryable: false }))
      return
    }
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting')
    this.ready = false
    let socket
    try {
      socket = new this.WebSocketImpl(this.url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.attempt = 0
      // hello 必须先于任何业务帧：服务端只认 hello 之后建立的会话订阅。
      this.ready = false
      this.sendHello()
      this.startPing()
      this.setState('open')
    }
    socket.onmessage = (message) => {
      if (this.socket !== socket) return
      this.handleMessage(message?.data)
    }
    socket.onerror = () => {
      // 错误后浏览器会继续触发 close；重连统一在 onclose 处理。
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      this.ready = false
      this.outbox.length = 0
      this.stopPing()
      this.rejectAcks(new ClientError('NETWORK_UNAVAILABLE', '连接中断，当前只读', { retryable: true }))
      if (!this.stopped && !this.fatal) this.scheduleReconnect()
      else this.setState('closed')
    }
  }

  sendHello() {
    this.send({
      type: 'hello',
      sessionId: this.sessionId,
      cursor: this.cursor,
      ...(this.memberId === null ? {} : { memberId: this.memberId }),
    })
  }

  send(frame) {
    if (this.socket === null) return false
    // welcome 之前的业务帧先入队：hello 的订阅建立是异步的，提前发送会被服务端拒绝。
    if (!this.ready && frame.type !== 'hello') {
      this.outbox.push(frame)
      return true
    }
    return this.write(frame)
  }

  write(frame) {
    if (this.socket === null) return false
    try {
      this.socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  flushOutbox() {
    const frames = this.outbox.splice(0)
    for (const frame of frames) this.write(frame)
  }

  handleMessage(raw) {
    let frame
    try {
      frame = JSON.parse(String(raw))
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object') return

    if (frame.type === 'welcome') {
      this.ready = true
      const epoch = Number.isFinite(Number(frame.epoch)) ? Number(frame.epoch) : null
      const epochChanged = this.epoch !== null && epoch !== null && epoch !== this.epoch
      if (epoch !== null) this.epoch = epoch
      this.role = frame.role === 'viewer' ? 'viewer' : 'editor'
      this.readOnly = frame.readOnly === true
      this.readOnlyReason = typeof frame.readOnlyReason === 'string' ? frame.readOnlyReason : null
      const head = Number(frame.headSeq ?? 0)
      if (Number.isFinite(head)) this.cursor = Math.max(this.cursor, head)
      this.onWelcome(frame)
      const backlog = Array.isArray(frame.backlog) ? frame.backlog : []
      for (const event of backlog) this.deliver(event, true)
      if (this.pendingResync !== null) {
        const pending = this.pendingResync
        this.pendingResync = null
        this.onResync(pending)
      }
      if (epochChanged) this.onResync({ reason: 'epoch', fromSeq: Number(frame.fromSeq ?? 0) })
      this.flushOutbox()
      return
    }

    if (frame.type === 'event') {
      this.deliver(frame.event, false)
      return
    }

    // 未提交的输出增量：不参与 seq 去重与游标推进，直接交给渲染层。
    if (frame.type === 'stream') {
      const delta = frame.delta
      if (delta !== null && typeof delta === 'object' && delta.sessionId === this.sessionId) this.onStream(delta)
      return
    }

    if (frame.type === 'submission_ack') {
      const submissionId = String(frame.submissionId ?? '')
      const waiter = this.acks.get(submissionId)
      if (waiter !== undefined) {
        this.acks.delete(submissionId)
        this.timers.clearTimeout(waiter.timer)
        waiter.resolve(frame)
      }
      this.onAck(frame)
      return
    }

    if (frame.type === 'resync_required') {
      const fromSeq = Number(frame.fromSeq ?? 0)
      if (Number.isFinite(fromSeq) && fromSeq > 0) this.cursor = Math.max(this.cursor, fromSeq - 1)
      this.pendingResync = { reason: 'window', fromSeq: Number.isFinite(fromSeq) ? fromSeq : 0 }
      return
    }

    if (frame.type === 'error') {
      const shape = frame.error !== null && typeof frame.error === 'object' ? frame.error : {}
      const error = new ClientError(String(shape.code ?? 'UNKNOWN'), String(shape.message ?? 'attach error'), {
        retryable: shape.retryable === true,
        detail: shape.detail,
      })
      this.onError(error)
      if (FATAL_CODES.has(error.code)) {
        this.fatal = true
        this.stopped = true
        this.clearRetry()
        this.rejectAcks(error)
        this.closeSocket()
        this.setState('closed')
      } else {
        this.rejectAcks(error)
      }
      return
    }

    if (frame.type === 'pong') return
  }

  deliver(event, replay) {
    if (event === null || typeof event !== 'object') return
    if (event.sessionId !== this.sessionId) return
    const signature = eventSignature(event)
    if (signature !== null) {
      if (this.seen.has(signature)) return
      this.seen.add(signature)
    }
    const seq = Number(event.seq ?? 0)
    if (Number.isFinite(seq)) this.cursor = Math.max(this.cursor, seq)
    this.onEvent(event, { replay: replay === true })
  }

  scheduleReconnect() {
    this.setState('reconnecting')
    if (!this.visible || this.stopped || this.fatal) return
    if (this.retryTimer !== null) return
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]
    this.attempt += 1
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null
      if (!this.stopped && !this.fatal) this.open()
    }, delay)
  }

  startPing() {
    this.stopPing()
    this.pingTimer = this.timers.setInterval(() => this.ping(), 25_000)
  }

  stopPing() {
    if (this.pingTimer !== null) {
      this.timers.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  clearRetry() {
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  closeSocket() {
    const socket = this.socket
    this.socket = null
    if (socket === null) return
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try {
      socket.close()
    } catch {
      // 已关闭的 socket 再次 close 可忽略。
    }
  }

  setState(state) {
    if (this.state === state) return
    this.state = state
    this.onState(state)
  }

  rejectAcks(error) {
    for (const [submissionId, waiter] of this.acks) {
      this.acks.delete(submissionId)
      this.timers.clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
}

function defaultId() {
  const cryptoApi = globalThis.crypto
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  return `sub-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`
}
