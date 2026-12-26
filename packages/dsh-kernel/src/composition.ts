import { Context } from '@deepseek-ai/cordis'
import TimerPlugin from '@deepseek-ai/cordis-plugin-timer'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionStorePlugin from '@deepseek-ai/dsh-session-store'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { GatewayLlmAdapter } from './gateway-adapter.ts'

/**
 * 内核组合（设计 §3.2）。
 *
 * 全仓只有本包 import `@deepseek-ai/dsh-*`（升级面收敛在一处，见设计 §6 风险表）。
 * 装配顺序由服务依赖决定：
 *   sessionPersistence → sessionData → sessions → sessionProjections →
 *   systemPrompt → approval → tools → native registry → agents → agentLoop
 *
 * 与 DSH 官方 `sdk-minimal` 组合的差异只有两处：
 *   1. `sessions` 的持久化 provider 换成我们的实现（M2 落 `dsh-session-persistence` seam）；
 *   2. `llm` 路由注册的是 `GatewayLlmAdapter`，凭证与厂商细节留在网关上。
 */
export interface ComposeKernelOptions {
  /** DSH 会话日志根目录。 */
  readonly sessionRoot: string
  readonly adapter: GatewayLlmAdapter
  readonly personaPrefix?: string
  readonly logger?: (line: string) => void
}

export interface KernelAgentHandle {
  readonly id: string
  followup(message: unknown): void
  cancel(cause?: unknown): void
  whenIdle(): Promise<void>
}

export interface KernelContext {
  readonly ctx: Context
  dispose(): Promise<void>
}

type AnyRecord = Record<string, any>

export async function composeKernel(options: ComposeKernelOptions): Promise<KernelContext> {
  const log = options.logger ?? (() => undefined)
  const ctx = new Context() as unknown as AnyRecord
  const plugin = async (target: unknown, config?: unknown): Promise<void> => {
    await (ctx['plugin'] as (p: unknown, c?: unknown) => Promise<unknown>)(target, config)
  }

  await plugin(TimerPlugin)
  await plugin(LlmRuntime)
  await plugin(JsonlSessionPersistence, { root: options.sessionRoot, compression: 'none' })
  await plugin(PersistedSessionData)
  await plugin(SessionStorePlugin)
  await plugin(SessionProjection)
  await plugin(SystemPrompt, {
    personaPrefix: options.personaPrefix ?? 'You are a Pobuddy platform agent.',
    includeHarnessIdentity: false,
  })
  // 审批接缝（G3a）：`tools/pre-execute` 返回 ask 时由控制面注入的 answerer 挂起等待决策。
  await plugin(ApprovalService, { policy: 'ask' })
  // 技能注册表（S2）：会话级 provider 由 `host.installTools` 注入，模型侧只看到挂载技能。
  await plugin(SkillRegistry)
  await plugin(ToolsService)
  await plugin(NativeToolRegistry)
  await plugin(AgentRegistry)
  await plugin(AgentLoop, {})

  const llm = ctx['llm'] as AnyRecord
  llm['registerAdapter']([options.adapter.route], options.adapter)
  log(`kernel composed; route=${options.adapter.route}`)

  return {
    ctx: ctx as unknown as Context,
    async dispose() {
      const fiber = (ctx as AnyRecord)['fiber'] as { dispose(): unknown } | undefined
      await Promise.resolve(fiber?.dispose())
    },
  }
}

export function services(ctx: Context): AnyRecord {
  return ctx as unknown as AnyRecord
}

export type { AgentLoop, AgentRegistry }
