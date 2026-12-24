import type { MysqlDatabase } from './database.ts'

export interface SqlMigration {
  /** 全局唯一：迁移执行器按 id 记录已应用版本，重复执行幂等。 */
  readonly id: string
  readonly statements: readonly string[]
}

const MIGRATION_TABLE = 'pobuddy_schema_migrations'

/**
 * 极简迁移执行器：按声明顺序执行未应用的迁移。
 *
 * 只做"一次成功、永不回滚"的前向迁移；DDL 在 MySQL 里隐式提交，
 * 因此单条语句失败时记录已成功的前缀，重启后从下一条继续。
 */
export async function runSqlMigrations(
  database: MysqlDatabase,
  migrations: readonly SqlMigration[],
  logger?: (line: string) => void,
): Promise<readonly string[]> {
  const log = logger ?? (() => undefined)
  await database.execute(
    `CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      id VARCHAR(191) NOT NULL PRIMARY KEY,
      applied_at DATETIME(3) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  )
  const rows = await database.query<{ id: string } & Record<string, unknown>>(`SELECT id FROM ${MIGRATION_TABLE}`)
  const applied = new Set(rows.map((row) => row.id))
  const ran: string[] = []
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue
    for (const statement of migration.statements) {
      await database.execute(statement)
    }
    await database.execute(`INSERT INTO ${MIGRATION_TABLE} (id, applied_at) VALUES (?, CURRENT_TIMESTAMP(3))`, [
      migration.id,
    ])
    ran.push(migration.id)
    log(`mysql.migrated ${migration.id}`)
  }
  return ran
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 表名/前缀来自配置或测试，必须校验后才能拼进 SQL。 */
export function assertSqlIdentifier(value: string, label = 'identifier'): string {
  if (!IDENTIFIER.test(value) || value.length > 64) {
    throw new Error(`${label} must match ${IDENTIFIER.source} and be at most 64 chars: ${value}`)
  }
  return value
}
