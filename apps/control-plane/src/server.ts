import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { FileArtifactStore, MemoryArtifactStore, type ArtifactStore } from '@pobuddy/artifact-store'
import { FileUploadStore, UploadService, type AttachmentLimits } from '@pobuddy/attachments'
import { FileWorkspaceStore, WorkspaceService } from '@pobuddy/workspaces'
import { MysqlDatabase, type MysqlConfigInput } from '@pobuddy/mysql'
import { FileJournalBackend, CommitLineStore, MemoryBackend, MysqlJournalBackend, type StoreBackend } from '@pobuddy/session-store'
import { type SessionId, type SessionStore, type PermissionMode } from '@pobuddy/protocol'
import { PobuddyError } from '@pobuddy/protocol'
import {
  DshKernelHost,
  McpToolExecHost,
  SkillToolExecHost,
  summarizeToolArgs,
  type KernelApprovalWait,
  type KernelToolAuthorization,
  type KernelToolDescriptor,
  type KernelToolResult,
  type KernelSkillPort,
  type McpRuntime,
} from '@pobuddy/dsh-kernel'
import { InProcessExecHost } from '@pobuddy/exec-host'
import { handleClientRequest } from '@pobuddy/client-app'
import {
  FileSkillContentStore,
  GovernanceService,
  GovernanceStore,
  MemorySkillContentStore,
  createSecretStore,
  handleAdminRequest,
  loadAdminAssets,
  sha256,
  type AdminHttpOptions,
} from '@pobuddy/governance'
import { AttachHub } from './attach.ts'
import { ArtifactTicketSigner } from './artifact-ticket.ts'
import { handleClientApi, type ClientHttpOptions } from './client-http.ts'
import { handleHttp } from './http.ts'
import { createArtifactDemoTool, toToolDescriptor, type PlatformTool } from './platform-tools.ts'
import { createOfficeSuite, FileSpecStore, MemorySpecStore } from './office/index.ts'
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
  /** 保存模型时用上游 GET /models 校验 modelId；默认开启。 */
  readonly validateModelIds?: boolean
}

export interface ClientAppConfig {
  /** 默认关闭：生产镜像不暴露端侧入口，需显式开启。 */
  readonly enabled?: boolean
  /** 端侧展示的环境名（如“测试环境”）。 */
  readonly envLabel?: string
  /** 工作区根（兼容旧配置）；默认 `<dataDir>/workspaces`。 */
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
  /**
   * 本部署登记的工具（G1）。默认空：没有工具可声明，行为与 M1 一致。
   * 工具必须同时在治理域能力注册表登记为 `trusted` 才会被路由执行（G2）。
   */
  readonly tools?: readonly PlatformTool[]
  /**
   * Artifact Store（O1–O4）。
   * 默认跟随 dataDir 落盘（`<dataDir>/artifacts`），无 dataDir 时内存。
   * 二进制只进产物库，不进治理台账与会话日志。
   */
  readonly artifacts?: {
    /** 注入既有存储（测试/嵌入方复用）；省略时按 dir / dataDir 新建。 */
    readonly store?: ArtifactStore
    readonly dir?: string
    readonly maxBytes?: number
    readonly retentionMs?: number
    /** 下载票据 HMAC 密钥；缺省读 `POBUDDY_SECRET_KEY`，再缺省进程内随机（重启后旧票据失效）。 */
    readonly ticketKey?: string
  }
  /** 登记产物链自检工具 `platform.artifact.demo`（POBUDDY_TOOLS=artifact-demo）。 */
  readonly artifactDemo?: boolean
  /**
   * Office 文档生成（O2–O4）。
   * 工具默认信任级别 `trusted`，仍需治理域能力注册表登记；未登记时按 G2 拒绝。
   */
  readonly office?: {
    readonly enabled?: boolean
    /** 只登记列出的 office.* 工具；省略时登记全部。 */
    readonly toolNames?: readonly string[]
    /** 主题白名单；缺省只允许 gov-blue。 */
    readonly themeWhitelist?: readonly string[]
    /** Spec 旁路存储目录（内部再建 specs/）；省略时跟随 dataDir，无 dataDir 则内存。 */
    readonly specDir?: string
    readonly compilerVersion?: string
    readonly concurrency?: number
    readonly queueLimit?: number
  }
  /**
   * MCP 连接器（M1–M5）。
   * `allowedCommands` 为 stdio 启动命令白名单；缺省读 `POBUDDY_MCP_ALLOWED_COMMANDS`，再缺省只允许 node。
   */
  readonly mcp?: {
    readonly allowedCommands?: readonly string[]
    readonly defaultToolCallTimeoutMs?: number
  }
  /**
   * 技能包（S1–S7）。
   * `allowScripts` 默认 false：没有容器沙箱时不接受可执行脚本类技能。
   */
  readonly skills?: {
    readonly allowScripts?: boolean
  }
  /** 工作区（设计 §4）：根目录与每成员数量上限。 */
  readonly workspaces?: {
    readonly root?: string
    readonly maxPerMember?: number
  }
  /** 附件（设计 §6）：根目录与限额；根跟随 dataDir 时落在 `/data/uploads`。 */
  readonly uploads?: {
    readonly root?: string
    readonly limits?: Partial<AttachmentLimits>
  }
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

  // 产物库：内容寻址、只存二进制；治理台账只留元数据快照，二者不混存。
  const artifactOptions = options.artifacts ?? {}
  const artifactDir = artifactOptions.dir ?? (options.dataDir === undefined ? undefined : join(options.dataDir, 'artifacts'))
  const artifactTuning = {
    ...(artifactOptions.maxBytes === undefined ? {} : { maxBytes: artifactOptions.maxBytes }),
    ...(artifactOptions.retentionMs === undefined ? {} : { retentionMs: artifactOptions.retentionMs }),
    logger: log,
  }
  const artifactStore: ArtifactStore =
    artifactOptions.store ??
    (artifactDir === undefined
      ? new MemoryArtifactStore(artifactTuning)
      : await FileArtifactStore.open({ ...artifactTuning, dir: artifactDir }))
  const artifactTickets = new ArtifactTicketSigner(
    artifactOptions.ticketKey ?? process.env['POBUDDY_SECRET_KEY'] ?? options.admin?.secretKey ?? randomBytes(32).toString('hex'),
  )

  const adminDir =
    options.admin?.dataDir ?? (options.dataDir === undefined ? undefined : join(options.dataDir, 'admin'))
  const devTokens = options.admin?.devTokens ?? options.admin?.token === undefined

  // 前向引用：内核在治理服务构造前就要装配，模型上下文 / MCP 工具 / 执行端通过闭包在启动后解析。
  const adminRef: { current: GovernanceService | null } = { current: null }
  // 附件服务同样晚于内核构造：图片解析走闭包，未启用端侧时保持 null。
  const uploadRef: { current: UploadService | null } = { current: null }
  const platformTools: PlatformTool[] = [...(options.tools ?? [])]
  let officeApi: ClientHttpOptions['office'] | undefined
  if (options.artifactDemo === true) platformTools.push(createArtifactDemoTool({ store: artifactStore }))
  if (options.office?.enabled === true) {
    const officeSpecDir =
      options.office.specDir ?? (options.dataDir === undefined ? undefined : join(options.dataDir, 'office'))
    const specStore =
      officeSpecDir === undefined ? new MemorySpecStore() : await FileSpecStore.open({ dir: officeSpecDir, logger: log })
    const allowed = options.office.toolNames === undefined ? undefined : new Set(options.office.toolNames)
    const suite = createOfficeSuite({
      store: artifactStore,
      specStore,
      ...(options.office.compilerVersion === undefined ? {} : { compilerVersion: options.office.compilerVersion }),
      ...(options.office.themeWhitelist === undefined ? {} : { themeWhitelist: options.office.themeWhitelist }),
      ...(options.office.concurrency === undefined ? {} : { concurrency: options.office.concurrency }),
      ...(options.office.queueLimit === undefined ? {} : { queueLimit: options.office.queueLimit }),
      logger: log,
      audit: {
        artifactCreate: (input) => adminRef.current?.recordArtifactCreate(input),
        renderFailed: (input) => adminRef.current?.recordOfficeRenderFailed(input),
        revise: (input) => adminRef.current?.recordOfficeRevise(input),
      },
      dlp: (text) => adminRef.current?.testDlp(text, 'tool-output') ?? { blocked: false, matches: [] },
      retentionMs: () => adminRef.current?.artifactRetentionMs(),
    })
    const allowedTools = suite.tools.filter((tool) => allowed === undefined || allowed.has(tool.name))
    for (const tool of allowedTools) platformTools.push(tool)
    officeApi = {
      toolNames: allowedTools.map((tool) => tool.name),
      preview: (input) => suite.service.preview(input),
    }
  }
  const execHost =
    platformTools.length === 0
      ? undefined
      : new InProcessExecHost({
          handlers: Object.fromEntries(platformTools.map((tool) => [tool.name, tool.execute])),
        })
  // MCP 工具与平台工具共用同一条 PEP/审批/审计链，但执行端不同（连接池 vs 进程内 handler）。
  const mcpRef: { current: McpRuntime | undefined } = { current: undefined }
  const resolveMcpRuntime = async (): Promise<McpRuntime> => {
    if (mcpRef.current === undefined) mcpRef.current = await kernel.mcp()
    return mcpRef.current
  }
  let mcpExecHost: McpToolExecHost | undefined
  // 技能目录端口（S2）：内核 provider 与执行端共用同一份「本会话可见」判定。
  const skillPort: KernelSkillPort = {
    catalog: async ({ sessionId }) => {
      const admin = adminRef.current
      if (admin === null) return []
      return (await admin.sessionSkillCatalog(sessionId)).map((entry) => ({
        resourceId: entry.resourceId,
        name: entry.name,
        description: entry.description,
        whenToUse: entry.whenToUse,
        version: entry.version,
        checksum: entry.checksum,
      }))
    },
    load: async ({ sessionId, name }) => {
      const admin = adminRef.current
      if (admin === null) throw new PobuddyError('SKILL_NOT_FOUND', '治理域未启用，技能不可用')
      const content = await admin.loadSessionSkill(sessionId, name)
      return {
        resourceId: content.resourceId,
        name: content.name,
        description: content.description,
        whenToUse: content.whenToUse,
        version: content.version,
        checksum: content.checksum,
        body: content.body,
        files: content.files.map((file) => ({ path: file.path, size: file.size })),
      }
    },
  }
  // 技能加载执行端：正文读取、完整性与统计都由治理域完成，这里只做适配。
  const skillExecHost = new SkillToolExecHost({ port: skillPort, logger: log })
  const toolCatalog = {
    has: (name: string): boolean =>
      name === 'skill' ||
      platformTools.some((tool) => tool.name === name) ||
      adminRef.current?.isConnectorTool(name) === true,
    /** 管理端专家表单的工具候选：平台工具 + 已登记连接器工具 + skill。 */
    names: (): readonly string[] => [
      ...new Set([
        ...platformTools.map((tool) => tool.name),
        ...(adminRef.current?.connectorToolCatalog().map((tool) => tool.name) ?? []),
        'skill',
      ]),
    ],
  }
  const kernel = new DshKernelHost({
    sessionRoot: join(dataDir, 'kernel-sessions'),
    gatewayUrl: options.gatewayUrl,
    ...(options.gatewayToken === undefined ? {} : { gatewayToken: options.gatewayToken }),
    ...(options.upstreamProvider === undefined ? {} : { upstreamProvider: options.upstreamProvider }),
    ...(options.maxActiveSessions === undefined ? {} : { maxActiveSessions: options.maxActiveSessions }),
    ...(adminEnabled
      ? { resolveModelContext: (model: string) => adminRef.current?.modelContext(model) }
      : {}),
    // 图片能力按当前模型目录判定：没有声明视觉能力的模型，图片在请求构建期
    // 投影成占位文本，而不是假装看过。
    acceptsImage: (model: string) => adminRef.current?.modelSupportsVision(model) === true,
    readImage: async (ref: { attachmentId: string }, _model: string) => {
      const uploads = uploadRef.current
      if (uploads === null) return null
      const image = await uploads.resolveRequestImage(ref.attachmentId)
      if (image === null) return null
      return {
        mediaType: image.mime,
        data: image.data.toString('base64'),
        width: image.width,
        height: image.height,
      }
    },
    ...(adminEnabled
      ? {
          toolProvider: async ({ sessionId }: { sessionId: SessionId }): Promise<readonly KernelToolDescriptor[]> => {
            const descriptors: KernelToolDescriptor[] = platformTools.map(toToolDescriptor)
            const admin = adminRef.current
            if (admin === null) return descriptors
            for (const tool of admin.connectorToolCatalog()) {
              descriptors.push({
                name: tool.name,
                description: tool.description,
                trust: 'trusted' as const,
                parameters: tool.parameters,
              })
            }
            // 技能清单按会话解析（S3）：未挂载的会话根本看不到 `skill` 工具。
            const skill = await admin.skillToolDescriptor(sessionId)
            if (skill !== undefined) {
              descriptors.push({
                name: skill.name,
                description: skill.description,
                trust: 'trusted' as const,
                parameters: skill.parameters,
              })
            }
            return descriptors
          },
          resolveToolRoute: async ({ sessionId, tool }: { sessionId: SessionId; tool: string }) => {
            const admin = adminRef.current
            if (admin === null) return undefined
            let mode: 'managed' | 'local' = 'managed'
            try {
              mode = (await store.readDocument(sessionId)).executionMode
            } catch {
              return undefined
            }
            const route = await admin.toolRoute({ sessionId, tool, mode })
            if (!route.allowed) return { allowed: false as const, code: route.code, reason: route.reason }
            if (route.placement !== 'in-process') {
              return { allowed: false as const, code: 'EXEC_UNAVAILABLE', reason: '放置结果没有可用执行端' }
            }
            if (tool === 'skill') return { allowed: true as const, host: skillExecHost }
            if (admin.isConnectorTool(tool)) {
              if (mcpExecHost === undefined) {
                return { allowed: false as const, code: 'EXEC_UNAVAILABLE', reason: 'MCP 执行端未装配' }
              }
              return { allowed: true as const, host: mcpExecHost }
            }
            if (execHost === undefined) {
              return { allowed: false as const, code: 'EXEC_UNAVAILABLE', reason: '没有匹配的进程内执行端' }
            }
            return { allowed: true as const, host: execHost }
          },
          toolPolicy: {
            authorize: async (input: KernelToolAuthorization) => {
              const admin = adminRef.current
              if (admin === null) {
                return { decision: 'deny' as const, code: 'ADMIN_DISABLED', reason: '治理域未启用，工具调用不可用' }
              }
              return admin.authorizeToolCall({
                sessionId: input.sessionId,
                callId: input.callId,
                tool: input.tool,
                trustLevel: input.trust,
                placement: input.placement,
                paramsSummary: summarizeToolArgs(input.args),
                args: input.args,
              })
            },
            // 审批挂起（G3a）：真正 suspend 当前 turn，人工决策后恢复同一个调用。
            awaitDecision: async (input: KernelApprovalWait) => {
              const admin = adminRef.current
              if (admin === null) return 'unavailable' as const
              const result = await admin.waitApprovalDecision({
                approvalId: input.approvalId,
                ...(input.signal === undefined ? {} : { signal: input.signal }),
              })
              return result.outcome
            },
            record: async (input: KernelToolResult) => {
              const admin = adminRef.current
              if (admin === null) return
              await admin.recordToolResult({
                sessionId: input.sessionId,
                callId: input.callId,
                tool: input.tool,
                ok: input.ok,
                summary: input.summary,
                paramsSummary: input.paramsSummary,
                ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
                durationMs: input.durationMs,
              })
            },
          },
        }
      : {}),
    ...(adminEnabled ? { skillPort } : {}),
    logger: log,
  })

  // MCP 执行端：治理域签发/消费工具级短期令牌，调用转发到内核连接池。
  mcpExecHost = new McpToolExecHost({
    resolve: (tool) => {
      const entry = adminRef.current?.connectorToolCatalog().find((item) => item.name === tool)
      return entry === undefined ? undefined : { connectorId: entry.connectorId }
    },
    call: async ({ connectorId, tool, args, signal }) => {
      const runtime = await resolveMcpRuntime()
      return runtime.invoke(connectorId, tool, args, signal)
    },
    issueToken: (input) => adminRef.current?.issueConnectorToolToken(input),
    consumeToken: (tokenId, input) => adminRef.current?.consumeConnectorToolToken(tokenId, input) ?? false,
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
    ...(toolCatalog === undefined ? {} : { toolCatalog }),
    ...(adminEnabled
      ? {
          guard: {
            assertSessionCreate: async (input: {
              owner?: string
              model: string
              tools?: readonly string[]
              executionMode?: 'managed' | 'local'
              permissionMode?: PermissionMode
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
    // stdio 命令白名单：显式配置 > 环境变量 > 只允许 node（MCP 生态默认启动器）。
    const allowedCommands = new Set(
      (options.mcp?.allowedCommands ?? (process.env['POBUDDY_MCP_ALLOWED_COMMANDS'] ?? 'node').split(','))
        .map((item) => basename(item.trim()))
        .filter((item) => item.length > 0),
    )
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
        declareTool: (sessionId, tool) => plane.declareTool(sessionId, tool),
      },
      kernel: { activeCount: kernel.activeCount, maxActiveSessions: kernel.maxActiveSessions },
      gatewayUrl: options.gatewayUrl,
      ...(options.gatewayToken === undefined ? {} : { gatewayToken: options.gatewayToken }),
      ...(options.upstreamProvider === undefined ? {} : { upstreamProvider: options.upstreamProvider }),
      devTokens,
      secrets,
      validateModelIds: options.admin?.validateModelIds ?? true,
      // 专家绑定校验（E7）：发布时要求绑定工具真实存在于部署目录。
      toolCatalog,
      // 管理台产物页读取 Store 实况与最近产物，清理动作同步回收对象（O4）。
      artifactStore: {
        stats: () => artifactStore.stats(),
        purgeExpired: () => artifactStore.purgeExpired(),
        list: (limit: number) => artifactStore.list(limit),
      },
      // MCP 端口：治理域只依赖接口，真实连接由内核连接池执行。
      mcp: {
        probe: async (spec) => (await resolveMcpRuntime()).probe(spec),
        connect: async (spec) => (await resolveMcpRuntime()).connect(spec),
        disconnect: async (connectorId) => {
          if (mcpRef.current === undefined) return
          await mcpRef.current.disconnect(connectorId)
        },
        status: (connectorId) => mcpRef.current?.status(connectorId) ?? 'disconnected',
      },
      isMcpCommandAllowed: (command) => allowedCommands.has(basename(command)) || command === process.execPath,
      // 技能内容存储（S1）：与管理台账同目录，按内容寻址；无 dataDir 时退化内存。
      skillContent:
        adminDir === undefined
          ? new MemorySkillContentStore()
          : new FileSkillContentStore({ dir: join(adminDir, 'skills'), logger: log }),
      ...(options.skills?.allowScripts === undefined ? {} : { allowSkillScripts: options.skills.allowScripts }),
      // 挂载/升级后需要重新激活内核：下一次请求才会带上新的技能目录（S3）。
      onSessionsInvalidated: (sessionIds) => {
        for (const sessionId of sessionIds) {
          void kernel.evict(sessionId as SessionId).catch((error: unknown) => {
            log(`skill.invalidate_failed session=${sessionId} ${error instanceof Error ? error.message : String(error)}`)
          })
        }
      },
      ...(options.admin?.token === undefined ? {} : { breakGlassTokenHash: sha256(options.admin.token) }),
      logger: log,
    })
    adminRef.current = admin
    // 保留期只有一个事实来源：治理策略在启动时下发到 Store，之后 Office 生成时再按策略覆盖。
    artifactStore.setDefaultRetention?.(admin.artifactRetentionMs())
    // 内置演示技能写入内容存储；失败只记录日志，不阻塞启动。
    await admin.bootstrapSkills()
  }

  // 端侧测试形态依赖治理域（成员/只读/模型可见性）；管理台关闭时不挂载。
  let clientApi: ClientHttpOptions | null = null
  let workspaceService: WorkspaceService | undefined
  let uploadService: UploadService | undefined
  const appRequested = options.clientApp?.enabled === true
  if (appRequested && admin === null) {
    log('app.disabled reason=admin-console-disabled')
  } else if (appRequested && admin !== null) {
    const workspaceRoot =
      options.workspaces?.root ?? options.clientApp?.workspace ?? join(dataDir, 'workspaces')
    const workspaceStore = await FileWorkspaceStore.open({ dir: join(dataDir, 'workspace-registry'), logger: log })
    workspaceService = new WorkspaceService({
      store: workspaceStore,
      root: workspaceRoot,
      ...(options.workspaces?.maxPerMember === undefined ? {} : { maxPerMember: options.workspaces.maxPerMember }),
      logger: log,
    })
    const uploadRoot = options.uploads?.root ?? join(dataDir, 'uploads', 'v1')
    const uploadStore = await FileUploadStore.open({ dir: join(dataDir, 'upload-registry'), logger: log })
    uploadService = new UploadService({
      store: uploadStore,
      root: uploadRoot,
      ...(options.uploads?.limits === undefined ? {} : { limits: options.uploads.limits }),
      logger: log,
    })
    await uploadService.init()
    uploadRef.current = uploadService
    // staged 超期回收在启动时跑一遍；进程内不生成长驻定时器，避免测试泄漏。
    await uploadService.sweepStaged().catch((error: unknown) => {
      log(`upload.sweep_failed ${error instanceof Error ? error.message : String(error)}`)
    })
    clientApi = {
      plane,
      store,
      governance: admin,
      workspace: workspaceRoot,
      workspaces: workspaceService,
      uploads: uploadService,
      envLabel: options.clientApp?.envLabel ?? '测试环境',
      version: options.clientApp?.version ?? options.admin?.dshVersion ?? '0.1.0',
      artifacts: { store: artifactStore, tickets: artifactTickets },
      ...(officeApi === undefined ? {} : { office: officeApi }),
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
          ...(uploadService === undefined ? {} : { uploads: uploadService }),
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
      await uploadService?.close()
      await workspaceService?.close()
      await governance?.flushAudit()
      await governance?.close()
      await artifactStore.close()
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
