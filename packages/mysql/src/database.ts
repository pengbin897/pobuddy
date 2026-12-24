import { createPool, type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import { describeMysqlConfig, resolveMysqlConfig, type MysqlConfig, type MysqlConfigInput } from './config.ts'

export type SqlParam = string | number | boolean | bigint | null | Buffer | Date

export interface MysqlDatabaseOptions extends MysqlConfigInput {
  readonly logger?: (line: string) => void
}

/**
 * MySQL 连接池的薄封装：查询、执行与事务。
 *
 * 只做"执行 SQL"这一件事，不做任何领域语义；会话日志与治理台账各自
 * 在这一层之上实现自己的 schema 与迁移。`close()` 幂等，便于装配层与
 * 测试重复调用。
 */
export class MysqlDatabase {
  private readonly pool: Pool
  private readonly config: MysqlConfig
  private readonly log: (line: string) => void
  private closing: Promise<void> | undefined

  private constructor(pool: Pool, config: MysqlConfig, logger?: (line: string) => void) {
    this.pool = pool
    this.config = config
    this.log = logger ?? (() => undefined)
  }

  static async connect(options: MysqlDatabaseOptions): Promise<MysqlDatabase> {
    const config = resolveMysqlConfig(options)
    const pool = createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      connectionLimit: config.poolSize,
      connectTimeout: config.connectTimeoutMs,
      waitForConnections: true,
      queueLimit: 0,
      charset: 'utf8mb4',
      timezone: 'Z',
      dateStrings: true,
      jsonStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: true,
      multipleStatements: false,
      allowPublicKeyRetrieval: config.allowPublicKeyRetrieval,
      ...(config.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    })
    const database = new MysqlDatabase(pool, config, options.logger)
    await database.waitUntilReady()
    database.log(`mysql.connected ${describeMysqlConfig(config)}`)
    return database
  }

  get target(): MysqlConfig {
    return this.config
  }

  async query<T = RowDataPacket>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    const [rows] = await this.pool.query(sql, params as SqlParam[])
    return rows as T[]
  }

  async execute(sql: string, params: readonly SqlParam[] = []): Promise<ResultSetHeader> {
    const [result] = await this.pool.execute(sql, params as SqlParam[])
    return result as ResultSetHeader
  }

  async transaction<T>(fn: (connection: PoolConnection) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection()
    try {
      await connection.beginTransaction()
      const result = await fn(connection)
      await connection.commit()
      return result
    } catch (error) {
      await connection.rollback().catch(() => undefined)
      throw error
    } finally {
      connection.release()
    }
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      try {
        await this.pool.end()
      } catch (error) {
        this.log(`mysql.close_failed ${String((error as Error).message)}`)
      }
    })()
    return this.closing
  }

  private async waitUntilReady(): Promise<void> {
    let lastError: unknown
    const attempts = Math.max(this.config.connectRetries, 1)
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await this.pool.query('SELECT 1')
        return
      } catch (error) {
        lastError = error
        if (attempt === attempts) break
        this.log(`mysql.connect_retry attempt=${attempt}/${attempts} ${String((error as Error).message)}`)
        await delay(this.config.connectRetryDelayMs)
      }
    }
    await this.pool.end().catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error('mysql connection failed')
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
