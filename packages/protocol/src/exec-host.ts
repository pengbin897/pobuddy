import type { ArtifactRef } from './entries.ts'
import type { CallId, SessionId } from './ids.ts'
import type { JsonObject } from './json.ts'

/**
 * ExecHost：执行环境抽象（设计 §2.1 / §3.3）。
 * M1 提供 `in-process` 与 `ws-remote` 两种实现；阶段 2 的容器池与
 * ManagedWorker 只需新增实现，内核侧零改动。
 */
export type ExecHostKind = 'in-process' | 'ws-remote'

/** 能力信任级别（设计 §3.3 二维路由的第一维）。 */
export type TrustLevel = 'trusted' | 'code' | 'device'

export interface ExecInvokeRequest {
  readonly callId: CallId
  readonly tool: string
  readonly args: JsonObject
  readonly sessionId: SessionId
  /** 超时毫秒；省略由执行端默认值决定。 */
  readonly timeoutMs?: number
  /** 工作目录句柄（不是完整路径），执行端自行解析。 */
  readonly cwd?: string
  /** 环境变量白名单内容，执行端不得读取其他环境。 */
  readonly envWhitelist?: Readonly<Record<string, string>>
}

export interface ExecInvokeResult {
  readonly callId: CallId
  readonly ok: boolean
  readonly output?: JsonObject
  readonly error?: { readonly code: string; readonly message: string }
  /** 大产物只回传引用（设计 §3.6）。 */
  readonly artifacts?: readonly ArtifactRef[]
}

export interface ExecHost {
  readonly kind: ExecHostKind
  /** 执行一次工具调用。`signal` 中止时必须尽快返回 `EXEC_CANCELLED` 类错误。 */
  invoke(request: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult>
  cancel(callId: CallId): Promise<void>
}

/** 工具声明：内核把 ExecHost 暴露为工具时需要的最小元数据。 */
export interface ExecToolDescriptor {
  readonly name: string
  readonly description: string
  readonly trust: TrustLevel
  /** 参数 JSON Schema（保持为普通 JSON，便于跨进程传输）。 */
  readonly parameters: JsonObject
}
