import {
  PobuddyError,
  type CallId,
  type ExecHost,
  type ExecHostKind,
  type ExecInvokeRequest,
  type ExecInvokeResult,
  type JsonObject,
} from '@pobuddy/protocol'

export type LocalToolHandler = (
  request: ExecInvokeRequest,
  signal: AbortSignal,
) => Promise<{ output?: JsonObject; artifacts?: ExecInvokeResult['artifacts'] }>

export interface InProcessOptions {
  readonly handlers?: Readonly<Record<string, LocalToolHandler>>
  readonly defaultTimeoutMs?: number
}

/**
 * 进程内执行端：承载"可信能力"（设计 §2.1 第一行）。
 * 未注册的工具直接以 `EXEC_UNAVAILABLE` 结构化失败，绝不静默降级。
 */
export class InProcessExecHost implements ExecHost {
  readonly kind: ExecHostKind = 'in-process'
  private readonly handlers = new Map<string, LocalToolHandler>()
  private readonly defaultTimeoutMs: number
  private readonly inflight = new Map<CallId, AbortController>()

  constructor(options: InProcessOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    for (const [tool, handler] of Object.entries(options.handlers ?? {})) {
      this.handlers.set(tool, handler)
    }
  }

  /** 注册/替换一个进程内工具（组合期使用）。 */
  register(tool: string, handler: LocalToolHandler): void {
    this.handlers.set(tool, handler)
  }

  listTools(): readonly string[] {
    return [...this.handlers.keys()]
  }

  async invoke(request: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult> {
    const handler = this.handlers.get(request.tool)
    if (handler === undefined) {
      return {
        callId: request.callId,
        ok: false,
        error: { code: 'EXEC_UNAVAILABLE', message: `tool ${request.tool} is not registered in-process` },
      }
    }

    const controller = new AbortController()
    const onAbort = (): void => controller.abort(signal.reason)
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
    this.inflight.set(request.callId, controller)

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new PobuddyError('EXEC_TIMEOUT', `tool ${request.tool} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    try {
      const result = await handler(request, controller.signal)
      return {
        callId: request.callId,
        ok: true,
        ...(result.output === undefined ? {} : { output: result.output }),
        ...(result.artifacts === undefined ? {} : { artifacts: result.artifacts }),
      }
    } catch (error) {
      const aborted = controller.signal.aborted
      // 工具主动抛出的 PobuddyError 保留结构化错误码（如 OFFICE_SPEC_INVALID），
      // 不再压成 EXEC_REMOTE_ERROR；内部异常仍按执行端失败处理。
      const code =
        timedOut
          ? 'EXEC_TIMEOUT'
          : aborted
            ? 'EXEC_CANCELLED'
            : error instanceof PobuddyError
              ? error.code
              : 'EXEC_REMOTE_ERROR'
      return {
        callId: request.callId,
        ok: false,
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      this.inflight.delete(request.callId)
    }
  }

  async cancel(callId: CallId): Promise<void> {
    this.inflight.get(callId)?.abort(new PobuddyError('EXEC_CANCELLED', 'cancelled by control plane'))
  }
}
