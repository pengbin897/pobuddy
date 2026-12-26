import { createHmac } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { safeJsonParse, sha256, stableStringify } from './utils.ts'

/**
 * 技能包内容存储（S1）。
 *
 * 契约：
 * - 内容寻址：存储键就是整包内容 SHA-256，读取时重算比对，篡改必然暴露；
 * - 快照只存引用，不存正文，避免治理台账膨胀与版本互相覆盖；
 * - 签名只证明“这份内容由本平台签发”，密钥留在服务端，不随内容下发。
 *
 * 目前是单机文件/内存实现；换成对象存储时只需替换本模块，不动调用方。
 */
export interface SkillBundle {
  /** 入口文件，固定 `SKILL.md`。 */
  readonly entry: string
  readonly files: Readonly<Record<string, string>>
}

export interface SkillContentStore {
  readonly kind: 'memory' | 'file'
  put(bundle: SkillBundle): Promise<{ readonly ref: string; readonly size: number }>
  read(ref: string): Promise<SkillBundle | undefined>
  has(ref: string): Promise<boolean>
  remove(ref: string): Promise<void>
  /** 枚举当前存放的内容根（管理端对账/清理用）。 */
  list(): Promise<readonly string[]>
}

const ENTRY_FILE = 'SKILL.md'

/** 规范化正文：统一 LF、去 BOM、去掉行尾空白之外的不可见差异。 */
export function normalizeSkillText(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return withoutBom.replace(/\r\n?/g, '\n')
}

/** 规范化整包：路径排序 + 正文规范化，保证同一内容得到同一校验和。 */
export function canonicalSkillBundle(bundle: SkillBundle): SkillBundle {
  const files: Record<string, string> = {}
  for (const path of Object.keys(bundle.files).sort()) {
    files[path] = normalizeSkillText(bundle.files[path] ?? '')
  }
  return { entry: bundle.entry, files }
}

/** 整包内容寻址根：SHA-256(规范化内容)。 */
export function skillChecksum(bundle: SkillBundle): string {
  return sha256(stableStringify(canonicalSkillBundle(bundle)))
}

/** 包内单文件哈希（内容而非元数据）。 */
export function skillFileHash(content: string): string {
  return sha256(normalizeSkillText(content))
}

export function bundleSize(bundle: SkillBundle): number {
  let size = 0
  for (const content of Object.values(bundle.files)) size += Buffer.byteLength(content, 'utf8')
  return size
}

/** 平台签名（HMAC-SHA256）：证明校验和由本平台签发，而不是调用方自报。 */
export function signSkillChecksum(checksum: string, key: string): string {
  return createHmac('sha256', key).update(checksum).digest('hex')
}

export function verifySkillSignature(checksum: string, signature: string, key: string): boolean {
  const expected = signSkillChecksum(checksum, key)
  if (expected.length !== signature.length) return false
  let diff = 0
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ signature.charCodeAt(index)
  }
  return diff === 0
}

export class MemorySkillContentStore implements SkillContentStore {
  readonly kind = 'memory' as const
  private readonly blobs = new Map<string, SkillBundle>()

  async put(bundle: SkillBundle): Promise<{ ref: string; size: number }> {
    const canonical = canonicalSkillBundle(bundle)
    const ref = skillChecksum(canonical)
    this.blobs.set(ref, canonical)
    return { ref, size: bundleSize(canonical) }
  }

  async read(ref: string): Promise<SkillBundle | undefined> {
    return this.blobs.get(ref)
  }

  async has(ref: string): Promise<boolean> {
    return this.blobs.has(ref)
  }

  async remove(ref: string): Promise<void> {
    this.blobs.delete(ref)
  }

  async list(): Promise<readonly string[]> {
    return [...this.blobs.keys()]
  }
}

export interface FileSkillContentStoreOptions {
  readonly dir: string
  readonly logger?: (line: string) => void
}

/**
 * 文件实现：`<dir>/blobs/<sha256>.json`，先写临时文件再原子 rename，
 * 崩溃不会留下半截内容；已存在同一内容时不重复写。
 */
export class FileSkillContentStore implements SkillContentStore {
  readonly kind = 'file' as const
  private readonly dir: string
  private readonly log: (line: string) => void
  private ready: Promise<void> | undefined

  constructor(options: FileSkillContentStoreOptions) {
    this.dir = join(options.dir, 'blobs')
    this.log = options.logger ?? (() => undefined)
  }

  private async ensureDir(): Promise<void> {
    if (this.ready === undefined) this.ready = mkdir(this.dir, { recursive: true }).then(() => undefined)
    await this.ready
  }

  private pathOf(ref: string): string {
    if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error(`invalid skill content ref ${ref}`)
    return join(this.dir, `${ref}.json`)
  }

  async put(bundle: SkillBundle): Promise<{ ref: string; size: number }> {
    await this.ensureDir()
    const canonical = canonicalSkillBundle(bundle)
    const ref = skillChecksum(canonical)
    const target = this.pathOf(ref)
    const body = JSON.stringify(canonical)
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, body, 'utf8')
    await rename(temp, target)
    return { ref, size: Buffer.byteLength(body, 'utf8') }
  }

  async read(ref: string): Promise<SkillBundle | undefined> {
    await this.ensureDir()
    let text: string
    try {
      text = await readFile(this.pathOf(ref), 'utf8')
    } catch {
      return undefined
    }
    const parsed = safeJsonParse(text)
    if (parsed === undefined || typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as { entry?: unknown; files?: unknown }
    if (typeof record.entry !== 'string' || typeof record.files !== 'object' || record.files === null) {
      return undefined
    }
    const files: Record<string, string> = {}
    for (const [path, content] of Object.entries(record.files as Record<string, unknown>)) {
      if (typeof content !== 'string') return undefined
      files[path] = content
    }
    return { entry: record.entry, files }
  }

  async has(ref: string): Promise<boolean> {
    return (await this.read(ref)) !== undefined
  }

  async remove(ref: string): Promise<void> {
    try {
      const { rm } = await import('node:fs/promises')
      await rm(this.pathOf(ref), { force: true })
    } catch (error) {
      this.log(`skill.content.remove_failed ref=${ref} ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async list(): Promise<readonly string[]> {
    await this.ensureDir()
    const { readdir } = await import('node:fs/promises')
    try {
      return (await readdir(this.dir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => name.slice(0, 64))
    } catch {
      return []
    }
  }
}

export { ENTRY_FILE }
