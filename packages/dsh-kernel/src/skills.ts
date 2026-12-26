import type { Context } from '@deepseek-ai/cordis'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import {
  BUNDLED_SKILL_RANK,
  isSkillName,
  renderSkillContent,
  type SkillCandidate,
  type SkillDefinition,
  type SkillLookupOptions,
  type SkillProvider,
  type SkillSummary,
  type SkillViewOptions,
} from '@deepseek-ai/dsh-skill'
import {
  PobuddyError,
  isPobuddyError,
  type ExecHost,
  type ExecHostKind,
  type ExecInvokeRequest,
  type ExecInvokeResult,
  type JsonObject,
  type SessionId,
} from '@pobuddy/protocol'

/**
 * 技能运行时（S2/S3）。
 *
 * 分工：
 * - 治理域决定「哪些技能对哪个会话可见」（挂载 + 授权 + 版本锁定）；
 * - `@deepseek-ai/dsh-skill` 负责合并/校验/按名加载与 `<skill_content>` 渲染；
 * - 本模块把两者粘起来：每个活跃会话注册一个作用域内 provider，只暴露本会话技能。
 *
 * 不使用 `dsh-tool-skill` 的全局注册：它会把 `skill` 工具挂到所有会话，
 * 绕过治理域的挂载与 PEP 受理；这里改为「按会话声明 `skill` 工具 + 同一执行链」，
 * 模型体验一致（清单在工具描述里，加载结果是 `<skill_content>`）。
 */

/** 组织技能优先级：低于内置但高于用户目录（数值越小越优先）。 */
export const ORG_SKILL_RANK = 100

export interface KernelSkillSummary {
  readonly resourceId: string
  readonly name: string
  readonly description: string
  readonly whenToUse: string | null
  readonly version: string
  readonly checksum: string
}

export interface KernelSkillDocument extends KernelSkillSummary {
  readonly body: string
  readonly files: readonly { readonly path: string; readonly size: number }[]
}

/** 控制面注入：只暴露「本会话当前可见」的技能。 */
export interface KernelSkillPort {
  catalog(input: { readonly sessionId: SessionId }): Promise<readonly KernelSkillSummary[]>
  load(input: { readonly sessionId: SessionId; readonly name: string }): Promise<KernelSkillDocument>
}

export interface KernelSkillRuntime {
  /** 经 `dsh-skill` 注册表读取（会应用其校验与合并规则）。 */
  list(options?: SkillViewOptions): Promise<readonly SkillSummary[]>
  get(name: string, options?: SkillViewOptions): Promise<SkillDefinition | undefined>
  dispose(): void
}

const PROVIDER_NAME = 'pobuddy-governance'

export interface CreateSkillRuntimeOptions {
  /** agent 作用域上下文：provider 注册在该作用域的 layer，不污染其他会话。 */
  readonly ctx: Context
  readonly port: KernelSkillPort
  readonly sessionId: SessionId
  readonly logger?: (line: string) => void
}

export function createSkillRuntime(options: CreateSkillRuntimeOptions): KernelSkillRuntime {
  const log = options.logger ?? (() => undefined)
  const skills = (options.ctx as unknown as { skills?: { registerProvider(create: (control: unknown) => SkillProvider): () => void } })
    .skills
  if (skills === undefined) throw new Error('skills service is not available in the agent scope')

  let closed = false
  const provider: SkillProvider = {
    name: PROVIDER_NAME,
    async list(): Promise<readonly SkillCandidate[]> {
      const catalog = await options.port.catalog({ sessionId: options.sessionId })
      return catalog.map((entry) => ({
        name: entry.name,
        description: entry.description,
        ...(entry.whenToUse === null ? {} : { whenToUse: entry.whenToUse }),
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'custom',
        provider: PROVIDER_NAME,
        rank: ORG_SKILL_RANK,
        locator: { resourceId: entry.resourceId, name: entry.name, version: entry.version },
        metadata: { version: entry.version, checksum: entry.checksum, resourceId: entry.resourceId },
      }))
    },
    async get(candidate: SkillCandidate): Promise<SkillDefinition | undefined> {
      const locator = candidate.locator as { name?: unknown } | undefined
      const name = typeof locator?.name === 'string' ? locator.name : candidate.name
      const doc = await options.port.load({ sessionId: options.sessionId, name })
      return {
        name: doc.name,
        description: doc.description,
        ...(doc.whenToUse === null ? {} : { whenToUse: doc.whenToUse }),
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'custom',
        provider: PROVIDER_NAME,
        resourceBase: { kind: 'opaque', description: 'Pobuddy 组织技能包（正文已脱敏，不含本地路径）' },
        content: doc.body,
        metadata: {
          version: doc.version,
          checksum: doc.checksum,
          resourceId: doc.resourceId,
          files: doc.files,
        },
      }
    },
  }

  const dispose = skills.registerProvider(() => provider)
  const scope = scopeOf(options.ctx as never)
  log(`skill.runtime_ready session=${options.sessionId} rank=${ORG_SKILL_RANK}/${BUNDLED_SKILL_RANK}`)

  return {
    async list(lookup) {
      const registry = (options.ctx as unknown as { skills: { list(options?: SkillViewOptions): Promise<SkillSummary[]> } }).skills
      return registry.list(withScope(lookup, scope))
    },
    async get(name, lookup) {
      const registry = (options.ctx as unknown as {
        skills: { get(name: string, options?: SkillViewOptions): Promise<SkillDefinition | undefined> }
      }).skills
      return registry.get(name, withScope(lookup, scope))
    },
    dispose() {
      if (closed) return
      closed = true
      try {
        dispose()
      } catch (error) {
        log(`skill.runtime_dispose_failed ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}

/**
 * `skill` 工具执行端（S2/S7）。
 *
 * 只做「按名加载正文」：不执行技能包内任何文件，脚本类技能在发布阶段就被拒绝。
 * 错误保留结构化码（`SKILL_NOT_MOUNTED` / `SKILL_INTEGRITY_FAILED`），
 * 由内核写进 `tool.result.errorCode`，端侧不显示内部细节。
 */
export class SkillToolExecHost implements ExecHost {
  readonly kind: ExecHostKind = 'in-process'
  private readonly port: KernelSkillPort
  private readonly logger: (line: string) => void

  constructor(options: { readonly port: KernelSkillPort; readonly logger?: (line: string) => void }) {
    this.port = options.port
    this.logger = options.logger ?? (() => undefined)
  }

  async invoke(request: ExecInvokeRequest, signal: AbortSignal): Promise<ExecInvokeResult> {
    if (request.tool !== 'skill') {
      return fail(request.callId, 'EXEC_UNAVAILABLE', `tool ${request.tool} is not handled by the skill host`)
    }
    const name = typeof request.args['name'] === 'string' ? request.args['name'].trim() : ''
    if (!isSkillName(name)) {
      return fail(request.callId, 'SKILL_NOT_FOUND', `invalid skill name "${name}"`)
    }
    if (signal.aborted) return fail(request.callId, 'EXEC_CANCELLED', 'skill load cancelled')
    try {
      const doc = await this.port.load({ sessionId: request.sessionId, name })
      const content = renderSkillContent({
        name: doc.name,
        provider: PROVIDER_NAME,
        resourceBase: { kind: 'opaque', description: 'Pobuddy 组织技能包' },
        content: doc.body,
      })
      this.logger(`skill.loaded session=${request.sessionId} name=${doc.name} version=${doc.version}`)
      return {
        callId: request.callId,
        ok: true,
        output: {
          name: doc.name,
          version: doc.version,
          checksum: doc.checksum,
          content,
        } as JsonObject,
      }
    } catch (error) {
      if (isPobuddyError(error)) return fail(request.callId, error.code, error.message)
      return fail(request.callId, 'SKILL_NOT_FOUND', error instanceof Error ? error.message : String(error))
    }
  }

  async cancel(): Promise<void> {
    // 加载是短只读操作：取消由调用方 signal 传播，无需进程内中断表。
  }
}

function withScope(options: SkillViewOptions | undefined, scope: ScopeKey | undefined): SkillViewOptions {
  const base = options ?? {}
  return scope === undefined ? base : { ...base, scope }
}

function fail(callId: ExecInvokeRequest['callId'], code: string, message: string): ExecInvokeResult {
  return { callId, ok: false, error: { code: code as never, message } }
}

/** 供控制面构建工具描述时复用（与治理域返回的目录形状解耦）。 */
export function skillDescriptorFrom(
  catalog: readonly KernelSkillSummary[],
): { description: string; enum: readonly string[] } {
  const lines = catalog.map((entry) => `- ${entry.name}（v${entry.version}）：${entry.description}`)
  return {
    description: ['加载本会话已挂载的技能说明。', '可用技能：', ...lines, '调用前先加载，不要凭摘要臆测正文。'].join('\n'),
    enum: catalog.map((entry) => entry.name),
  }
}

export { PobuddyError as SkillError }
