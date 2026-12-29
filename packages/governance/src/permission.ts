import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { JsonObject, PermissionMode } from '@pobuddy/protocol'

/**
 * 工具边界的权限围栏（设计 §5.3 PEP 规则表）。
 *
 * 写围栏最终仍由执行面/沙箱兜底；这里在 `tools/pre-execute` 之前按模式做可解释的
 * 路径判定，保证默认模式下读也只能落在会话工作区内：
 * - `default`：所有路径参数必须 canonical 后位于 `cwd` 内；shell 类工具无法静态判定，直接拒绝；
 *   任何"临时放宽"参数一律拒绝（没有审批通道时不存在合法放宽路径）。
 * - `full-access`：路径放开，但放宽参数仍然拒绝。
 *
 * 规则按工具名归类，未知工具也按"参数里出现路径键"做兜底检查，避免新工具漏配。
 */

const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'shell',
  'exec',
  'command',
  'process',
  'process.exec',
  'shell.exec',
  'terminal',
])

const READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'read_text',
  'read_image',
  'readimage',
  'list',
  'ls',
  'list_dir',
  'listdir',
  'glob',
  'grep',
  'search',
  'search_files',
  'fs.read',
  'fs.read_file',
  'fs.read_text',
  'fs.read_image',
  'fs.list',
  'fs.ls',
  'fs.glob',
  'fs.grep',
])

const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'write_file',
  'write_text',
  'edit',
  'edit_file',
  'apply_patch',
  'patch',
  'create_file',
  'append_file',
  'fs.write',
  'fs.write_file',
  'fs.write_text',
  'fs.edit',
  'fs.edit_file',
  'fs.patch',
])

/** 参数里可能承载文件系统路径的键（按优先级）。 */
const PATH_KEYS: readonly string[] = [
  'file_path',
  'filePath',
  'path',
  'target_path',
  'targetPath',
  'output_path',
  'outputPath',
  'source_path',
  'sourcePath',
  'cwd',
  'dir',
  'directory',
]

/** 请求放宽沙箱/审批语义的参数：默认模式下没有任何合法取值。 */
const ESCALATION_KEYS: readonly string[] = [
  'sandbox_permissions',
  'sandboxPermissions',
  'sandbox_mode',
  'sandboxMode',
  'danger_full_access',
  'dangerFullAccess',
  'full_access',
  'fullAccess',
  'approval_mode',
  'approvalMode',
]

export interface PermissionFenceInput {
  readonly mode: PermissionMode
  readonly tool: string
  readonly args: JsonObject
  readonly cwd: string
}

export type PermissionFenceResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      /** 稳定原因码，写入工具结果的 `error.info.code` 与审计。 */
      readonly code: 'PERMISSION_MODE_DENIED'
      readonly reason: string
      /** 越界路径（已 canonical），仅用于审计摘要。 */
      readonly path: string | null
    }

const ALLOW: PermissionFenceResult = { allowed: true }

/**
 * 按模式判定一次工具调用是否越过文件边界。
 *
 * 只做静态判定：执行端的实际行为仍由能力路由/沙箱负责，这里拒绝的是
 * "模型明确要求读/写工作区外，或用 shell 绕过边界"的情况。
 */
export function checkPermissionFence(input: PermissionFenceInput): PermissionFenceResult {
  const tool = input.tool.trim().toLowerCase()
  const escalation = findEscalationKey(input.args)
  if (escalation !== null && input.mode !== 'full-access') {
    return deny(`工具 ${input.tool} 请求放宽沙箱权限（${escalation}）；默认模式不允许临时放宽`)
  }
  if (input.mode === 'full-access') return ALLOW

  if (isShellTool(tool)) {
    return deny(`工具 ${input.tool} 可执行任意命令，默认模式下无法静态判定读写范围，已拒绝`)
  }

  const paths = collectPaths(input.args)
  if (paths.length === 0) return ALLOW
  for (const candidate of paths) {
    const canonical = canonicalPath(candidate.value, input.cwd)
    if (!isInside(canonical, input.cwd)) {
      return {
        allowed: false,
        code: 'PERMISSION_MODE_DENIED',
        reason: `路径 ${candidate.value} 超出会话工作区；默认权限只允许工作区内读写，不能申请临时放宽`,
        path: canonical,
      }
    }
  }
  return ALLOW
}

/** 端侧/审计展示用的相对路径摘要：不泄露绝对路径。 */
export function summarizeFencePath(path: string | null, cwd: string): string | null {
  if (path === null) return null
  const rel = relative(cwd, path)
  if (rel.length === 0) return '.'
  if (rel.startsWith('..') || isAbsolute(rel)) return basename(path)
  return rel.split(sep).join('/')
}

function isShellTool(tool: string): boolean {
  if (SHELL_TOOLS.has(tool)) return true
  return tool.startsWith('shell.') || tool.startsWith('process.')
}

/** 首次出现的路径参数按优先级取值；同名参数只看第一个。 */
function collectPaths(args: JsonObject): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = []
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value !== 'string' || value.trim().length === 0) continue
    out.push({ key, value: value.trim() })
  }
  // 数组型路径参数（如批量读写）同样纳入围栏。
  for (const [key, value] of Object.entries(args)) {
    if (!Array.isArray(value)) continue
    if (!/(path|file|target|dir)/i.test(key)) continue
    for (const item of value) {
      if (typeof item === 'string' && item.trim().length > 0) out.push({ key, value: item.trim() })
    }
  }
  return out
}

function findEscalationKey(args: JsonObject): string | null {
  for (const key of ESCALATION_KEYS) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== false) return key
  }
  return null
}

/**
 * canonical 解析：优先 `realpath`（解析符号链接），目标不存在时解析父目录再拼回末段，
 * 防止 `..` 与符号链接把路径指到工作区外。
 */
export function canonicalPath(target: string, cwd: string): string {
  const absolute = isAbsolute(target) ? target : resolve(cwd, target)
  const normalized = resolve(absolute)
  try {
    return realpathSync(normalized)
  } catch {
    const parent = dirname(normalized)
    const base = basename(normalized)
    try {
      return join(realpathSync(parent), base)
    } catch {
      return normalized
    }
  }
}

/** 前缀判定：比较 canonical 后的工作区，避免 `/work` 命中 `/workspace`。 */
export function isInside(target: string, root: string): boolean {
  if (root.trim().length === 0) return false
  const canonicalRoot = canonicalDirectory(root)
  const canonicalTarget = canonicalPath(target, canonicalRoot)
  if (canonicalTarget === canonicalRoot) return true
  return canonicalTarget.startsWith(canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`)
}

function canonicalDirectory(root: string): string {
  const normalized = resolve(root)
  try {
    return realpathSync(normalized)
  } catch {
    return normalized
  }
}

function deny(reason: string): PermissionFenceResult {
  return { allowed: false, code: 'PERMISSION_MODE_DENIED', reason, path: null }
}
