import { MysqlDatabase, assertSqlIdentifier, runSqlMigrations, type MysqlConfigInput } from '@pobuddy/mysql'
import type { JournalRecord, StoreBackend } from '../backend.ts'
import { decodeRecord } from '../backend.ts'

export interface MysqlJournalBackendOptions {
  /** 共享连接池；由装配层负责最终关闭（`closePool: false` 时后端不关池）。 */
  readonly database?: MysqlDatabase
  /** 独立建池（测试/独立进程使用）。与 `database` 二选一。 */
  readonly config?: MysqlConfigInput
  readonly table?: string
  readonly closePool?: boolean
  readonly logger?: (line: string) => void
}

interface JournalRow {
  readonly payload: string
}

const DEFAULT_TABLE = 'pobuddy_session_journal'

const MIGRATIONS = [
  {
    id: 'session-journal-0001',
    statements: [
      `CREATE TABLE IF NOT EXISTS pobuddy_session_journal (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        record_type VARCHAR(32) NOT NULL,
        session_id VARCHAR(191) NULL,
        seq BIGINT NULL,
        payload JSON NOT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        KEY idx_session_seq (session_id, seq),
        KEY idx_record_type (record_type)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
]

/**
 * MySQL 会话日志后端（设计 §3.1 / TODO T2）。
 *
 * 语义与 `FileJournalBackend` 一致：`append` 是一个事务里的批量插入，
 * 提交成功或整批不可见；`load` 按自增 id 回放，尾部半截写入不存在
 * （事务保证），因此不会产生重复或半截条目。
 *
 * 与文件后端相比，多实例可以指向同一个库；但写权仍由 `CommitLineStore`
 * 的纪元（epoch）与租约保证单写者。
 */
export class MysqlJournalBackend implements StoreBackend {
  readonly table: string
  private readonly database: MysqlDatabase
  private readonly ownsPool: boolean
  private closed = false

  private constructor(database: MysqlDatabase, table: string, ownsPool: boolean) {
    this.database = database
    this.table = table
    this.ownsPool = ownsPool
  }

  static async open(options: MysqlJournalBackendOptions): Promise<MysqlJournalBackend> {
    const table = assertSqlIdentifier(options.table ?? DEFAULT_TABLE, 'session journal table')
    const ownsPool = options.database === undefined || options.closePool === true
    const database =
      options.database ??
      (await MysqlDatabase.connect({
        ...(options.config ?? {}),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      }))
    try {
      // 默认表名走固定迁移；自定义表名（测试隔离）用同样的 DDL 直接建表。
      if (table === DEFAULT_TABLE) {
        await runSqlMigrations(database, MIGRATIONS, options.logger)
      } else {
        await database.execute(MIGRATIONS[0]!.statements[0]!.replaceAll(DEFAULT_TABLE, table))
      }
      return new MysqlJournalBackend(database, table, ownsPool)
    } catch (error) {
      if (ownsPool) await database.close()
      throw error
    }
  }

  async load(): Promise<readonly JournalRecord[]> {
    const rows = await this.database.query<JournalRow>(`SELECT payload FROM ${this.table} ORDER BY id ASC`)
    const records: JournalRecord[] = []
    for (const row of rows) {
      const record = decodeRecord(row.payload)
      if (record !== undefined) records.push(record)
    }
    return records
  }

  async append(records: readonly JournalRecord[]): Promise<void> {
    if (this.closed) throw new Error('MysqlJournalBackend is closed')
    if (records.length === 0) return
    await this.database.transaction(async (connection) => {
      for (const record of records) {
        const descriptor = describeRecord(record)
        await connection.execute(
          `INSERT INTO ${this.table} (record_type, session_id, seq, payload) VALUES (?, ?, ?, ?)`,
          [descriptor.type, descriptor.sessionId, descriptor.seq, JSON.stringify(record)],
        )
      }
    })
  }

  async flush(): Promise<void> {
    // InnoDB 事务提交即持久化，没有额外的缓冲区需要刷。
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.ownsPool) await this.database.close()
  }
}

function describeRecord(record: JournalRecord): {
  readonly type: string
  readonly sessionId: string | null
  readonly seq: number | null
} {
  switch (record.t) {
    case 'session':
      return { type: record.t, sessionId: record.document.sessionId, seq: null }
    case 'commit':
      return { type: record.t, sessionId: record.sessionId, seq: Number(record.seq) }
    case 'lease':
      return { type: record.t, sessionId: record.lease.sessionId, seq: null }
    case 'release':
      return { type: record.t, sessionId: record.sessionId, seq: null }
    case 'checkpoint':
      return { type: record.t, sessionId: null, seq: null }
  }
}
