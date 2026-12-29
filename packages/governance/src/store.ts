import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  MysqlDatabase,
  assertSqlIdentifier,
  runSqlMigrations,
  type MysqlConfigInput,
  type SqlParam,
} from '@pobuddy/mysql'
import type { AuditEvent, AuditQuery, GovernanceSnapshot, ModelEntry, ProviderRecord } from './types.ts'
import { createSeedState, defaultPermissionPolicy } from './seed.ts'
import { newId, nowIso, safeJsonParse } from './utils.ts'

export interface GovernanceMysqlOptions {
  /** 共享连接池；省略时用 `config` 自建（`closePool` 决定后端关闭时是否关池）。 */
  readonly database?: MysqlDatabase
  readonly config?: MysqlConfigInput
  /** 表名前缀，默认 `pobuddy_governance`；测试用唯一前缀隔离。 */
  readonly tablePrefix?: string
  readonly closePool?: boolean
  readonly logger?: (line: string) => void
}

export interface GovernanceStoreOptions {
  /** 文件目录模式；省略时纯内存（进程退出即丢）。与 `mysql` 互斥，`mysql` 优先。 */
  readonly dir?: string
  readonly mysql?: GovernanceMysqlOptions
  readonly now?: () => number
  readonly dshVersion?: string
  readonly devTokens?: boolean
  readonly logger?: (line: string) => void
}

export interface AuditPage {
  readonly events: readonly AuditEvent[]
  readonly total: number
  readonly nextCursor: number | null
}

interface LoadedSnapshot {
  readonly state: GovernanceSnapshot
  readonly version: number
  readonly migrated: boolean
}

interface LoadedGovernance extends LoadedSnapshot {
  readonly audit: readonly AuditEvent[]
  readonly auditCursor: number
  readonly exports: ReadonlyMap<string, string>
}

type PersistenceKind = 'memory' | 'file' | 'mysql'

/** 快照乐观并发冲突：重试前必须重新载入最新版本。 */
export class GovernanceVersionConflict extends Error {
  constructor(message = 'governance snapshot version conflict') {
    super(message)
    this.name = 'GovernanceVersionConflict'
  }
}

/**
 * 持久化端口：只负责"整份快照的版本化保存"与"审计/导出的追加读取"。
 *
 * 快照是全量状态（策略、成员、模型目录……），用版本号做乐观并发；
 * 审计是 append-only 事实，只能用 `append` 与查询，没有修改入口。
 */
interface GovernancePersistence {
  readonly kind: PersistenceKind
  load(): Promise<LoadedGovernance | undefined>
  save(state: GovernanceSnapshot, expectedVersion: number): Promise<number>
  latestVersion(): Promise<number>
  loadSnapshot(): Promise<LoadedSnapshot | undefined>
  loadAuditAfter(cursor: number, limit: number): Promise<{ events: readonly AuditEvent[]; cursor: number }>
  appendAudit(event: AuditEvent): Promise<number>
  writeExport(id: string, content: string): Promise<void>
  readExport(id: string): Promise<string | undefined>
  queryAudit?(query: AuditQuery): Promise<AuditPage>
  streamAudit?(query: AuditQuery): AsyncGenerator<AuditEvent>
  flush(): Promise<void>
  close(): Promise<void>
}

/**
 * 治理台账：管理台自有状态的唯一持久化点。
 *
 * - 快照按版本保存（文件模式原子写、MySQL 模式版本行 + 乐观并发），所有变更串行化；
 * - 审计 append-only：文件模式 NDJSON，MySQL 模式独立表并建查询索引；
 * - 策略版本、审批、导出任务都在快照内，可随存储重启恢复；
 * - MySQL 模式下 `refresh()` 让多个控制面实例看到彼此的写入，
 *   `mutate()` 每次都基于最新版本重放，避免相互覆盖。
 */
export class GovernanceStore {
  state: GovernanceSnapshot
  private readonly persistence: GovernancePersistence
  private readonly clock: () => number
  private readonly log: (line: string) => void
  private readonly auditLog: AuditEvent[] = []
  private readonly auditIds = new Set<string>()
  private readonly exportContents = new Map<string, string>()
  private version: number
  private auditCursor: number
  private tail: Promise<unknown> = Promise.resolve()

  private constructor(
    state: GovernanceSnapshot,
    options: GovernanceStoreOptions,
    persistence: GovernancePersistence,
    loaded: { version: number; auditCursor: number },
    audit: readonly AuditEvent[],
    exportContents: ReadonlyMap<string, string>,
  ) {
    this.state = state
    this.persistence = persistence
    this.clock = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
    this.version = loaded.version
    this.auditCursor = loaded.auditCursor
    for (const event of audit) this.rememberAudit(event)
    for (const [id, content] of exportContents) this.exportContents.set(id, content)
  }

  static async open(options: GovernanceStoreOptions = {}): Promise<GovernanceStore> {
    const clock = options.now ?? (() => Date.now())
    const logger = options.logger ?? (() => undefined)
    const persistence = await openPersistence(options, clock, logger)
    const seedFactory = (now: string): GovernanceSnapshot =>
      createSeedState({
        now,
        dshVersion: options.dshVersion ?? '0.3.0-rc.4',
        devTokens: options.devTokens ?? true,
      })

    const loaded = await persistence.load()
    if (loaded === undefined) {
      const state = seedFactory(nowIso(clock))
      const store = new GovernanceStore(
        state,
        options,
        persistence,
        { version: 0, auditCursor: 0 },
        [],
        new Map(),
      )
      // 先落快照再写引导审计：多实例同时首次启动时，只有赢家写 bootstrap。
      try {
        await store.persist()
      } catch (error) {
        if (!(error instanceof GovernanceVersionConflict)) throw error
        logger('governance.bootstrap_conflict')
        await store.refresh().catch(() => undefined)
        return store
      }
      await store.audit(bootstrapAudit(state.seededAt))
      return store
    }

    const store = new GovernanceStore(
      loaded.state,
      options,
      persistence,
      { version: loaded.version, auditCursor: loaded.auditCursor },
      loaded.audit,
      loaded.exports,
    )
    if (loaded.migrated) {
      await store.audit(migrationAudit(loaded.state.seededAt))
      await store.persist().catch((error: unknown) => {
        if (!(error instanceof GovernanceVersionConflict)) throw error
        logger('governance.migration_conflict')
      })
    }
    // 能力注册表随版本增长（如 office.*），而持久化快照只在首次启动时播种，
    // 老部署升级后缺失项会让内核解析工具路由时以 CAPABILITY_NOT_REGISTERED 拒绝。
    // 只补缺失名称，不覆盖管理员对既有能力的启停与信任级别调整。
    const seededCapabilities = seedFactory(nowIso(clock)).capabilities
    const hasMissing = seededCapabilities.some(
      (capability) => !store.state.capabilities.some((item) => item.name === capability.name),
    )
    if (hasMissing) {
      const added: string[] = []
      await store.mutate((state) => {
        added.length = 0
        const known = new Set(state.capabilities.map((item) => item.name))
        for (const capability of seededCapabilities) {
          if (known.has(capability.name)) continue
          state.capabilities.push(capability)
          added.push(capability.name)
        }
      })
      if (added.length > 0) {
        logger(`governance.capabilities_synced ${added.join(',')}`)
        await store.audit(capabilitySyncAudit(nowIso(clock), added))
      }
    }
    return store
  }

  get persistent(): boolean {
    return this.persistence.kind !== 'memory'
  }

  /** 当前快照版本；多实例排障与测试使用。 */
  get snapshotVersion(): number {
    return this.version
  }

  get backendKind(): PersistenceKind {
    return this.persistence.kind
  }

  /** 串行化所有状态变更；失败不写盘，但调用方应先做完整校验。 */
  async mutate<T>(fn: (state: GovernanceSnapshot) => T | Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      let lastError: unknown
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (attempt === 0) await this.refreshLocked()
        else await this.reloadSnapshotLocked()
        const result = await fn(this.state)
        try {
          this.version = await this.persistence.save(this.state, this.version)
          return result
        } catch (error) {
          if (!(error instanceof GovernanceVersionConflict)) throw error
          lastError = error
        }
      }
      throw lastError ?? new GovernanceVersionConflict()
    })
  }

  /** 多实例可见性：先拉到最新快照与新增审计，再返回给调用方读取。 */
  async refresh(): Promise<void> {
    if (this.persistence.kind !== 'mysql') return
    await this.exclusive(() => this.refreshLocked())
  }

  /** 追加审计事件（不可变）。写盘失败只记录日志，不阻断已发生的业务结果。 */
  async audit(event: AuditEvent): Promise<void> {
    this.rememberAudit(event)
    try {
      const cursor = await this.persistence.appendAudit(event)
      if (cursor > 0) this.auditCursor = Math.max(this.auditCursor, cursor)
    } catch (error) {
      this.log(`governance.audit_append_failed ${String((error as Error).message)}`)
    }
  }

  async flushAudit(): Promise<void> {
    await this.persistence.flush()
  }

  /** 同步读取内存镜像：管理台小分页与既有调用方使用。 */
  listAudit(query: AuditQuery = {}): AuditPage {
    const filtered = this.auditLog.filter((event) => matchesQuery(event, query))
    const newestFirst = [...filtered].reverse()
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500)
    const cursor = Math.max(query.cursor ?? 0, 0)
    const page = newestFirst.slice(cursor, cursor + limit)
    const nextCursor = cursor + page.length < newestFirst.length ? cursor + page.length : null
    return { events: page, total: newestFirst.length, nextCursor }
  }

  allAudit(): readonly AuditEvent[] {
    return this.auditLog
  }

  /** 异步查询：MySQL 模式走索引，内存/文件模式退回同步实现。 */
  async queryAudit(query: AuditQuery = {}): Promise<AuditPage> {
    await this.refresh()
    if (this.persistence.queryAudit !== undefined) {
      try {
        return await this.persistence.queryAudit(query)
      } catch (error) {
        // 数据库不可用时退回内存镜像（可能略旧），不让管理台整页 500。
        this.log(`governance.audit_query_failed ${String((error as Error).message)}`)
      }
    }
    return this.listAudit(query)
  }

  /** 导出用：按写入顺序（seq 升序）游标分页读取，避免一次性全量扫描。 */
  async *streamAudit(query: AuditQuery = {}): AsyncGenerator<AuditEvent> {
    await this.refresh()
    if (this.persistence.streamAudit !== undefined) {
      yield* this.persistence.streamAudit(query)
      return
    }
    for (const event of this.auditLog) {
      if (matchesQuery(event, query)) yield event
    }
  }

  async writeExport(id: string, content: string): Promise<void> {
    this.exportContents.set(id, content)
    await this.persistence.writeExport(id, content)
  }

  async readExport(id: string): Promise<string | undefined> {
    const cached = this.exportContents.get(id)
    if (cached !== undefined) return cached
    const loaded = await this.persistence.readExport(id)
    if (loaded !== undefined) this.exportContents.set(id, loaded)
    return loaded
  }

  async close(): Promise<void> {
    await this.persistence.flush()
    await this.persistence.close()
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private async persist(): Promise<void> {
    this.version = await this.persistence.save(this.state, this.version)
  }

  private rememberAudit(event: AuditEvent): void {
    if (this.auditIds.has(event.id)) return
    this.auditIds.add(event.id)
    this.auditLog.push(event)
  }

  /** 调用方已持有 tail：禁止在内部再调用 `mutate`/`refresh`。 */
  private async refreshLocked(): Promise<void> {
    if (this.persistence.kind !== 'mysql') return
    const latest = await this.persistence.latestVersion()
    if (latest > this.version) await this.reloadSnapshotLocked()
    for (;;) {
      const page = await this.persistence.loadAuditAfter(this.auditCursor, 500)
      for (const event of page.events) this.rememberAudit(event)
      this.auditCursor = Math.max(this.auditCursor, page.cursor)
      if (page.events.length < 500) break
    }
  }

  private async reloadSnapshotLocked(): Promise<void> {
    const latest = await this.persistence.loadSnapshot()
    if (latest === undefined) return
    this.state = latest.state
    this.version = latest.version
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

async function openPersistence(
  options: GovernanceStoreOptions,
  clock: () => number,
  logger: (line: string) => void,
): Promise<GovernancePersistence> {
  if (options.mysql !== undefined) {
    return MysqlPersistence.open(options.mysql, clock, logger)
  }
  if (options.dir !== undefined) {
    return new FilePersistence(options.dir, clock, logger)
  }
  return new MemoryPersistence()
}

// ── 内存 ────────────────────────────────────────────────────────────────

class MemoryPersistence implements GovernancePersistence {
  readonly kind = 'memory' as const
  private version = 0

  async load(): Promise<LoadedGovernance | undefined> {
    return undefined
  }

  async save(_state: GovernanceSnapshot, expectedVersion: number): Promise<number> {
    this.version = expectedVersion + 1
    return this.version
  }

  async latestVersion(): Promise<number> {
    return this.version
  }

  async loadSnapshot(): Promise<LoadedSnapshot | undefined> {
    return undefined
  }

  async loadAuditAfter(): Promise<{ events: readonly AuditEvent[]; cursor: number }> {
    return { events: [], cursor: 0 }
  }

  async appendAudit(): Promise<number> {
    return 0
  }

  async writeExport(): Promise<void> {
    // 内存模式导出内容只留在 GovernanceStore 的缓存里。
  }

  async readExport(): Promise<string | undefined> {
    return undefined
  }

  async flush(): Promise<void> {
    // 空操作。
  }

  async close(): Promise<void> {
    // 空操作。
  }
}

// ── 文件（单实例、原子写） ───────────────────────────────────────────────

class FilePersistence implements GovernancePersistence {
  readonly kind = 'file' as const
  private readonly dir: string
  private readonly clock: () => number
  private readonly log: (line: string) => void
  private version = 0
  private auditTail: Promise<unknown> = Promise.resolve()

  constructor(dir: string, clock: () => number, logger: (line: string) => void) {
    this.dir = dir
    this.clock = clock
    this.log = logger
  }

  async load(): Promise<LoadedGovernance | undefined> {
    await mkdir(join(this.dir, 'exports'), { recursive: true })
    let state: GovernanceSnapshot | undefined
    let migrated = false
    try {
      const raw = await readFile(join(this.dir, 'governance.json'), 'utf8')
      const loaded = readSnapshot(safeJsonParse(raw), nowIso(this.clock))
      if (loaded !== undefined) {
        state = loaded.state
        migrated = loaded.migrated
      } else {
        this.log('governance.load_failed reason=invalid-snapshot')
        await this.quarantine()
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        this.log(`governance.load_failed ${String((error as Error).message)}`)
        await this.quarantine()
      }
    }
    if (state === undefined) return undefined

    let audit: AuditEvent[] = []
    try {
      const raw = await readFile(join(this.dir, 'audit.ndjson'), 'utf8')
      audit = raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => safeJsonParse(line))
        .filter((item): item is AuditEvent => isAuditEvent(item))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('governance.audit_load_failed')
    }

    const exportContents = new Map<string, string>()
    for (const record of state.exports) {
      try {
        const raw = await readFile(join(this.dir, 'exports', record.fileName), 'utf8')
        exportContents.set(record.id, raw)
      } catch {
        // 导出文件缺失不影响台账；下载时回 404 并由调用方审计。
      }
    }

    return { state, version: this.version, migrated, audit, auditCursor: audit.length, exports: exportContents }
  }

  async save(state: GovernanceSnapshot, expectedVersion: number): Promise<number> {
    const path = join(this.dir, 'governance.json')
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
    this.version = expectedVersion + 1
    return this.version
  }

  async latestVersion(): Promise<number> {
    return this.version
  }

  async loadSnapshot(): Promise<LoadedSnapshot | undefined> {
    try {
      const raw = await readFile(join(this.dir, 'governance.json'), 'utf8')
      const loaded = readSnapshot(safeJsonParse(raw), nowIso(this.clock))
      if (loaded === undefined) return undefined
      return { ...loaded, version: this.version }
    } catch {
      return undefined
    }
  }

  async loadAuditAfter(): Promise<{ events: readonly AuditEvent[]; cursor: number }> {
    return { events: [], cursor: 0 }
  }

  async appendAudit(event: AuditEvent): Promise<number> {
    const line = `${JSON.stringify(event)}\n`
    this.auditTail = this.auditTail
      .then(() => appendFile(join(this.dir, 'audit.ndjson'), line, 'utf8'))
      .catch((error: unknown) => {
        this.log(`governance.audit_append_failed ${String((error as Error).message)}`)
      })
    await this.auditTail
    return 0
  }

  async writeExport(id: string, content: string): Promise<void> {
    await writeFile(join(this.dir, 'exports', `${id}.ndjson`), content, 'utf8')
  }

  async readExport(id: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.dir, 'exports', `${id}.ndjson`), 'utf8')
    } catch {
      return undefined
    }
  }

  async flush(): Promise<void> {
    await this.auditTail
  }

  async close(): Promise<void> {
    await this.flush()
  }

  private async quarantine(): Promise<void> {
    await rename(join(this.dir, 'governance.json'), join(this.dir, `governance.corrupt-${Date.now()}.json`)).catch(
      () => undefined,
    )
  }
}

// ── MySQL（多实例、版本化快照 + 审计表） ─────────────────────────────────

const DEFAULT_GOVERNANCE_PREFIX = 'pobuddy_governance'

const GOVERNANCE_MIGRATIONS = [
  {
    id: 'governance-0001',
    statements: [
      `CREATE TABLE IF NOT EXISTS pobuddy_governance_snapshot (
        version BIGINT UNSIGNED NOT NULL PRIMARY KEY,
        payload JSON NOT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS pobuddy_governance_audit (
        seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        id VARCHAR(64) NOT NULL,
        at_iso VARCHAR(32) NOT NULL,
        actor_id VARCHAR(191) NOT NULL,
        actor_name VARCHAR(191) NOT NULL,
        actor_role VARCHAR(32) NOT NULL,
        source VARCHAR(32) NOT NULL,
        action VARCHAR(191) NOT NULL,
        target_type VARCHAR(64) NOT NULL,
        target_id VARCHAR(191) NULL,
        session_id VARCHAR(191) NULL,
        result VARCHAR(32) NOT NULL,
        evidence VARCHAR(16) NOT NULL,
        summary TEXT NOT NULL,
        detail JSON NULL,
        request_id VARCHAR(64) NULL,
        UNIQUE KEY uq_audit_id (id),
        KEY idx_audit_at (at_iso, actor_id, action, session_id),
        KEY idx_audit_session (session_id, at_iso),
        KEY idx_audit_action (action)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS pobuddy_governance_export (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        content LONGTEXT NOT NULL,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    ],
  },
]

interface SnapshotRow {
  readonly version: string | number
  readonly payload: string
}

interface AuditRow {
  readonly seq: string | number
  readonly id: string
  readonly at_iso: string
  readonly actor_id: string
  readonly actor_name: string
  readonly actor_role: string
  readonly source: string
  readonly action: string
  readonly target_type: string
  readonly target_id: string | null
  readonly session_id: string | null
  readonly result: string
  readonly evidence: string
  readonly summary: string
  readonly detail: string | null
  readonly request_id: string | null
}

const AUDIT_COLUMNS =
  'seq, id, at_iso, actor_id, actor_name, actor_role, source, action, target_type, target_id, session_id, result, evidence, summary, detail, request_id'

class MysqlPersistence implements GovernancePersistence {
  readonly kind = 'mysql' as const
  private readonly database: MysqlDatabase
  private readonly ownsPool: boolean
  private readonly clock: () => number
  private readonly log: (line: string) => void
  private readonly snapshotTable: string
  private readonly auditTable: string
  private readonly exportTable: string

  private constructor(
    database: MysqlDatabase,
    prefix: string,
    ownsPool: boolean,
    clock: () => number,
    logger: (line: string) => void,
  ) {
    this.database = database
    this.ownsPool = ownsPool
    this.clock = clock
    this.log = logger
    this.snapshotTable = `${prefix}_snapshot`
    this.auditTable = `${prefix}_audit`
    this.exportTable = `${prefix}_export`
  }

  static async open(
    options: GovernanceMysqlOptions,
    clock: () => number,
    logger: (line: string) => void,
  ): Promise<MysqlPersistence> {
    const prefix = assertSqlIdentifier(options.tablePrefix ?? DEFAULT_GOVERNANCE_PREFIX, 'governance table prefix')
    const ownsPool = options.database === undefined || options.closePool === true
    const database =
      options.database ??
      (await MysqlDatabase.connect({
        ...(options.config ?? {}),
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      }))
    try {
      if (prefix === DEFAULT_GOVERNANCE_PREFIX) {
        await runSqlMigrations(database, GOVERNANCE_MIGRATIONS, logger)
      } else {
        for (const statement of GOVERNANCE_MIGRATIONS[0]!.statements) {
          await database.execute(statement.replaceAll(DEFAULT_GOVERNANCE_PREFIX, prefix))
        }
      }
      return new MysqlPersistence(database, prefix, ownsPool, clock, logger)
    } catch (error) {
      if (ownsPool) await database.close()
      throw error
    }
  }

  async load(): Promise<LoadedGovernance | undefined> {
    const snapshot = await this.loadSnapshot()
    if (snapshot === undefined) return undefined
    const auditRows = await this.database.query<AuditRow>(
      `SELECT ${AUDIT_COLUMNS} FROM ${this.auditTable} ORDER BY seq ASC`,
    )
    const audit = auditRows.map((row) => auditFromRow(row))
    const exportRows = await this.database.query<{ id: string; content: string }>(
      `SELECT id, content FROM ${this.exportTable}`,
    )
    const exports = new Map(exportRows.map((row) => [row.id, row.content]))
    const cursor = auditRows.length === 0 ? 0 : Number(auditRows[auditRows.length - 1]!.seq)
    return { ...snapshot, audit, auditCursor: cursor, exports }
  }

  async loadSnapshot(): Promise<LoadedSnapshot | undefined> {
    const rows = await this.database.query<SnapshotRow>(
      `SELECT version, payload FROM ${this.snapshotTable} ORDER BY version DESC LIMIT 1`,
    )
    const row = rows[0]
    if (row === undefined) return undefined
    const loaded = readSnapshot(safeJsonParse(row.payload), nowIso(this.clock))
    if (loaded === undefined) return undefined
    return { ...loaded, version: Number(row.version) }
  }

  async save(state: GovernanceSnapshot, expectedVersion: number): Promise<number> {
    const next = expectedVersion + 1
    try {
      await this.database.execute(
        `INSERT INTO ${this.snapshotTable} (version, payload) VALUES (?, ?)`,
        [next, JSON.stringify(state)],
      )
    } catch (error) {
      if (isDuplicateKey(error)) throw new GovernanceVersionConflict()
      throw error
    }
    // 只保留最近 50 个版本，历史尾部不再需要（审计另有独立表）。
    await this.database
      .execute(`DELETE FROM ${this.snapshotTable} WHERE version <= ?`, [Math.max(next - 50, 0)])
      .catch((error: unknown) => this.log(`governance.prune_failed ${String((error as Error).message)}`))
    return next
  }

  async latestVersion(): Promise<number> {
    const rows = await this.database.query<{ version: string | number | null }>(
      `SELECT MAX(version) AS version FROM ${this.snapshotTable}`,
    )
    const value = rows[0]?.version
    return value === null || value === undefined ? 0 : Number(value)
  }

  async loadAuditAfter(cursor: number, limit: number): Promise<{ events: readonly AuditEvent[]; cursor: number }> {
    const rows = await this.database.query<AuditRow>(
      `SELECT ${AUDIT_COLUMNS} FROM ${this.auditTable} WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
      [cursor, limit],
    )
    const events = rows.map((row) => auditFromRow(row))
    const next = rows.length === 0 ? cursor : Number(rows[rows.length - 1]!.seq)
    return { events, cursor: next }
  }

  async appendAudit(event: AuditEvent): Promise<number> {
    try {
      const result = await this.database.execute(
        `INSERT INTO ${this.auditTable}
          (id, at_iso, actor_id, actor_name, actor_role, source, action, target_type, target_id, session_id, result, evidence, summary, detail, request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.id,
          event.at,
          event.actor.id,
          event.actor.name,
          event.actor.role,
          event.source,
          event.action,
          event.targetType,
          event.targetId,
          event.sessionId,
          event.result,
          event.evidence,
          event.summary,
          JSON.stringify(event.detail),
          event.requestId,
        ],
      )
      return Number(result.insertId)
    } catch (error) {
      // 同一事件重放（至少一次语义）不产生第二行。
      if (isDuplicateKey(error)) return 0
      throw error
    }
  }

  async writeExport(id: string, content: string): Promise<void> {
    await this.database.execute(
      `INSERT INTO ${this.exportTable} (id, content) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE content = VALUES(content)`,
      [id, content],
    )
  }

  async readExport(id: string): Promise<string | undefined> {
    const rows = await this.database.query<{ content: string }>(
      `SELECT content FROM ${this.exportTable} WHERE id = ?`,
      [id],
    )
    return rows[0]?.content
  }

  async queryAudit(query: AuditQuery): Promise<AuditPage> {
    const { clause, params } = auditWhere(query)
    const counts = await this.database.query<{ total: string | number }>(
      `SELECT COUNT(*) AS total FROM ${this.auditTable} ${clause}`,
      params,
    )
    const total = Number(counts[0]?.total ?? 0)
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500)
    const cursor = Math.max(query.cursor ?? 0, 0)
    const rows = await this.database.query<AuditRow>(
      `SELECT ${AUDIT_COLUMNS} FROM ${this.auditTable} ${clause} ORDER BY at_iso DESC, seq DESC LIMIT ? OFFSET ?`,
      [...params, limit, cursor],
    )
    const events = rows.map((row) => auditFromRow(row))
    const nextCursor = cursor + events.length < total ? cursor + events.length : null
    return { events, total, nextCursor }
  }

  async *streamAudit(query: AuditQuery): AsyncGenerator<AuditEvent> {
    const { clause, params } = auditWhere(query)
    let cursor = 0
    for (;;) {
      const rows = await this.database.query<AuditRow>(
        `SELECT ${AUDIT_COLUMNS} FROM ${this.auditTable} ${clause === '' ? 'WHERE' : `${clause} AND`} seq > ? ORDER BY seq ASC LIMIT 500`,
        [...params, cursor],
      )
      if (rows.length === 0) return
      for (const row of rows) yield auditFromRow(row)
      cursor = Number(rows[rows.length - 1]!.seq)
      if (rows.length < 500) return
    }
  }

  async flush(): Promise<void> {
    // 事务提交即持久化。
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.database.close()
  }
}

function auditFromRow(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    at: row.at_iso,
    actor: {
      id: row.actor_id,
      name: row.actor_name,
      role: row.actor_role as AuditEvent['actor']['role'],
    },
    source: row.source as AuditEvent['source'],
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    sessionId: row.session_id,
    result: row.result as AuditEvent['result'],
    evidence: row.evidence as AuditEvent['evidence'],
    summary: row.summary,
    detail: parseDetail(row.detail),
    requestId: row.request_id,
  }
}

function parseDetail(raw: string | null): AuditEvent['detail'] {
  if (raw === null) return null
  return safeJsonParse(raw) as AuditEvent['detail']
}

function auditWhere(query: AuditQuery): { clause: string; params: SqlParam[] } {
  const clauses: string[] = []
  const params: SqlParam[] = []
  const set = (value: string | undefined): value is string => value !== undefined && value.length > 0
  if (set(query.source)) {
    clauses.push('source = ?')
    params.push(query.source)
  }
  if (set(query.result)) {
    clauses.push('result = ?')
    params.push(query.result)
  }
  if (set(query.evidence)) {
    clauses.push('evidence = ?')
    params.push(query.evidence)
  }
  if (set(query.sessionId)) {
    clauses.push('session_id = ?')
    params.push(query.sessionId)
  }
  if (set(query.action)) {
    clauses.push('action LIKE ?')
    params.push(likePattern(query.action))
  }
  if (set(query.actor)) {
    clauses.push('(actor_id LIKE ? OR actor_name LIKE ?)')
    const pattern = likePattern(query.actor)
    params.push(pattern, pattern)
  }
  if (set(query.target)) {
    clauses.push("CONCAT(target_type, ' ', COALESCE(target_id, '')) LIKE ?")
    params.push(likePattern(query.target))
  }
  if (set(query.from)) {
    clauses.push('at_iso >= ?')
    params.push(query.from)
  }
  if (set(query.to)) {
    clauses.push('at_iso <= ?')
    params.push(query.to)
  }
  return { clause: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`, params }
}

function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ER_DUP_ENTRY'
}

// ── 引导 / 迁移 / 查询匹配 ──────────────────────────────────────────────

function bootstrapAudit(seededAt: string): AuditEvent {
  return {
    id: newId('aud'),
    at: seededAt,
    actor: { id: 'system', name: 'system', role: 'system' },
    source: 'system',
    action: 'system.bootstrap',
    targetType: 'governance',
    targetId: null,
    sessionId: null,
    result: 'success',
    evidence: 'strong',
    summary: '初始化治理台账（策略、能力注册表、Worker/设备台账为示例配置）',
    detail: { seeded: true },
    requestId: null,
  }
}

function matchesQuery(event: AuditEvent, query: AuditQuery): boolean {
  if (query.source !== undefined && query.source.length > 0 && event.source !== query.source) return false
  if (query.result !== undefined && query.result.length > 0 && event.result !== query.result) return false
  if (query.evidence !== undefined && query.evidence.length > 0 && event.evidence !== query.evidence) return false
  if (query.sessionId !== undefined && query.sessionId.length > 0 && event.sessionId !== query.sessionId) return false
  if (query.action !== undefined && query.action.length > 0 && !event.action.includes(query.action)) return false
  if (query.actor !== undefined && query.actor.length > 0) {
    const haystack = `${event.actor.id} ${event.actor.name}`
    if (!haystack.includes(query.actor)) return false
  }
  if (query.target !== undefined && query.target.length > 0) {
    const haystack = `${event.targetType} ${event.targetId ?? ''}`
    if (!haystack.includes(query.target)) return false
  }
  if (query.from !== undefined && query.from.length > 0 && event.at < query.from) return false
  if (query.to !== undefined && query.to.length > 0 && event.at > query.to) return false
  return true
}

function readSnapshot(
  value: unknown,
  now: string,
): { state: GovernanceSnapshot; migrated: boolean } | undefined {
  if (!isRecord(value)) return undefined
  const version = value['schemaVersion']
  if (version === 2) {
    return isSnapshotV2(value) ? { state: normalizeV2(value), migrated: false } : undefined
  }
  if (version === 1) {
    return isSnapshotV1(value) ? { state: migrateV1(value, now), migrated: true } : undefined
  }
  return undefined
}

function isSnapshotV2(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record['members']) &&
    Array.isArray(record['workers']) &&
    Array.isArray(record['capabilities']) &&
    Array.isArray(record['providers']) &&
    Array.isArray(record['models']) &&
    typeof record['policies'] === 'object' &&
    record['policies'] !== null
  )
}

function isSnapshotV1(record: Record<string, unknown>): boolean {
  return (
    Array.isArray(record['members']) &&
    Array.isArray(record['workers']) &&
    Array.isArray(record['capabilities']) &&
    typeof record['policies'] === 'object' &&
    record['policies'] !== null
  )
}

/**
 * 兼容 v2 早期快照：
 * - `modelId`（上游模型 ID）字段是后加的，旧数据缺省时回退为目录 ID；
 * - `connectors`（M2 连接器）缺失时补空数组，避免旧台账升级即失效；
 * - `experts`（E2 专家）缺失时补空数组，同理不升 `schemaVersion`。
 * 这些字段都由下一次写入自然补齐。
 */
function normalizeV2(record: Record<string, unknown>): GovernanceSnapshot {
  const models = (record['models'] as Record<string, unknown>[]).map((model) => {
    const modelId = model['modelId']
    if (typeof modelId === 'string' && modelId.length > 0) return model
    return { ...model, modelId: typeof model['id'] === 'string' ? model['id'] : '' }
  })
  const connectors = Array.isArray(record['connectors']) ? record['connectors'] : []
  const experts = Array.isArray(record['experts']) ? record['experts'] : []
  const seededAt = typeof record['seededAt'] === 'string' ? record['seededAt'] : new Date(0).toISOString()
  const policies = normalizePolicies(record['policies'], seededAt)
  return {
    ...(record as unknown as GovernanceSnapshot),
    models: models as unknown as ModelEntry[],
    connectors: connectors as unknown as GovernanceSnapshot['connectors'],
    experts: experts as unknown as GovernanceSnapshot['experts'],
    policies,
  }
}

/**
 * 策略补齐：`permission`（权限模式）是后加的字段，旧快照缺省时按默认策略补齐，
 * 由下一次写入自然持久化；其余策略对象原样保留。
 */
function normalizePolicies(value: unknown, now: string): GovernanceSnapshot['policies'] {
  const bundle = isRecord(value) ? value : {}
  const permission = isRecord(bundle['permission'])
    ? (bundle['permission'] as unknown as GovernanceSnapshot['policies']['permission'])
    : defaultPermissionPolicy(now)
  return {
    ...(bundle as unknown as GovernanceSnapshot['policies']),
    permission,
  }
}

/**
 * v1 → v2：`modelAllowlist`（组织级字符串白名单）改为模型目录 + 每模型可见性。
 *
 * 旧记录只有 `route`，没有可用的接入地址；迁移时保留 Provider 名称并标记为停用，
 * 由管理员补录地址与密钥后恢复。旧白名单开启时，名单内模型映射为“全员可见”，
 * 成员覆盖映射为“指定成员”，从而保持原有授权语义。
 */
function migrateV1(record: Record<string, unknown>, now: string): GovernanceSnapshot {
  const oldProviders = Array.isArray(record['providers']) ? (record['providers'] as Record<string, unknown>[]) : []
  const allowlist = isRecord(record['modelAllowlist']) ? record['modelAllowlist'] : {}
  const allowlistEnabled = allowlist['enabled'] === true
  const allowlistModels = Array.isArray(allowlist['models']) ? allowlist['models'].map(String) : []
  const overrides = isRecord(allowlist['memberOverrides']) ? allowlist['memberOverrides'] : {}

  const providers: ProviderRecord[] = []
  const models: ModelEntry[] = []
  for (const old of oldProviders) {
    if (typeof old['id'] !== 'string' || typeof old['name'] !== 'string') continue
    const providerId = old['id']
    providers.push({
      id: providerId,
      name: old['name'],
      vendor: 'openai-compatible',
      baseUrl: '',
      status: 'disabled',
      hasApiKey: old['vaultStatus'] === 'configured',
      apiKeyHint: null,
      apiKeyUpdatedAt: null,
      timeoutMs: 120_000,
      maxRetries: 1,
      health: old['health'] === 'ok' || old['health'] === 'degraded' ? old['health'] : 'unknown',
      lastCheckedAt: typeof old['lastCheckedAt'] === 'string' ? old['lastCheckedAt'] : null,
      lastError: 'schema v1 迁移：请重新录入接入地址与密钥',
      createdAt: now,
      updatedAt: now,
      origin: 'seed',
    })
    const modelIds = Array.isArray(old['models']) ? old['models'].map(String) : []
    for (const modelId of modelIds) {
      const memberIds: string[] = []
      for (const [memberId, list] of Object.entries(overrides)) {
        if (Array.isArray(list) && list.map(String).includes(modelId)) memberIds.push(memberId)
      }
      const allMembers = allowlistEnabled ? allowlistModels.includes(modelId) : true
      models.push({
        id: modelId,
        modelId,
        providerId,
        displayName: modelId,
        contextWindow: 65_536,
        maxOutputTokens: 8_192,
        defaultMaxTokens: 4_096,
        supportsTools: true,
        supportsReasoning: /reason/i.test(modelId),
        // 迁移来的旧条目没有能力声明：图片能力不猜，一律按不支持处理。
        supportsVision: false,
        visibility: { allMembers, memberIds: allMembers ? [] : memberIds, updatedAt: now },
        status: 'disabled',
        createdAt: now,
        updatedAt: now,
        origin: 'seed',
      })
    }
  }

  const { modelAllowlist: _dropped, ...rest } = record
  void _dropped
  return {
    ...(rest as unknown as GovernanceSnapshot),
    schemaVersion: 2,
    policies: normalizePolicies(rest['policies'], now),
    providers,
    models,
  }
}

function migrationAudit(at: string): AuditEvent {
  return {
    id: newId('aud'),
    at,
    actor: { id: 'system', name: 'system', role: 'system' },
    source: 'system',
    action: 'system.migrate',
    targetType: 'governance',
    targetId: 'schema-1-to-2',
    sessionId: null,
    result: 'success',
    evidence: 'strong',
    summary: '治理台账升级到 schema v2：Provider 与模型目录拆分，旧白名单转换为模型可见性',
    detail: { from: 1, to: 2, note: '旧 Provider 无接入地址，已标记停用待管理员补录' },
    requestId: null,
  }
}

function capabilitySyncAudit(at: string, added: readonly string[]): AuditEvent {
  return {
    id: newId('aud'),
    at,
    actor: { id: 'system', name: 'system', role: 'system' },
    source: 'system',
    action: 'system.capability_sync',
    targetType: 'governance',
    targetId: null,
    sessionId: null,
    result: 'success',
    evidence: 'strong',
    summary: `能力注册表补齐新版本内置能力：${added.join(', ')}`,
    detail: { added: [...added] },
    requestId: null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAuditEvent(value: unknown): value is AuditEvent {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record['id'] === 'string' && typeof record['action'] === 'string' && typeof record['at'] === 'string'
}
