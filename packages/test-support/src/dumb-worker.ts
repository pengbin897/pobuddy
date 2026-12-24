import { WebSocketServer, type WebSocket } from 'ws'
import type { CallId, JsonObject } from '@pobuddy/protocol'

export type WorkerTool = (args: JsonObject, signal: AbortSignal) => Promise<JsonObject | void>

export interface DumbWorkerOptions {
  readonly tools: Readonly<Record<string, WorkerTool>>
  readonly workerId?: string
  readonly port?: number
  /** 模拟执行耗时。 */
  readonly defaultDelayMs?: number
}

export interface DumbWorker {
  readonly url: string
  readonly port: number
  /** 收到的调用（callId → 次数），用于验证 callId 幂等。 */
  readonly invocations: Map<string, number>
  close(): Promise<void>
}

/**
 * 哑执行端（任务 0.2 的对端）：只认工具名、执行、回结果，不加载 kernel、
 * 不感知会话、不持有任何模型凭证。对重复 callId 返回首个结果（网络重试安全）。
 */
export async function startDumbWorker(options: DumbWorkerOptions): Promise<DumbWorker> {
  const invocations = new Map<string, number>()
  const results = new Map<string, string>()
  const inflight = new Map<CallId, AbortController>()
  const server = new WebSocketServer({ port: options.port ?? 0, host: '127.0.0.1' })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0

  server.on('connection', (socket: WebSocket) => {
    socket.send(
      JSON.stringify({
        type: 'register',
        workerId: options.workerId ?? 'dumb-worker-1',
        name: 'dumb-worker',
        labels: { pool: 'test', os: process.platform },
        capabilities: Object.keys(options.tools),
        slots: 4,
      }),
    )
    socket.send(JSON.stringify({ type: 'heartbeat', at: Date.now(), inflight: 0 }))

    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, any>
      if (frame['type'] === 'cancel') {
        inflight.get(frame['callId'] as CallId)?.abort()
        socket.send(JSON.stringify({ type: 'ack', callId: frame['callId'], action: 'cancel' }))
        return
      }
      if (frame['type'] !== 'invoke') return

      const callId = frame['callId'] as CallId
      const cached = results.get(callId)
      if (cached !== undefined) {
        socket.send(cached)
        return
      }
      invocations.set(callId, (invocations.get(callId) ?? 0) + 1)

      const tool = options.tools[frame['tool'] as string]
      if (tool === undefined) {
        const payload = JSON.stringify({ type: 'error', callId, code: 'EXEC_UNAVAILABLE', message: `unknown tool ${String(frame['tool'])}` })
        results.set(callId, payload)
        socket.send(payload)
        return
      }

      const controller = new AbortController()
      inflight.set(callId, controller)
      void (async () => {
        try {
          if (options.defaultDelayMs !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, options.defaultDelayMs))
          }
          const output = await tool((frame['args'] as JsonObject) ?? {}, controller.signal)
          const payload = JSON.stringify({ type: 'result', callId, ...(output === undefined ? {} : { output }) })
          results.set(callId, payload)
          if (socket.readyState === socket.OPEN) socket.send(payload)
        } catch (error) {
          const payload = JSON.stringify({
            type: 'error',
            callId,
            code: 'EXEC_REMOTE_ERROR',
            message: error instanceof Error ? error.message : String(error),
          })
          results.set(callId, payload)
          if (socket.readyState === socket.OPEN) socket.send(payload)
        } finally {
          inflight.delete(callId)
        }
      })()
    })
  })

  return {
    url: `ws://127.0.0.1:${port}`,
    port,
    invocations,
    async close() {
      for (const controller of inflight.values()) controller.abort()
      // 先强制断开残留连接（模拟 worker 被杀），再关闭监听，
      // 否则 server.close() 会一直等待这些连接。
      for (const client of server.clients) client.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
