import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  asCallId,
  type ArtifactRef,
  type ExecHost,
  type JsonObject,
  type SessionId,
  type TrustLevel,
} from '@pobuddy/protocol'

/**
 * 工具运行时（设计 §3.3–§3.5 的接入点，工作项 G1–G4）。
 *
 * 职责边界：
 * - 本模块只做「描述符 → DSH ToolDefinition」的编译与调度，不决定有哪些工具；
 * - 实际执行一律经 `ExecHost.invoke`，进程内/远程/容器只替换 ExecHost 实现；
 * - 受理决策（放置 + 审批）由外部 `KernelToolPolicy` 注入，避免内核依赖治理域。
 */

/** 一个可暴露给模型的工具描述（来自控制面目录，MCP 工具后续也走同一形状）。 */
export interface KernelToolDescriptor {
  readonly name: string
  readonly description: string
  readonly trust: TrustLevel
  /** 参数 JSON Schema（保持普通 JSON，便于跨进程与 MCP 复用）。 */
  readonly parameters: JsonObject
  /** 协作式超时预算；省略由执行端默认值决定。 */
  readonly timeoutMs?: number
}

export interface KernelToolAuthorization {
  readonly sessionId: SessionId
  readonly callId: string
  readonly tool: string
  readonly trust: TrustLevel
  /** 放置结果（ExecHost.kind），用于审计与高合规判定。 */
  readonly placement: string
  readonly args: JsonObject
}

export type KernelToolDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'deny'; readonly code: string; readonly reason: string }
  | {
      readonly decision: 'approval-required'
      readonly code: string
      readonly reason: string
      readonly approvalId?: string
    }

export interface KernelToolResult {
  readonly sessionId: SessionId
  readonly callId: string
  readonly tool: string
  readonly ok: boolean
  readonly summary: string
  /** 与受理时一致的参数摘要，用于把一次性审批兑换成已使用。 */
  readonly paramsSummary: string
  readonly errorCode?: string
  /** 工具产出的大对象只回传引用（设计 §3.6）；由控制面投影进 tool.result。 */
  readonly artifactRefs?: readonly ArtifactRef[]
  readonly durationMs: number
}

/** 审批挂起的等待结果（G3a）；除 `approved` 外一律不执行工具。 */
export type KernelApprovalOutcome = 'approved' | 'denied' | 'expired' | 'cancelled' | 'unavailable'

export interface KernelApprovalWait {
  readonly sessionId: SessionId
  readonly callId: string
  readonly tool: string
  readonly approvalId: string
  /** 调用取消信号：abort 即撤回等待（不消费审批）。 */
  readonly signal?: AbortSignal
}

/** 控制面注入的受理策略：放置校验 + 审批 + 审计。 */
export interface KernelToolPolicy {
  authorize(input: KernelToolAuthorization): Promise<KernelToolDecision> | KernelToolDecision
  /**
   * 审批挂起：真正 suspend 当前 turn，等人工决策后返回结果（G3a）。
   * 省略时审批型调用退化为「拒绝本次调用、批准后重试」。
   */
  awaitDecision?(input: KernelApprovalWait): Promise<KernelApprovalOutcome> | KernelApprovalOutcome
  record?(input: KernelToolResult): Promise<void> | void
}

/** 放置结果：拒绝时保留结构化原因，避免内核把所有拒绝都压成 EXEC_UNAVAILABLE。 */
export type KernelToolRoute =
  | { readonly allowed: true; readonly host: ExecHost }
  | { readonly allowed: false; readonly code: string; readonly reason: string }

/** 把工具名解析到执行端；返回 undefined 视为未配置执行面（fail-closed）。 */
export type KernelToolRouteResolver = (input: {
  readonly sessionId: SessionId
  readonly tool: string
  readonly trust: TrustLevel
}) => KernelToolRoute | undefined | Promise<KernelToolRoute | undefined>

export interface KernelToolRuntimeOptions {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly descriptors: readonly KernelToolDescriptor[]
  readonly resolveRoute: KernelToolRouteResolver
  readonly policy?: KernelToolPolicy
  readonly logger?: (line: string) => void
}

/** `tools/pre-execute` 的决策形状（与 DSH PreToolDecision 的 allow/deny/ask 对齐）。 */
export type KernelPreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'ask'; readonly reason: string }
  | {
      readonly kind: 'deny'
      readonly reason: string
      readonly info: { readonly name: string; readonly code: string }
    }

export interface KernelToolRuntime {
  readonly definitions: readonly ToolDefinition[]
  /** 每会话只有一个运行时；逐出/重建时清理 call 缓存。 */
  decide(execution: { readonly callId: string; readonly name: string; readonly args: unknown }): Promise<KernelPreToolDecision>
  /** 本运行时是否有该 callId 的挂起审批（用于 `approval/request` 认领与委托）。 */
  hasPendingApproval(callId: string): boolean
  /** 等待人工决策；返回 `unavailable` 表示没有可用的审批通道或等待失败。 */
  resolveApproval(input: { readonly callId: string; readonly signal?: AbortSignal }): Promise<KernelApprovalOutcome>
  dispose(): void
}

const POLICY_INFO_NAME = 'PobuddyToolPolicy'

const APPROVAL_OUTCOMES: ReadonlySet<string> = new Set<KernelApprovalOutcome>([
  'approved',
  'denied',
  'expired',
  'cancelled',
  'unavailable',
])

export function createKernelToolRuntime(options: KernelToolRuntimeOptions): KernelToolRuntime {
  const log = options.logger ?? (() => undefined)
  const byName = new Map(options.descriptors.map((descriptor) => [descriptor.name, descriptor]))
  /** 受理与执行之间共享的路由结果：同一 callId 只解析一次，避免放置漂移。 */
  const routes = new Map<string, ExecHost>()
  /** 已挂起、等待人工决策的审批：callId → approvalId / tool（G3a）。 */
  const pendingApprovals = new Map<string, { readonly tool: string; readonly approvalId: string }>()

  const deny = (code: string, reason: string): KernelPreToolDecision => ({
    kind: 'deny',
    reason,
    info: { name: POLICY_INFO_NAME, code },
  })

  const resolveRoute = async (tool: string, trust: TrustLevel): Promise<KernelToolRoute | undefined> =>
    options.resolveRoute({ sessionId: options.sessionId, tool, trust })

  const record = async (input: Omit<KernelToolResult, 'sessionId'>): Promise<void> => {
    if (options.policy?.record === undefined) return
    try {
      await options.policy.record({ sessionId: options.sessionId, ...input })
    } catch (error) {
      log(`tool.record_failed tool=${input.tool} ${describe(error)}`)
    }
  }

  const definitions = options.descriptors.map((descriptor) =>
    toToolDefinition(descriptor, {
      sessionId: options.sessionId,
      cwd: options.cwd,
      routes,
      resolveRoute,
      record,
    }),
  )

  return {
    definitions,
    async decide(execution) {
      const descriptor = byName.get(execution.name)
      if (descriptor === undefined) {
        return deny('TOOL_NOT_FOUND', `工具 ${execution.name} 不在本会话的能力声明内`)
      }
      const route = await resolveRoute(descriptor.name, descriptor.trust)
      if (route === undefined) {
        return deny(
          'EXEC_UNAVAILABLE',
          `工具 ${execution.name} 没有可用执行端（能力未注册、已禁用或放置策略拒绝）`,
        )
      }
      if (!route.allowed) return deny(route.code, route.reason)
      routes.set(execution.callId, route.host)

      if (options.policy === undefined) return { kind: 'allow' }
      let decision: KernelToolDecision
      try {
        decision = await options.policy.authorize({
          sessionId: options.sessionId,
          callId: execution.callId,
          tool: descriptor.name,
          trust: descriptor.trust,
          placement: route.host.kind,
          args: asJsonObject(execution.args),
        })
      } catch (error) {
        routes.delete(execution.callId)
        log(`tool.authorize_failed tool=${execution.name} ${describe(error)}`)
        return deny('TOOL_POLICY_FAILED', `工具 ${execution.name} 的策略判定失败，已按 fail-closed 拒绝`)
      }
      if (decision.decision === 'allow') return { kind: 'allow' }
      if (decision.decision === 'approval-required' && decision.approvalId !== undefined && options.policy.awaitDecision !== undefined) {
        // 审批挂起：保留路由，等人工决策后再由 execute 使用同一执行端。
        pendingApprovals.set(execution.callId, { tool: descriptor.name, approvalId: decision.approvalId })
        log(`tool.approval_pending tool=${descriptor.name} approval=${decision.approvalId} call=${execution.callId}`)
        return { kind: 'ask', reason: decision.reason }
      }
      routes.delete(execution.callId)
      const reason =
        decision.decision === 'approval-required'
          ? `${decision.reason}；批准后重试同一调用即可执行`
          : decision.reason
      return deny(decision.code, reason)
    },
    hasPendingApproval(callId) {
      return pendingApprovals.has(callId)
    },
    async resolveApproval(input) {
      const pending = pendingApprovals.get(input.callId)
      if (pending === undefined) return 'unavailable'
      pendingApprovals.delete(input.callId)
      const awaitDecision = options.policy?.awaitDecision
      if (awaitDecision === undefined) {
        routes.delete(input.callId)
        return 'unavailable'
      }
      try {
        const outcome = await awaitDecision({
          sessionId: options.sessionId,
          callId: input.callId,
          tool: pending.tool,
          approvalId: pending.approvalId,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const normalized: KernelApprovalOutcome = APPROVAL_OUTCOMES.has(outcome) ? outcome : 'unavailable'
        log(`tool.approval_resolved tool=${pending.tool} approval=${pending.approvalId} outcome=${normalized}`)
        // 非批准结果不会进入 execute：立刻回收受理时缓存的路由。
        if (normalized !== 'approved') routes.delete(input.callId)
        return normalized
      } catch (error) {
        routes.delete(input.callId)
        log(`tool.approval_failed tool=${pending.tool} approval=${pending.approvalId} ${describe(error)}`)
        return 'unavailable'
      }
    },
    dispose() {
      routes.clear()
      pendingApprovals.clear()
    },
  }
}

interface DefinitionContext {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly routes: Map<string, ExecHost>
  readonly resolveRoute: (tool: string, trust: TrustLevel) => Promise<KernelToolRoute | undefined>
  readonly record: (input: Omit<KernelToolResult, 'sessionId'>) => Promise<void>
}

function toToolDefinition(descriptor: KernelToolDescriptor, context: DefinitionContext): ToolDefinition {
  return {
    name: descriptor.name,
    description: descriptor.description,
    parameters: { ...descriptor.parameters },
    ...(descriptor.timeoutMs === undefined ? {} : { timeoutMs: descriptor.timeoutMs }),
    output: {
      schema: { type: 'object', additionalProperties: true } as JsonSchemaNode,
      render: (_args, value) => [{ type: 'text', text: renderToolValue(value) }],
    },
    async execute(args, exec) {
      const callId = String(exec.callId)
      let host = context.routes.get(callId)
      if (host === undefined) {
        const route = await context.resolveRoute(descriptor.name, descriptor.trust)
        if (route === undefined) {
          throw new HarnessError(`tool ${descriptor.name} has no execution host`, 'EXEC_UNAVAILABLE')
        }
        if (!route.allowed) throw new HarnessError(route.reason, route.code)
        host = route.host
      }
      context.routes.delete(callId)
      const startedAt = Date.now()
      const paramsSummary = summarizeToolArgs(args)
      let result: Awaited<ReturnType<ExecHost['invoke']>>
      try {
        result = await host.invoke(
          {
            callId: asCallId(callId),
            tool: descriptor.name,
            args: asJsonObject(args),
            sessionId: context.sessionId,
            cwd: context.cwd,
            ...(descriptor.timeoutMs === undefined ? {} : { timeoutMs: descriptor.timeoutMs }),
          },
          exec.signal,
        )
      } catch (error) {
        const code = error instanceof HarnessError ? error.code : 'EXEC_REMOTE_ERROR'
        const message = error instanceof Error ? error.message : String(error)
        await context.record({
          callId,
          tool: descriptor.name,
          ok: false,
          summary: message,
          paramsSummary,
          errorCode: code,
          durationMs: Date.now() - startedAt,
        })
        throw new HarnessError(`tool ${descriptor.name} failed: ${message}`, code)
      }
      const durationMs = Date.now() - startedAt
      if (!result.ok) {
        const code = result.error?.code ?? 'EXEC_REMOTE_ERROR'
        const message = result.error?.message ?? `tool ${descriptor.name} failed`
        await context.record({
          callId,
          tool: descriptor.name,
          ok: false,
          summary: message,
          paramsSummary,
          errorCode: code,
          durationMs,
        })
        throw new HarnessError(message, code)
      }
      const output = result.output ?? {}
      await context.record({
        callId,
        tool: descriptor.name,
        ok: true,
        summary: renderToolValue(output),
        paramsSummary,
        ...(result.artifacts === undefined || result.artifacts.length === 0
          ? {}
          : { artifactRefs: result.artifacts }),
        durationMs,
      })
      return output
    },
  }
}

/** 模型只接受 JSON 对象参数；非对象按空参数处理，由工具自己校验。 */
export function asJsonObject(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as JsonObject
}

/**
 * 工具参数摘要：受理与结果入账必须用同一函数，保证审批 digest 可命中。
 * 只在同一进程内使用，不做脱敏（治理域落库前会再脱敏/截断）。
 */
export function summarizeToolArgs(value: unknown): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? {})
  } catch {
    text = String(value)
  }
  return text.length <= 2000 ? text : `${text.slice(0, 2000)}…`
}

/** 模型可见文本：字符串原样，其余按 JSON 渲染。 */
export function renderToolValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
