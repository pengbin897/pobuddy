import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MysqlDatabase, type MysqlConfigInput } from '@pobuddy/mysql'
import { FileJournalBackend, CommitLineStore, MemoryBackend, MysqlJournalBackend, type StoreBackend } from '@pobuddy/session-store'
import type { SessionStore } from '@pobuddy/protocol'
import { DshKernelHost } from '@pobuddy/dsh-kernel'
import { handleClientRequest } from '@pobuddy/client-app'
import {
  GovernanceService,
  GovernanceStore,
  createSecretStore,
  handleAdminRequest,
  loadAdminAssets,
  sha256,
  type AdminHttpOptions,
} from '@pobuddy/governance'
import { AttachHub } from './attach.ts'
import { handleClientApi, type ClientHttpOptions } from './client-http.ts'
import { handleHttp } from './http.ts'
import { ControlPlane } from './runtime.ts'

export interface AdminConsoleOptions {
  readonly enabled?: boolean
  /** break-glass owner 令牌；设置后默认关闭开发令牌。 */
  readonly token?: string
  readonly devTokens?: boolean
  readonly dshVersion?: string
  /** 台账目录；省略时沿用 dataDir/admin，内存模式不落盘。 */
  readonly dataDir?: string
  /** 密钥存储主密钥（`POBUDDY_SECRET_KEY`）；缺失时退化为内存存储。 */
  readonly secretKey?: string
}

export interface ClientAppConfig {
  /** 默认关闭：生产镜像不暴露端侧入口，需显式开启。 */
  readonly enabled?: boolean
  /** 端侧展示的环境名（如“测试环境”）。 */
  readonly envLabel?: string
  /** 测试工作区目录；省略时使用系统临时目录。不下发端侧绝对路径。 */
  readonly workspace?: string
  readonly version?: string
}

export interface PlatformOptions {
  /** 持久化目录；省略时全部在内存（进程退出即丢）。 */
  readonly dataDir?: string
  /** 会话日志后端；默认按 dataDir 是否存在取 memory/file，显式指定 mysql 时走 MySQL。 */
  readonly sessionStore?: 'memory' | 'file' | 'mysql'
  /** MySQL 连接配置（会话日志与治理台账共用同一个连接池）。 */
  readonly mysql?: MysqlConfigInput
  readonly gatewayUrl: string
  readonly gatewayToken?: string
  readonly upstreamProvider?: string
  readonly port?: number
  readonly host?: string
  readonly backlogWindow?: number
  readonly maxActiveSessions?: number
  readonly leaseTtlMs?: number
  readonly logger?: (line: string) => void
  readonly admin?: AdminConsoleOptions
  readonly clientApp?: ClientAppConfig
}

export interface Platform {
  readonly url: string
  readonly port: number
  readonly attachUrl: string
  readonly adminUrl: string | null
  readonly appUrl: string | null
  readonly store: SessionStore
  readonly kernel: DshKernelHost
  readonly plane: ControlPlane
  readonly admin: GovernanceService | null
  close(): Promise<void>
}

/**
 * 组装并启动控制面：Session Store + Kernel Host + Control Plane API + Attach Hub。
 * 测试与生产（`pnpm dev:control`）走同一条装配路径，避免"测试能过、生产装配不同"。
 */
export async function startPlatform(options: PlatformOptions): Promise<Platform> {
  const log = options.logger ?? (() => undefined)
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), 'pobuddy-cp-')))
  const adminEnabled = options.admin?.enabled !== false
  const storeMode = options.sessionStore ?? (options.mysql === undefined ? (options.dataDir === undefined ? 'memory' : 'file') : 'mysql')
  // 配了 MySQL 就建池：会话日志与治理台账共用；只配了 MySQL 未要求 mysql 会话后端时，
  // 治理台账仍可走 MySQL，而会话日志保持 file/memory。
  const mysqlDatabase =
    storeMode === 'mysql' || (adminEnabled && options.mysql !== undefined)
      ? await MysqlDatabase.connect({
          ...(options.mysql ?? {}),
          logger: log,
        })
      : undefined
  const backend = await createSessionBackend(storeMode, mysqlDatabase, dataDir, log)
  const store = await CommitLineStore.open(backend)

  const adminDir =
    options.admin?.dataDir ?? (options.dataDir === undefined ? undefined : join(options.dataDir, 'admin'))
  const devTokens = options.admin?.devTokens ?? options.admin?.token === undefined

  // 前向引用：内核在治理服务构造前就要装配，模型上下文通过闭包在启动后解析。
  const adminRef: { current: GovernanceService | null } = { current: null }
  const kernel = new DshKernelHost({
    sessionRoot: join(dataDir, 'kernel-sessions'),
    gatewayUrl: options.gatewayUrl,
    ...(options.gatewayToken === undefined ? {} : { gatewayToken: options.gatewayToken }),
    ...(options.upstreamProvider === undefined ? {} : { upstreamProvider: options.upstreamProvider }),
    ...(options.maxActiveSessions === undefined ? {} : { maxActiveSessions: options.maxActiveSessions }),
    ...(adminEnabled
      ? { resolveModelContext: (model: string) => adminRef.current?.modelContext(model) }
      : {}),
    logger: log,
  })

  const governance = adminEnabled
    ? await GovernanceStore.open({
        ...(adminDir === undefined ? {} : { dir: adminDir }),
        ...(mysqlDatabase === undefined
          ? {}
          : { mysql: { database: mysqlDatabase, closePool: false, logger: log } }),
        ...(options.admin?.dshVersion === undefined ? {} : { dshVersion: options.admin.dshVersion }),
        devTokens,
        logger: log,
      })
    : null

  const plane = new ControlPlane({
    store,
    kernel,
    ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
    logger: log,
    readOnly: () => adminRef.current?.isReadOnly() === true,
    ...(adminEnabled
      ? {
          guard: {
            assertSessionCreate: async (input: {
              owner?: string
              model: string
              tools?: readonly string[]
              executionMode?: 'managed' | 'local'
            }) => {
              if (adminRef.current !== null) await adminRef.current.guard.assertSessionCreate(input)
            },
            assertSubmit: async (sessionId: string) => {
              if (adminRef.current !== null) await adminRef.current.guard.assertSubmit(sessionId)
            },
          },
        }
      : {}),
  })

  let admin: GovernanceService | null = null
  if (governance !== null) {
    const secrets = await createSecretStore({
      ...(adminDir === undefined ? {} : { dir: adminDir }),
      ...(options.admin?.secretKey === undefined ? {} : { secretKey: options.admin.secretKey }),
      logger: log,
    })
    admin = new GovernanceService({
      store: governance,
      sessions: {
        listSessions: () => store.listSessions(),
        readSummary: (sessionId) => store.readSummary(sessionId),
        readDocument: (sessionId) => store.readDocument(sessionId),
        readEntries: (sessionId, sinceSeq, limit) => store.readEntries(sessionId, sinceSeq, limit),
        scanPendingTasks: (sessionId) => store.scanPendingTasks(sessionId),
        currentLease: (sessionId) => store.currentLease(sessionId),
      },
      commands: {
        cancel: (sessionId) => plane.cancel(sessionId),
        archive: (sessionId) => plane.archiveSession(sessionId),
      },
      kernel: { activeCount: kernel.activeCount, maxActiveSessions: kernel.maxActiveSessions },
      gatewayUrl: options.gatewayUrl,
      devTokens,
      secrets,
      ...(options.admin?.token === undefined ? {} : { breakGlassTokenHash: sha256(options.admin.token) }),
      logger: log,
    })
    adminRef.current = admin
  }

  // 端侧测试形态依赖治理域（成员/只读/模型可见性）；管理台关闭时不挂载。
  let clientApi: ClientHttpOptions | null = null
  const appRequested = options.clientApp?.enabled === true
  if (appRequested && admin === null) {
    log('app.disabled reason=admin-console-disabled')
  } else if (appRequested && admin !== null) {
    const workspace = options.clientApp?.workspace ?? join(tmpdir(), 'pobuddy-client')
    await mkdir(workspace, { recursive: true })
    clientApi = {
      plane,
      store,
      governance: admin,
      workspace,
      envLabel: options.clientApp?.envLabel ?? '测试环境',
      version: options.clientApp?.version ?? options.admin?.dshVersion ?? '0.1.0',
      logger: log,
    }
  }

  const attach = new AttachHub({
    plane,
    store,
    live: plane.live,
    ...(options.backlogWindow === undefined ? {} : { backlogWindow: options.backlogWindow }),
    logger: log,
    readOnly: () => admin?.isReadOnly() === true,
    lease: (sessionId) => store.currentLease(sessionId),
    ...(clientApi === null
      ? {}
      : {
          strictIdentity: true,
          identity: { lookup: (memberId: string) => admin?.lookupMember(memberId) ?? null },
        }),
  })

  // 传函数而不是对象：每次请求按文件 mtime 失效，改完 ui/* 刷新页面即生效。
  const adminHttp: AdminHttpOptions | null =
    admin === null ? null : { service: admin, assets: loadAdminAssets, logger: log }

  const server: Server = createServer((req, res) => {
    void (async () => {
      // 端侧 API 读的是治理域快照（成员、可见性、只读）；多实例下先对齐最新版本。
      // 静态资源请求不查库，避免为每个 JS/CSS 付一次版本探测。
      if (clientApi !== null && (req.url ?? '').startsWith('/app/api')) await admin?.refresh()
      if (clientApi !== null && (await handleClientApi(req, res, clientApi))) return
      if (clientApi !== null && (await handleClientRequest(req, res))) return
      if (adminHttp !== null && (await handleAdminRequest(req, res, adminHttp))) return
      await handleHttp(req, res, {
        plane,
        store,
        ...(options.backlogWindow === undefined ? {} : { backlogWindow: options.backlogWindow }),
        logger: log,
        ...(admin === null
          ? {}
          : {
              models: { listFor: (memberId) => admin.listMemberModels(memberId) },
              internal: {
                ...(options.gatewayToken === undefined ? {} : { token: options.gatewayToken }),
                snapshot: () => admin.gatewayConfig(),
              },
            }),
      })
    })()
  })
  server.on('upgrade', (req, socket, head) => {
    if (!attach.handleUpgrade(req, socket, head)) socket.destroy()
  })

  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0

  // 冷启动恢复：扫描未终结任务，逐会话拉起内核（设计 §4.3）。
  const recovered = await plane.recover()
  log(`control-plane listening on http://${host}:${port} recovered=${recovered.resumed}`)

  return {
    url: `http://${host}:${port}`,
    port,
    attachUrl: `ws://${host}:${port}/attach`,
    adminUrl: admin === null ? null : `http://${host}:${port}/admin`,
    appUrl: clientApi === null ? null : `http://${host}:${port}/app`,
    store,
    kernel,
    plane,
    admin,
    async close() {
      await attach.close()
      await plane.close()
      await governance?.flushAudit()
      await governance?.close()
      await store.close()
      await mysqlDatabase?.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)))
      })
    },
  }
}

async function createSessionBackend(
  mode: 'memory' | 'file' | 'mysql',
  mysqlDatabase: MysqlDatabase | undefined,
  dataDir: string,
  log: (line: string) => void,
): Promise<StoreBackend> {
  if (mode === 'mysql') {
    if (mysqlDatabase === undefined) {
      throw new Error('POBUDDY_SESSION_STORE=mysql requires POBUDDY_MYSQL_* configuration')
    }
    return MysqlJournalBackend.open({ database: mysqlDatabase, logger: log })
  }
  if (mode === 'file') return new FileJournalBackend(join(dataDir, 'session-store.ndjson'))
  return new MemoryBackend()
}
