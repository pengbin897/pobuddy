/**
 * 凭证存储抽象（设计 §3.4 / 任务 3.4 的 Vault 位）。
 * M1 实现是环境变量 + 内存；接口保持只读，凭证永不出网关进程。
 */
export interface CredentialStore {
  /** 解析某 provider 路由的密钥；未配置返回 undefined（由网关回 401）。 */
  resolve(provider: string): Promise<string | undefined>
}

export interface EnvCredentialStoreOptions {
  /** provider 路由 → 环境变量名。 */
  readonly envByProvider: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string | undefined>>
}

export class EnvCredentialStore implements CredentialStore {
  private readonly envByProvider: Readonly<Record<string, string>>
  private readonly env: Readonly<Record<string, string | undefined>>

  constructor(options: EnvCredentialStoreOptions) {
    this.envByProvider = options.envByProvider
    this.env = options.env ?? process.env
  }

  async resolve(provider: string): Promise<string | undefined> {
    const name = this.envByProvider[provider]
    if (name === undefined) return undefined
    const value = this.env[name]
    return value === undefined || value.length === 0 ? undefined : value
  }

  /** 诊断用：只暴露 provider 名，不暴露变量值。 */
  providers(): readonly string[] {
    return Object.keys(this.envByProvider)
  }
}

/** 测试/离线场景：内存密钥表，绝不读真实环境。 */
export class MemoryCredentialStore implements CredentialStore {
  private readonly keys = new Map<string, string>()

  constructor(initial: Readonly<Record<string, string>> = {}) {
    for (const [provider, key] of Object.entries(initial)) this.keys.set(provider, key)
  }

  async resolve(provider: string): Promise<string | undefined> {
    return this.keys.get(provider)
  }

  set(provider: string, key: string): void {
    this.keys.set(provider, key)
  }
}
