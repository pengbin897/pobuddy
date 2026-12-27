import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'

/** Spec 旁路存储（契约 §9.1）：只存规范化 JSON 字节，内容寻址。 */
export interface SpecRef {
  readonly digest: string
  readonly bytes: number
}

export interface SpecStore {
  readonly kind: 'memory' | 'file'
  put(bytes: Uint8Array): Promise<SpecRef>
  get(digest: string): Promise<Uint8Array | undefined>
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export class MemorySpecStore implements SpecStore {
  readonly kind = 'memory' as const
  private readonly specs = new Map<string, Uint8Array>()

  async put(bytes: Uint8Array): Promise<SpecRef> {
    const digest = sha256Hex(bytes)
    if (!this.specs.has(digest)) this.specs.set(digest, new Uint8Array(bytes))
    return { digest, bytes: bytes.byteLength }
  }

  async get(digest: string): Promise<Uint8Array | undefined> {
    const value = this.specs.get(digest)
    return value === undefined ? undefined : new Uint8Array(value)
  }
}

export interface FileSpecStoreOptions {
  /** 存储根目录；内部创建 `specs/`。 */
  readonly dir: string
  readonly logger?: (line: string) => void
}

/**
 * 文件后端：`specs/<sha256>.json` + 临时文件 rename。
 * 同 digest 已存在时直接返回；写入失败不留下半文件。
 */
export class FileSpecStore implements SpecStore {
  readonly kind = 'file' as const
  private readonly dir: string
  private readonly log: (line: string) => void

  private constructor(dir: string, options: FileSpecStoreOptions) {
    this.dir = resolve(dir)
    this.log = options.logger ?? (() => undefined)
  }

  static async open(options: FileSpecStoreOptions): Promise<FileSpecStore> {
    const store = new FileSpecStore(join(options.dir, 'specs'), options)
    await mkdir(store.dir, { recursive: true })
    return store
  }

  async put(bytes: Uint8Array): Promise<SpecRef> {
    const digest = sha256Hex(bytes)
    const target = join(this.dir, `${digest}.json`)
    try {
      await readFile(target)
      return { digest, bytes: bytes.byteLength }
    } catch {
      // 不存在：继续写入。
    }
    const tmp = join(this.dir, `.${digest}.${randomUUID()}.tmp`)
    await writeFile(tmp, bytes)
    try {
      await rename(tmp, target)
    } catch (error) {
      this.log(`office.spec.write_failed digest=${digest} ${String(error)}`)
      throw error
    }
    return { digest, bytes: bytes.byteLength }
  }

  async get(digest: string): Promise<Uint8Array | undefined> {
    if (!/^[0-9a-f]{64}$/.test(digest)) return undefined
    try {
      return new Uint8Array(await readFile(join(this.dir, `${digest}.json`)))
    } catch {
      return undefined
    }
  }
}
