import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { PobuddyError } from '@pobuddy/protocol'
import { safeJsonParse } from './utils.ts'

/**
 * 密钥存储（管理端 §6.4.3）。
 *
 * 契约：
 * - 只写不读：任何读接口都不返回明文，管理端只展示末 4 位提示；
 * - 密文落盘用 AES-256-GCM，密钥来自 `POBUDDY_SECRET_KEY`（scrypt 派生）；
 * - 存储不可用必须显式失败（`SECRET_STORE_UNAVAILABLE`），绝不静默降级成明文。
 */
export interface SecretStore {
  readonly kind: 'encrypted-file' | 'memory'
  put(ref: string, value: string): Promise<void>
  get(ref: string): Promise<string | undefined>
  has(ref: string): Promise<boolean>
  delete(ref: string): Promise<void>
}

interface SealedSecret {
  readonly iv: string
  readonly tag: string
  readonly data: string
}

const KEY_SALT = 'pobuddy-secrets-v1'

export class MemorySecretStore implements SecretStore {
  readonly kind = 'memory' as const
  private readonly values = new Map<string, string>()

  async put(ref: string, value: string): Promise<void> {
    this.values.set(ref, value)
  }

  async get(ref: string): Promise<string | undefined> {
    return this.values.get(ref)
  }

  async has(ref: string): Promise<boolean> {
    return this.values.has(ref)
  }

  async delete(ref: string): Promise<void> {
    this.values.delete(ref)
  }
}

export interface EncryptedFileSecretStoreOptions {
  readonly file: string
  readonly secretKey: string
  readonly logger?: (line: string) => void
}

/** 加密文件密钥库：单机部署的 v1 实现，后续可替换为 Vault/KMS 而不改调用方。 */
export class EncryptedFileSecretStore implements SecretStore {
  readonly kind = 'encrypted-file' as const
  private readonly file: string
  private readonly key: Buffer
  private readonly log: (line: string) => void
  private readonly values = new Map<string, SealedSecret>()
  private loaded = false
  private tail: Promise<unknown> = Promise.resolve()

  constructor(options: EncryptedFileSecretStoreOptions) {
    this.file = options.file
    this.key = scryptSync(options.secretKey, KEY_SALT, 32)
    this.log = options.logger ?? (() => undefined)
  }

  static async open(options: EncryptedFileSecretStoreOptions): Promise<EncryptedFileSecretStore> {
    const store = new EncryptedFileSecretStore(options)
    await store.load()
    return store
  }

  async put(ref: string, value: string): Promise<void> {
    await this.load()
    await this.serialize(async () => {
      this.values.set(ref, this.seal(value))
      await this.persist()
    })
  }

  async get(ref: string): Promise<string | undefined> {
    await this.load()
    const sealed = this.values.get(ref)
    if (sealed === undefined) return undefined
    try {
      return this.open(sealed)
    } catch (error) {
      throw new PobuddyError('SECRET_STORE_UNAVAILABLE', 'cannot decrypt stored secret', {
        detail: { ref, reason: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  async has(ref: string): Promise<boolean> {
    await this.load()
    return this.values.has(ref)
  }

  async delete(ref: string): Promise<void> {
    await this.load()
    if (!this.values.has(ref)) return
    await this.serialize(async () => {
      this.values.delete(ref)
      await this.persist()
    })
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = safeJsonParse(raw)
      if (parsed === null || typeof parsed !== 'object') return
      for (const [ref, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (isSealed(value)) this.values.set(ref, value)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log(`secrets.load_failed ${(error as Error).message}`)
        throw new PobuddyError('SECRET_STORE_UNAVAILABLE', 'cannot load secret store', {
          detail: { reason: (error as Error).message },
        })
      }
    }
  }

  private seal(value: string): SealedSecret {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    }
  }

  private open(sealed: SealedSecret): string {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8')
  }

  private async persist(): Promise<void> {
    const payload: Record<string, SealedSecret> = {}
    for (const [ref, value] of this.values) payload[ref] = value
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}`
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.file)
  }

  private async serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    try {
      await run
    } catch (error) {
      throw new PobuddyError('SECRET_STORE_UNAVAILABLE', 'cannot persist secret store', {
        detail: { reason: error instanceof Error ? error.message : String(error) },
      })
    }
  }
}

export interface CreateSecretStoreOptions {
  /** 数据目录；省略或缺少密钥时退化为内存实现。 */
  readonly dir?: string
  readonly secretKey?: string
  readonly logger?: (line: string) => void
}

/**
 * 按部署形态选择实现：
 * - 有目录且配置了 `POBUDDY_SECRET_KEY`：加密文件；
 * - 否则内存（进程退出即丢），并显式记录告警，便于运维发现“重启后密钥丢失”。
 */
export async function createSecretStore(options: CreateSecretStoreOptions = {}): Promise<SecretStore> {
  if (options.dir === undefined || options.secretKey === undefined) {
    options.logger?.('secrets.ephemeral reason=no-dir-or-key')
    return new MemorySecretStore()
  }
  return EncryptedFileSecretStore.open({
    file: `${options.dir.replace(/\/+$/, '')}/secrets.json`,
    secretKey: options.secretKey,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
}

/** 展示用脱敏：只保留末 4 位。 */
export function maskSecret(value: string): string {
  const normalized = value.trim()
  if (normalized.length === 0) return '••••'
  return `••••${normalized.slice(-4)}`
}

function isSealed(value: unknown): value is SealedSecret {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record['iv'] === 'string' && typeof record['tag'] === 'string' && typeof record['data'] === 'string'
}
