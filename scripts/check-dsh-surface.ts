/**
 * DSH 依赖面校验（设计 §6 风险表的强制闸门）。
 *
 * 为什么需要它：底座 npm 版本（0.3.0-rc.4）与本地源码（0.1.6-alpha.2）API 有差异，
 * rc 期间同一版本号也可能重新发布。本脚本断言"本仓依赖的每个符号确实存在"，
 * 任一项缺失即以非零码退出，避免升级后凭记忆调用。
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface Expectation {
  readonly pkg: string
  readonly named?: readonly string[]
  readonly hasDefault?: boolean
  readonly why: string
}

const EXPECTATIONS: readonly Expectation[] = [
  { pkg: '@deepseek-ai/cordis', named: ['Context'], why: '内核组合根' },
  { pkg: '@deepseek-ai/cordis-plugin-timer', hasDefault: true, why: '内核定时器服务' },
  { pkg: '@deepseek-ai/dsh-llm', named: ['LlmAdapter', 'LlmRuntime', 'createUserMessage', 'attributionHeaders'], hasDefault: true, why: '模型服务与适配器抽象' },
  { pkg: '@deepseek-ai/dsh-session', named: ['SessionId'], why: '会话标识' },
  // SessionHandle 是纯类型（无运行期导出），因此只断言运行期存在的 SessionPersistence。
  { pkg: '@deepseek-ai/dsh-session-persistence', named: ['SessionPersistence'], why: '持久化 seam（阶段 2 的接入点）' },
  { pkg: '@deepseek-ai/dsh-session-persistence-jsonl', named: ['JsonlSessionPersistence'], why: 'M1 内核会话日志后端' },
  { pkg: '@deepseek-ai/dsh-session-data-persisted', hasDefault: true, why: '会话数据持久化实现' },
  { pkg: '@deepseek-ai/dsh-session-store', hasDefault: true, why: '提供 ctx.sessions' },
  { pkg: '@deepseek-ai/dsh-session-projection', hasDefault: true, why: '会话投影（system-prompt/agent 依赖）' },
  { pkg: '@deepseek-ai/dsh-system-prompt', hasDefault: true, why: 'system prompt 组装' },
  // 技能包：只用注册表与渲染，不挂 dsh-tool-skill，避免工具绕过治理域挂载。
  { pkg: '@deepseek-ai/dsh-skill', named: ['SkillRegistry', 'SkillError', 'isSkillName', 'renderSkillContent'], why: '技能注册表与正文渲染' },
  { pkg: '@deepseek-ai/dsh-tools', named: ['ToolsService'], hasDefault: true, why: '工具注册表' },
  { pkg: '@deepseek-ai/dsh-user-approval', named: ['ApprovalService'], hasDefault: true, why: '审批接缝（G3a 挂起/恢复）' },
  { pkg: '@deepseek-ai/dsh-tool-registry-native', named: ['apply'], why: 'native 工具根注册表' },
  { pkg: '@deepseek-ai/dsh-agent', named: ['AgentRegistry'], hasDefault: true, why: 'agent 注册与作用域' },
  { pkg: '@deepseek-ai/dsh-agent-loop', hasDefault: true, why: 'agent loop' },
  // M1：MCP 连接器只借用 McpClientHost 做配置校验与命名契约；
  // 传输与连接池由 packages/dsh-kernel/src/mcp.ts 直连 @modelcontextprotocol/client 管理，
  // 避免 dsh-mcp-client 的注册逻辑绕过治理域的工具登记。
  { pkg: '@deepseek-ai/dsh-mcp-client', named: ['McpClientHost'], hasDefault: false, why: 'MCP 连接器配置校验' },
]

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
// DSH 依赖只声明在 packages/dsh-kernel，因此从该包的解析上下文加载。
const kernelRequire = createRequire(join(repoRoot, 'packages/dsh-kernel/package.json'))

async function main(): Promise<void> {
  let failures = 0
  for (const expectation of EXPECTATIONS) {
    const version = await readVersion(expectation.pkg)
    let module: Record<string, unknown>
    try {
      const resolved = kernelRequire.resolve(expectation.pkg)
      module = (await import(pathToFileURL(resolved).href)) as Record<string, unknown>
    } catch (error) {
      console.error(`FAIL ${expectation.pkg}: import failed — ${describe(error)}`)
      failures += 1
      continue
    }
    const missingNamed = (expectation.named ?? []).filter((name) => module[name] === undefined)
    const missingDefault = expectation.hasDefault === true && module['default'] === undefined
    const ok = missingNamed.length === 0 && !missingDefault
    const status = ok ? 'PASS' : 'FAIL'
    const detail = ok
      ? expectation.why
      : `${expectation.why}; missing named=[${missingNamed.join(',')}] default=${String(missingDefault)}`
    console.log(`${status} ${expectation.pkg}@${version} — ${detail}`)
    if (!ok) failures += 1
  }

  if (failures > 0) {
    console.error(`\n${failures} 项依赖面校验失败：请锁定版本或按实际导出调整 packages/dsh-kernel。`)
    process.exit(1)
  }
  console.log('\n所有 DSH 依赖面校验通过。')
}

async function readVersion(pkg: string): Promise<string> {
  try {
    const manifestPath = kernelRequire.resolve(`${pkg}/package.json`)
    const manifest = JSON.parse(await readFile(join(manifestPath), 'utf8')) as { version?: string }
    return manifest.version ?? 'unknown'
  } catch {
    return 'unresolved'
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

await main()
