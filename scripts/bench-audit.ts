/**
 * 审计台账基准（TODO T7 的可执行判据）。
 *
 * 用法：
 *   POBUDDY_MYSQL_URL='mysql://root:pass@127.0.0.1:3306/pobuddy_bench' pnpm bench:audit
 *
 * 行为：建一套临时表 → 直接批量灌 10 万条审计（绕过逐条 API，贴近真实历史体量）
 * → 测管理台分页（limit 50）与 NDJSON 全量导出 → 清理。
 * 任一 P95 / 导出耗时超过 2s 即以非零码退出。
 */
import { MysqlDatabase, assertSqlIdentifier, mysqlConfigFromEnv, type SqlParam } from '@pobuddy/mysql'
import { GovernanceStore } from '@pobuddy/governance'

const config = mysqlConfigFromEnv() ?? (process.env['POBUDDY_TEST_MYSQL_URL'] === undefined
  ? undefined
  : { url: process.env['POBUDDY_TEST_MYSQL_URL'] })
if (config === undefined) {
  process.stderr.write('POBUDDY_MYSQL_URL (or POBUDDY_TEST_MYSQL_URL) is required\n')
  process.exit(2)
}

const total = Number(process.env['BENCH_AUDIT_ROWS'] ?? 100_000)
const thresholdMs = 2_000
const prefix = assertSqlIdentifier(`bench_audit_${Date.now().toString(36)}`, 'bench prefix')
const T0 = Date.UTC(2026, 0, 1)

const db = await MysqlDatabase.connect({ ...config, allowPublicKeyRetrieval: true, logger: () => undefined })
const store = await GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix, closePool: false } })

try {
  const seedMs = await seed(total)
  process.stdout.write(`seeded ${total} audit rows in ${seedMs.toFixed(0)}ms\n`)

  // 预热一次（首次 refresh 会分页拉取全量审计镜像）。
  await store.queryAudit({ limit: 50, cursor: 0 })
  const pageSamples: number[] = []
  for (let i = 0; i < 10; i += 1) {
    const start = performance.now()
    await store.queryAudit({ limit: 50, cursor: 0 })
    pageSamples.push(performance.now() - start)
  }
  pageSamples.sort((a, b) => a - b)
  const p50 = pageSamples[Math.floor(pageSamples.length / 2)] ?? 0
  const p95 = pageSamples[Math.max(0, Math.ceil(pageSamples.length * 0.95) - 1)] ?? 0
  process.stdout.write(`audit page(limit=50): p50=${p50.toFixed(0)}ms p95=${p95.toFixed(0)}ms\n`)

  const exportStart = performance.now()
  let exported = 0
  for await (const event of store.streamAudit({})) {
    exported += event.id.length > 0 ? 1 : 0
  }
  const exportMs = performance.now() - exportStart
  process.stdout.write(`audit export(ndjson): ${exported} rows in ${exportMs.toFixed(0)}ms\n`)

  const failures: string[] = []
  if (p95 > thresholdMs) failures.push(`page p95 ${p95.toFixed(0)}ms > ${thresholdMs}ms`)
  if (exportMs > thresholdMs) failures.push(`export ${exportMs.toFixed(0)}ms > ${thresholdMs}ms`)
  if (exported < total) failures.push(`exported ${exported} < ${total}`)
  if (failures.length > 0) {
    process.stderr.write(`BENCH FAIL: ${failures.join('; ')}\n`)
    process.exitCode = 1
  } else {
    process.stdout.write('BENCH PASS\n')
  }
} finally {
  await store.close()
  for (const table of ['snapshot', 'audit', 'export']) {
    await db.execute(`DROP TABLE IF EXISTS ${prefix}_${table}`).catch(() => undefined)
  }
  await db.close()
}

async function seed(rows: number): Promise<number> {
  const batchSize = 500
  const columns =
    '(id, at_iso, actor_id, actor_name, actor_role, source, action, target_type, target_id, session_id, result, evidence, summary, detail, request_id)'
  const start = performance.now()
  for (let offset = 0; offset < rows; offset += batchSize) {
    const values: string[] = []
    const params: SqlParam[] = []
    const end = Math.min(offset + batchSize, rows)
    for (let index = offset; index < end; index += 1) {
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      params.push(
        `bench-${index}`,
        new Date(T0 + index * 1_000).toISOString(),
        'u-owner',
        'Owner',
        'owner',
        'admin-api',
        index % 10 === 0 ? 'bench.export' : 'bench.event',
        'governance',
        null,
        null,
        'success',
        'strong',
        `bench event ${index}`,
        JSON.stringify({ index }),
        null,
      )
    }
    await db.execute(`INSERT INTO ${prefix}_audit ${columns} VALUES ${values.join(', ')}`, params)
  }
  return performance.now() - start
}
