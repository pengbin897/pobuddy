/**
 * MySQL 连接配置。
 *
 * 生产装配只读环境变量，测试可以显式传对象；两者最终都归一化到
 * `MysqlConfig`，避免"部署配置和代码默认值不一致"。
 */

export interface MysqlConfigInput {
  /** `mysql://user:password@host:3306/database`；设置后其余字段只作默认值。 */
  readonly url?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly password?: string
  readonly database?: string
  readonly poolSize?: number
  readonly connectTimeoutMs?: number
  /** 启动时连接重试次数（容器编排里 MySQL 通常晚于应用就绪）。 */
  readonly connectRetries?: number
  readonly connectRetryDelayMs?: number
  readonly ssl?: boolean
  /**
   * 非 TLS 连接下允许向服务器索取 RSA 公钥（MySQL 8 默认 `caching_sha2_password`）。
   * 默认关闭；受信内网/容器网络才建议显式打开。
   */
  readonly allowPublicKeyRetrieval?: boolean
}

export interface MysqlConfig {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
  readonly database: string
  readonly poolSize: number
  readonly connectTimeoutMs: number
  readonly connectRetries: number
  readonly connectRetryDelayMs: number
  readonly ssl: boolean
  readonly allowPublicKeyRetrieval: boolean
}

const DEFAULTS = {
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  password: '',
  database: 'pobuddy',
  poolSize: 10,
  connectTimeoutMs: 10_000,
  connectRetries: 30,
  connectRetryDelayMs: 1_000,
  allowPublicKeyRetrieval: false,
} as const

function num(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function flag(value: string | undefined): boolean | undefined {
  if (value === undefined || value.length === 0) return undefined
  return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes'
}

export interface MysqlEnvNames {
  readonly url: string
  readonly host: string
  readonly port: string
  readonly user: string
  readonly password: string
  readonly database: string
  readonly poolSize: string
  readonly connectTimeoutMs: string
  readonly connectRetries: string
  readonly connectRetryDelayMs: string
  readonly ssl: string
  readonly allowPublicKeyRetrieval: string
}

export const MYSQL_ENV: MysqlEnvNames = {
  url: 'POBUDDY_MYSQL_URL',
  host: 'POBUDDY_MYSQL_HOST',
  port: 'POBUDDY_MYSQL_PORT',
  user: 'POBUDDY_MYSQL_USER',
  password: 'POBUDDY_MYSQL_PASSWORD',
  database: 'POBUDDY_MYSQL_DATABASE',
  poolSize: 'POBUDDY_MYSQL_POOL_SIZE',
  connectTimeoutMs: 'POBUDDY_MYSQL_CONNECT_TIMEOUT_MS',
  connectRetries: 'POBUDDY_MYSQL_CONNECT_RETRIES',
  connectRetryDelayMs: 'POBUDDY_MYSQL_CONNECT_RETRY_DELAY_MS',
  ssl: 'POBUDDY_MYSQL_SSL',
  allowPublicKeyRetrieval: 'POBUDDY_MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL',
}

function optional<K extends keyof MysqlConfigInput>(
  key: K,
  value: MysqlConfigInput[K] | undefined,
): Pick<MysqlConfigInput, K> | Record<string, never> {
  return value === undefined ? {} : ({ [key]: value } as Pick<MysqlConfigInput, K>)
}

/** 任一 MySQL 变量出现即视为"启用 MySQL"，否则返回 undefined 保持内存/文件模式。 */
export function mysqlConfigFromEnv(env: NodeJS.ProcessEnv = process.env, names: MysqlEnvNames = MYSQL_ENV): MysqlConfigInput | undefined {
  const url = env[names.url]
  const host = env[names.host]
  const database = env[names.database]
  if (url === undefined && host === undefined && database === undefined) return undefined
  return {
    ...optional('url', url),
    ...optional('host', host),
    ...optional('database', database),
    ...optional('port', num(env[names.port])),
    ...optional('user', env[names.user]),
    ...optional('password', env[names.password]),
    ...optional('poolSize', num(env[names.poolSize])),
    ...optional('connectTimeoutMs', num(env[names.connectTimeoutMs])),
    ...optional('connectRetries', num(env[names.connectRetries])),
    ...optional('connectRetryDelayMs', num(env[names.connectRetryDelayMs])),
    ...optional('ssl', flag(env[names.ssl])),
    ...optional('allowPublicKeyRetrieval', flag(env[names.allowPublicKeyRetrieval])),
  }
}

function fromUrl(url: string): MysqlConfigInput {
  const parsed = new URL(url)
  if (parsed.protocol !== 'mysql:') {
    throw new Error(`unsupported MySQL URL protocol: ${parsed.protocol}`)
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  const sslParam = parsed.searchParams.get('ssl')
  const ssl = sslParam === null ? undefined : flag(sslParam)
  return {
    host: parsed.hostname,
    port: parsed.port.length === 0 ? DEFAULTS.port : Number(parsed.port),
    user: decodeURIComponent(parsed.username.length === 0 ? DEFAULTS.user : parsed.username),
    password: decodeURIComponent(parsed.password),
    ...(database.length === 0 ? {} : { database }),
    ...(ssl === undefined ? {} : { ssl }),
  }
}

/** 归一化：URL 优先，分项变量补默认值。 */
export function resolveMysqlConfig(input: MysqlConfigInput = {}): MysqlConfig {
  const fromConnectionString = input.url === undefined ? {} : fromUrl(input.url)
  const host = input.host ?? fromConnectionString.host ?? DEFAULTS.host
  const port = input.port ?? fromConnectionString.port ?? DEFAULTS.port
  const user = input.user ?? fromConnectionString.user ?? DEFAULTS.user
  return {
    host,
    port,
    user,
    password: input.password ?? fromConnectionString.password ?? DEFAULTS.password,
    database: input.database ?? fromConnectionString.database ?? DEFAULTS.database,
    poolSize: input.poolSize ?? DEFAULTS.poolSize,
    connectTimeoutMs: input.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
    connectRetries: input.connectRetries ?? DEFAULTS.connectRetries,
    connectRetryDelayMs: input.connectRetryDelayMs ?? DEFAULTS.connectRetryDelayMs,
    ssl: input.ssl ?? fromConnectionString.ssl ?? false,
    allowPublicKeyRetrieval: input.allowPublicKeyRetrieval ?? DEFAULTS.allowPublicKeyRetrieval,
  }
}

/** 供日志使用：带库名但不含密码。 */
export function describeMysqlConfig(config: MysqlConfig): string {
  return `mysql://${config.user}@${config.host}:${config.port}/${config.database}`
}

/**
 * 测试配置：`POBUDDY_TEST_MYSQL_URL` 优先，其次沿用 `POBUDDY_MYSQL_*`。
 * 都没有时返回 undefined，调用方跳过集成测试而不是失败。
 */
export function mysqlTestConfig(env: NodeJS.ProcessEnv = process.env): MysqlConfigInput | undefined {
  const url = env['POBUDDY_TEST_MYSQL_URL']
  if (url !== undefined && url.length > 0) {
    return {
      url,
      connectRetries: num(env['POBUDDY_TEST_MYSQL_CONNECT_RETRIES']) ?? 2,
      connectRetryDelayMs: 200,
      allowPublicKeyRetrieval: true,
    }
  }
  const fallback = mysqlConfigFromEnv(env)
  if (fallback === undefined) return undefined
  return { ...fallback, connectRetries: fallback.connectRetries ?? 2, allowPublicKeyRetrieval: true }
}
