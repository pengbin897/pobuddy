import WebSocket from 'ws'
import type { CallId, ExecHost, ExecHostKind, ExecInvokeRequest, ExecInvokeResult } from '@pobuddy/protocol'
import type { WorkerToControlFrame } from './worker-protocol.ts'

export interface WsRemoteOptions {
  readonly url: string
  /** 出站鉴权头（M1 用共享令牌；阶段 3 换成工具级短期令牌）。 */
  readonly token?: string
  readonly defaultTimeoutMs?: number
  readonly connectTimeoutMs?: number
}

interface Pending {
  readonly resolve: (result: ExecInvokeResult) => void
  readonly timer: NodeJS.Timeout
  readonly removeAbort: () => void
}

/**
 * 远程瘦执行端（设计 §2.1 / §3.4）。
 *
 * 关键语义：
 * - 内核零改动即可把工具调用路由到远端：本类只实现 `ExecHost`；
 * - 执行端被杀 → 所有在途调用立即以 `EXEC_UNAVAILABLE` 结构化失败，不抛异常；
 * - `invoke` 幂等由 callId 保证（对端去重），因此网络重试安全；
 * - 不接收 transcript，不持有任何凭证。
 */
export class WsRemoteExecHost implements ExecHost {
  readonly kind: ExecHostKind = 'ws-remote'
  private readonly options: WsRemoteOptions
  private socket: WebSocket | undefined
  private connecting: Promise<WebSocket> | undefined
  private readonly pending = new Map<CallId, Pending>()
  private closed = false

  constructor(options: WsRemoteOptions) {
    this.options = options
  }

  async connect(): Promise<void> {
    await this.ensureSocket()
  }

  async invoke(request: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult> {
    if (signal.aborted) return cancelled(request.callId)
    let socket: WebSocket
    try {
      socket = await this.ensureSocket()
    } catch (error) {
      return {
        callId: request.callId,
        ok: false,
        error: { code: 'EXEC_UNAVAILABLE', message: describe(error) },
      }
    }

    const timeoutMs = request.timeoutMs ?? this.options.defaultTimeoutMs ?? 60_000
    return new Promise<ExecInvokeResult>((resolve) => {
      const finish = (result: ExecInvokeResult): void => {
        const entry = this.pending.get(request.callId)
        if (entry !== undefined) {
          clearTimeout(entry.timer)
          entry.removeAbort()
          this.pending.delete(request.callId)
        }
        resolve(result)
      }

      const timer = setTimeout(() => {
        void this.cancel(request.callId)
        finish({ callId: request.callId, ok: false, error: { code: 'EXEC_TIMEOUT', message: `timed out after ${timeoutMs}ms` } })
      }, timeoutMs)

      const onAbort = (): void => {
        void this.cancel(request.callId)
        finish(cancelled(request.callId))
      }
      signal.addEventListener('abort', onAbort, { once: true })

      this.pending.set(request.callId, { resolve: finish, timer, removeAbort: () => signal.removeEventListener('abort', onAbort) })

      socket.send(
        JSON.stringify({
          type: 'invoke',
          callId: request.callId,
          tool: request.tool,
          args: request.args,
          sessionId: request.sessionId,
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          ...(request.envWhitelist === undefined ? {} : { envWhitelist: request.envWhitelist }),
        }),
        (error) => {
          if (error !== undefined && error !== null) {
            finish({ callId: request.callId, ok: false, error: { code: 'EXEC_UNAVAILABLE', message: describe(error) } })
          }
        },
      )
    })
  }

  async cancel(callId: CallId): Promise<void> {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify({ type: 'cancel', callId }))
  }

  /** 关闭连接；所有在途调用以结构化失败结束。 */
  close(reason = 'exec host closed'): void {
    this.closed = true
    this.failAll('EXEC_UNAVAILABLE', reason)
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined) socket.close()
  }

  get inflightCount(): number {
    return this.pending.size
  }

  private async ensureSocket(): Promise<WebSocket> {
    if (this.closed) throw new Error('exec host is closed')
    const existing = this.socket
    if (existing !== undefined && existing.readyState === WebSocket.OPEN) return existing
    if (this.connecting !== undefined) return this.connecting

    this.connecting = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(this.options.url, {
        ...(this.options.token === undefined ? {} : { headers: { authorization: `Bearer ${this.options.token}` } }),
      })
      const connectTimer = setTimeout(() => {
        socket.terminate()
        reject(new Error(`connect timeout after ${this.options.connectTimeoutMs ?? 5_000}ms`))
      }, this.options.connectTimeoutMs ?? 5_000)

      socket.once('open', () => {
        clearTimeout(connectTimer)
        this.socket = socket
        this.connecting = undefined
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(connectTimer)
        this.connecting = undefined
        reject(error)
      })
      socket.on('message', (data) => this.onFrame(data.toString()))
      socket.on('close', () => {
        if (this.socket === socket) this.socket = undefined
        // 断连即下线：在途调用结构化失败，绝不悬挂。
        this.failAll('EXEC_UNAVAILABLE', 'worker disconnected')
      })
    })
    return this.connecting
  }

  private onFrame(text: string): void {
    let frame: WorkerToControlFrame | { type?: string }
    try {
      frame = JSON.parse(text) as WorkerToControlFrame
    } catch {
      return
    }
    if (frame.type === 'result') {
      const typed = frame as Extract<WorkerToControlFrame, { type: 'result' }>
      this.settle(typed.callId, {
        callId: typed.callId,
        ok: true,
        ...(typed.output === undefined ? {} : { output: typed.output }),
        ...(typed.artifacts === undefined ? {} : { artifacts: typed.artifacts }),
      })
      return
    }
    if (frame.type === 'error') {
      const typed = frame as Extract<WorkerToControlFrame, { type: 'error' }>
      this.settle(typed.callId, {
        callId: typed.callId,
        ok: false,
        error: { code: typed.code, message: typed.message },
      })
    }
  }

  private settle(callId: CallId, result: ExecInvokeResult): void {
    const entry = this.pending.get(callId)
    entry?.resolve(result)
  }

  private failAll(code: string, message: string): void {
    for (const [callId, entry] of [...this.pending.entries()]) {
      entry.resolve({ callId, ok: false, error: { code, message } })
    }
    this.pending.clear()
  }
}

function cancelled(callId: CallId): ExecInvokeResult {
  return { callId, ok: false, error: { code: 'EXEC_CANCELLED', message: 'cancelled before dispatch' } }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
