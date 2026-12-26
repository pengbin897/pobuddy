import { normalizeSkillText, skillFileHash, type SkillBundle } from './skill-content.ts'
import type { SkillFileEntry } from './types.ts'

/**
 * 技能包格式与解析（S2）。
 *
 * 目录式技能包：入口固定 `SKILL.md`，头部用最小 YAML frontmatter 声明
 * `name` / `description` / `whenToUse` / `category` / `tags`，其余文件作为
 * 参考材料随包存储（模型只能加载正文，不能执行包内脚本）。
 *
 * 校验在本模块完成，失败一律抛 `SkillPackageError`，由治理域映射成 4xx；
 * 解析成功的内容再交给 `SkillContentStore` 做内容寻址与签名。
 */
export class SkillPackageError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SkillPackageError'
    this.code = code
  }
}

export const SKILL_ENTRY_FILE = 'SKILL.md'
export const MAX_SKILL_FILES = 64
export const MAX_SKILL_BYTES = 256 * 1024
export const MAX_SKILL_NAME = 64
export const MAX_SKILL_DESCRIPTION = 500
export const MAX_SKILL_TAGS = 8
export const MAX_SKILL_TAG_LENGTH = 24

/** 模型/人都只加载说明文本；这些扩展名视为“可执行脚本”，默认拒绝发布。 */
const EXECUTABLE_EXTENSIONS = [
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.bat',
  '.cmd',
  '.exe',
  '.bin',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.rb',
  '.go',
  '.jar',
  '.wasm',
]

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9][A-Za-z0-9._/-]*$/

export interface ParsedSkillPackage {
  readonly bundle: SkillBundle
  readonly name: string
  readonly displayName: string
  readonly description: string
  readonly whenToUse: string | null
  readonly category: string | null
  readonly tags: readonly string[]
  readonly scripts: boolean
  readonly files: readonly SkillFileEntry[]
  readonly size: number
}

export interface ParseSkillOptions {
  /** 允许包含可执行脚本（默认 false：S7 明确的 fail-closed 边界）。 */
  readonly allowScripts?: boolean
  /** 目录名/标题覆盖 frontmatter 里的展示名。 */
  readonly displayName?: string
  readonly category?: string
  readonly tags?: readonly string[]
}

export function isSkillName(value: string): boolean {
  return SKILL_NAME.test(value) && value.length <= MAX_SKILL_NAME
}

/** 只由 markdown 组成的技能包（单文件）。 */
export function singleFileBundle(markdown: string): SkillBundle {
  return { entry: SKILL_ENTRY_FILE, files: { [SKILL_ENTRY_FILE]: normalizeSkillText(markdown) } }
}

interface Frontmatter {
  readonly attributes: Readonly<Record<string, string>>
  readonly body: string
}

/** 解析 `---` 包裹的 frontmatter；没有 frontmatter 时 attributes 为空。 */
export function parseFrontmatter(markdown: string): Frontmatter {
  const text = normalizeSkillText(markdown)
  if (!text.startsWith('---')) return { attributes: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { attributes: {}, body: text }
  const block = text.slice(4, end)
  const body = text.slice(end + 4).replace(/^\n/, '')
  const attributes: Record<string, string> = {}
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    const value = unquote(line.slice(separator + 1).trim())
    if (key.length > 0) attributes[key] = value
  }
  return { attributes, body }
}

function unquote(value: string): string {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1)
  }
  return value
}

function parseList(value: string | undefined): string[] {
  if (value === undefined) return []
  const trimmed = value.trim()
  if (trimmed.length === 0) return []
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  return inner
    .split(',')
    .map((item) => unquote(item.trim()))
    .filter((item) => item.length > 0)
}

function hasExecutableFile(files: Readonly<Record<string, string>>): boolean {
  return Object.keys(files).some((path) => {
    const lower = path.toLowerCase()
    return EXECUTABLE_EXTENSIONS.some((extension) => lower.endsWith(extension))
  })
}

/**
 * 解析并校验技能包。
 *
 * `files` 必须是相对路径的纯文本；入口 `SKILL.md` 必须存在且带合法 `name` 与 `description`。
 */
export function parseSkillPackage(
  input: { files: Readonly<Record<string, string>> } | { markdown: string },
  options: ParseSkillOptions = {},
): ParsedSkillPackage {
  const files = 'markdown' in input ? singleFileBundle(input.markdown).files : input.files
  const paths = Object.keys(files)
  if (paths.length === 0) throw new SkillPackageError('SKILL_EMPTY', '技能包至少需要 SKILL.md')
  if (paths.length > MAX_SKILL_FILES) {
    throw new SkillPackageError('SKILL_TOO_LARGE', `技能包文件数超过上限 ${MAX_SKILL_FILES}`)
  }

  let total = 0
  const normalized: Record<string, string> = {}
  for (const path of paths) {
    if (!SAFE_PATH.test(path)) {
      throw new SkillPackageError('SKILL_BAD_PATH', `技能包路径不合法：${path}`)
    }
    const content = files[path] ?? ''
    if (content.includes('\u0000')) {
      throw new SkillPackageError('SKILL_BINARY', `技能包只接受纯文本：${path}`)
    }
    normalized[path] = normalizeSkillText(content)
    total += Buffer.byteLength(normalized[path] ?? '', 'utf8')
  }
  if (total > MAX_SKILL_BYTES) {
    throw new SkillPackageError('SKILL_TOO_LARGE', `技能包总大小超过上限 ${MAX_SKILL_BYTES} 字节`)
  }

  const entryText = normalized[SKILL_ENTRY_FILE]
  if (entryText === undefined) throw new SkillPackageError('SKILL_ENTRY_MISSING', `技能包缺少入口 ${SKILL_ENTRY_FILE}`)

  const scripts = hasExecutableFile(normalized)
  if (scripts && options.allowScripts !== true) {
    throw new SkillPackageError(
      'SKILL_SCRIPTS_DISABLED',
      '技能包包含可执行脚本；当前版本不提供容器沙箱，脚本类技能默认拒绝发布',
    )
  }

  const front = parseFrontmatter(entryText)
  const name = (front.attributes['name'] ?? '').trim()
  if (!isSkillName(name)) {
    throw new SkillPackageError('SKILL_BAD_NAME', '技能名必须是 kebab-case（小写字母、数字与连字符）')
  }
  const description = (front.attributes['description'] ?? '').trim()
  if (description.length === 0) throw new SkillPackageError('SKILL_BAD_DESCRIPTION', '技能描述（description）不能为空')
  if (description.length > MAX_SKILL_DESCRIPTION) {
    throw new SkillPackageError('SKILL_BAD_DESCRIPTION', `技能描述不能超过 ${MAX_SKILL_DESCRIPTION} 字符`)
  }
  const whenToUseRaw = (front.attributes['whenToUse'] ?? front.attributes['when-to-use'] ?? '').trim()
  const whenToUse = whenToUseRaw.length === 0 ? null : whenToUseRaw.slice(0, MAX_SKILL_DESCRIPTION)
  const tags = [...new Set([...parseList(front.attributes['tags']), ...(options.tags ?? [])])]
  if (tags.length > MAX_SKILL_TAGS) throw new SkillPackageError('SKILL_BAD_TAGS', `标签最多 ${MAX_SKILL_TAGS} 个`)
  for (const tag of tags) {
    if (tag.length > MAX_SKILL_TAG_LENGTH) {
      throw new SkillPackageError('SKILL_BAD_TAGS', `单个标签不能超过 ${MAX_SKILL_TAG_LENGTH} 字符`)
    }
  }
  const category = (options.category ?? front.attributes['category'] ?? '').trim() || null
  const displayName = (options.displayName ?? front.attributes['displayName'] ?? front.attributes['title'] ?? name).trim()
  if (displayName.length === 0 || displayName.length > 80) {
    throw new SkillPackageError('SKILL_BAD_NAME', '展示名不能为空且不超过 80 字符')
  }

  const fileEntries: SkillFileEntry[] = Object.keys(normalized)
    .sort()
    .map((path) => ({
      path,
      size: Buffer.byteLength(normalized[path] ?? '', 'utf8'),
      hash: skillFileHash(normalized[path] ?? ''),
    }))

  return {
    bundle: { entry: SKILL_ENTRY_FILE, files: normalized },
    name,
    displayName,
    description,
    whenToUse,
    category,
    tags,
    scripts,
    files: fileEntries,
    size: total,
  }
}

/** 从包内入口提取正文（不含 frontmatter），用于模型加载。 */
export function extractSkillBody(bundle: SkillBundle): string {
  const entry = bundle.files[bundle.entry] ?? ''
  return parseFrontmatter(entry).body.trim()
}
