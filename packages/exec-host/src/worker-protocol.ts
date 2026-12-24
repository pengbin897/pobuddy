import type { ArtifactRef, CallId, JsonObject, SessionId } from '@pobuddy/protocol'

/**
 * Worker 协议 v1（设计 §3.4.1）。
 *
 * 约束（M1 先行实现 invoke/result/error/cancel/ack，其余为占位）：
 * - 执行端**不感知会话**：invoke 只携带工具调用本身与最小上下文，不携带 transcript；
 * - `invoke` 幂等键 = callId，重复 callId 返回首个结果；
 * - 大产物只回传 Artifact Store 引用。
 */
export interface WorkerLabels {
  readonly pool?: string
  readonly os?: string
  readonly gpu?: string
  readonly team?: string
  readonly [key: string]: string | undefined
}

export type WorkerToControlFrame =
  | {
      readonly type: 'register'
      readonly workerId: string
      readonly name?: string
      readonly labels: WorkerLabels
      /** 可执行的能力命名空间，如 `fs.*`、`bash`、`cua.*`。 */
      readonly capabilities: readonly string[]
      /** 并发槽位数。 */
      readonly slots: number
    }
  | { readonly type: 'heartbeat'; readonly at: number; readonly inflight: number }
  | {
      readonly type: 'result'
      readonly callId: CallId
      readonly output?: JsonObject
      readonly artifacts?: readonly ArtifactRef[]
    }
  | { readonly type: 'error'; readonly callId: CallId; readonly code: string; readonly message: string }
  | { readonly type: 'progress'; readonly callId: CallId; readonly data: JsonObject }
  | { readonly type: 'ack'; readonly callId: CallId; readonly action: 'invoke' | 'cancel' }

export type ControlToWorkerFrame =
  | {
      readonly type: 'invoke'
      readonly callId: CallId
      readonly tool: string
      readonly args: JsonObject
      readonly sessionId: SessionId
      readonly timeoutMs?: number
      readonly cwd?: string
      readonly envWhitelist?: Readonly<Record<string, string>>
    }
  | { readonly type: 'cancel'; readonly callId: CallId }
  | { readonly type: 'registered'; readonly workerId: string }

export function isWorkerFrame(value: unknown): value is WorkerToControlFrame {
  if (typeof value !== 'object' || value === null) return false
  const type = (value as { type?: unknown }).type
  return (
    type === 'register' ||
    type === 'heartbeat' ||
    type === 'result' ||
    type === 'error' ||
    type === 'progress' ||
    type === 'ack'
  )
}

export function isControlFrame(value: unknown): value is ControlToWorkerFrame {
  if (typeof value !== 'object' || value === null) return false
  const type = (value as { type?: unknown }).type
  return type === 'invoke' || type === 'cancel' || type === 'registered'
}
