export * from './runtime.ts'
export * from './live.ts'
export * from './http.ts'
export * from './attach.ts'
export * from './client-http.ts'
export * from './platform-tools.ts'
export * from './server.ts'

import { mysqlConfigFromEnv, type MysqlConfigInput } from '@pobuddy/mysql'
import type { AttachmentLimits } from '@pobuddy/attachments'
import { createEchoTool } from './platform-tools.ts'
import { OFFICE_TOOL_NAMES } from './office/index.ts'
import { startPlatform, type AdminConsoleOptions, type ClientAppConfig, type Platform } from './server.ts'

export type SessionStoreMode = 'memory' | 'file' | 'mysql'

export interface ControlPlaneEnvConfig {
  readonly port: number
  /** 监听地址；默认全部网卡，收回回环用 POBUDDY_HOST=127.0.0.1。 */
  readonly host: string
  readonly gatewayUrl: string
  readonly gatewayToken?: string
  readonly upstreamProvider?: string
  readonly dataDir?: string
  readonly sessionStore?: SessionStoreMode
  readonly mysql?: MysqlConfigInput
  readonly admin: AdminConsoleOptions
  readonly app: ClientAppConfig
  /** 技能包选项（POBUDDY_SKILL_ALLOW_SCRIPTS）；默认拒绝包内脚本。 */
  readonly skills?: { readonly allowScripts?: boolean }
  /** 产物链自检工具（POBUDDY_TOOLS=artifact-demo）。 */
  readonly artifactDemo?: boolean
  /** 产物库选项；票据密钥来自 POBUDDY_SECRET_KEY。 */
  readonly artifacts?: { readonly ticketKey?: string }
  /** Office 文档套件（POBUDDY_TOOLS=office 或 office.*）。 */
  readonly office?: { readonly enabled: true; readonly toolNames?: readonly string[] }
  /** 启用的内置工具名（POBUDDY_TOOLS，逗号分隔）；默认空。 */
  readonly toolNames: readonly string[]
  /** 工作区根（POBUDDY_WORKSPACE_ROOT）；默认 `<dataDir>/workspaces`。 */
  readonly workspaceRoot?: string
  /** 附件根与限额（POBUDDY_UPLOAD_*）。 */
  readonly uploadRoot?: string
  readonly uploadLimits?: Partial<AttachmentLimits>
}

function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes'
}

function envInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined
}

function sessionStoreMode(value: string | undefined): SessionStoreMode | undefined {
  if (value === undefined || value.trim().length === 0) return undefined
  if (value === 'memory' || value === 'file' || value === 'mysql') return value
  throw new Error(`POBUDDY_SESSION_STORE must be one of memory|file|mysql, received "${value}"`)
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ControlPlaneEnvConfig {
  const adminToken = env['POBUDDY_ADMIN_TOKEN']
  const adminEnabled = envFlag(env['POBUDDY_ADMIN_ENABLED'])
  const adminDevTokens = envFlag(env['POBUDDY_ADMIN_DEV_TOKENS'])
  const appEnabled = envFlag(env['POBUDDY_APP_UI_ENABLED'])
  const allowSkillScripts = envFlag(env['POBUDDY_SKILL_ALLOW_SCRIPTS'])
  const mode = sessionStoreMode(env['POBUDDY_SESSION_STORE'])
  const mysql = mysqlConfigFromEnv(env)
  const toolNames = (env['POBUDDY_TOOLS'] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
  for (const name of toolNames) {
    if (
      name !== 'echo' &&
      name !== 'artifact-demo' &&
      name !== 'office' &&
      !(OFFICE_TOOL_NAMES as readonly string[]).includes(name)
    ) {
      throw new Error(
        `POBUDDY_TOOLS contains unknown tool "${name}" (supported: echo, artifact-demo, office, ${OFFICE_TOOL_NAMES.join(', ')})`,
      )
    }
  }
  const officeNames = toolNames.filter((name) => name === 'office' || name.startsWith('office.'))
  const office =
    officeNames.length === 0
      ? undefined
      : {
          enabled: true as const,
          ...(officeNames.includes('office') || officeNames.length === OFFICE_TOOL_NAMES.length
            ? {}
            : { toolNames: officeNames }),
        }
  const workspaceRoot = env['POBUDDY_WORKSPACE_ROOT'] ?? env['POBUDDY_APP_WORKSPACE']
  const uploadRoot = env['POBUDDY_UPLOAD_ROOT']
  const uploadLimits: Partial<AttachmentLimits> = {
    ...(envInt(env['POBUDDY_UPLOAD_MAX_BYTES']) === undefined
      ? {}
      : { maxFileBytes: envInt(env['POBUDDY_UPLOAD_MAX_BYTES']) as number }),
    ...(envInt(env['POBUDDY_UPLOAD_MAX_MESSAGE_BYTES']) === undefined
      ? {}
      : { maxMessageBytes: envInt(env['POBUDDY_UPLOAD_MAX_MESSAGE_BYTES']) as number }),
    ...(envInt(env['POBUDDY_UPLOAD_MEMBER_QUOTA_BYTES']) === undefined
      ? {}
      : { memberQuotaBytes: envInt(env['POBUDDY_UPLOAD_MEMBER_QUOTA_BYTES']) as number }),
  }
  return {
    port: Number(env['PORT'] ?? 8787),
    host: env['POBUDDY_HOST'] ?? '0.0.0.0',
    gatewayUrl: env['POBUDDY_GATEWAY_URL'] ?? 'http://127.0.0.1:8788',
    ...(env['GATEWAY_BEARER_TOKEN'] === undefined ? {} : { gatewayToken: env['GATEWAY_BEARER_TOKEN'] }),
    ...(env['POBUDDY_UPSTREAM_PROVIDER'] === undefined
      ? {}
      : { upstreamProvider: env['POBUDDY_UPSTREAM_PROVIDER'] }),
    ...(env['POBUDDY_DATA_DIR'] === undefined ? {} : { dataDir: env['POBUDDY_DATA_DIR'] }),
    ...(mode === undefined ? {} : { sessionStore: mode }),
    ...(mysql === undefined ? {} : { mysql }),
    admin: {
      ...(adminEnabled === undefined ? {} : { enabled: adminEnabled }),
      ...(adminToken === undefined ? {} : { token: adminToken }),
      // 配置了 break-glass 令牌时默认关闭开发演示令牌；显式开关优先。
      ...(adminDevTokens === undefined ? {} : { devTokens: adminDevTokens }),
      ...(env['POBUDDY_DSH_VERSION'] === undefined ? {} : { dshVersion: env['POBUDDY_DSH_VERSION'] }),
      ...(env['POBUDDY_ADMIN_DATA_DIR'] === undefined ? {} : { dataDir: env['POBUDDY_ADMIN_DATA_DIR'] }),
      ...(env['POBUDDY_SECRET_KEY'] === undefined ? {} : { secretKey: env['POBUDDY_SECRET_KEY'] }),
    },
    app: {
      // 默认关闭：端侧入口需显式开启，避免生产镜像意外暴露测试形态。
      enabled: appEnabled === true,
      ...(env['POBUDDY_APP_ENV_LABEL'] === undefined ? {} : { envLabel: env['POBUDDY_APP_ENV_LABEL'] }),
      ...(env['POBUDDY_APP_WORKSPACE'] === undefined ? {} : { workspace: env['POBUDDY_APP_WORKSPACE'] }),
      ...(env['POBUDDY_APP_VERSION'] === undefined ? {} : { version: env['POBUDDY_APP_VERSION'] }),
    },
    ...(allowSkillScripts === undefined ? {} : { skills: { allowScripts: allowSkillScripts } }),
    ...(toolNames.includes('artifact-demo') ? { artifactDemo: true } : {}),
    ...(office === undefined ? {} : { office }),
    ...(env['POBUDDY_SECRET_KEY'] === undefined ? {} : { artifacts: { ticketKey: env['POBUDDY_SECRET_KEY'] } }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(uploadRoot === undefined ? {} : { uploadRoot }),
    ...(uploadLimits === undefined ? {} : { uploadLimits }),
    toolNames,
  }
}

/** 独立进程启动（`pnpm dev:control`）。 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<Platform> {
  const config = configFromEnv(env)
  const tools = config.toolNames
    .filter((name) => name === 'echo')
    .map(() => createEchoTool())
  const platform = await startPlatform({
    port: config.port,
    host: config.host,
    gatewayUrl: config.gatewayUrl,
    ...(config.gatewayToken === undefined ? {} : { gatewayToken: config.gatewayToken }),
    ...(config.upstreamProvider === undefined ? {} : { upstreamProvider: config.upstreamProvider }),
    ...(config.dataDir === undefined ? {} : { dataDir: config.dataDir }),
    ...(config.sessionStore === undefined ? {} : { sessionStore: config.sessionStore }),
    ...(config.mysql === undefined ? {} : { mysql: config.mysql }),
    ...(tools.length === 0 ? {} : { tools }),
    ...(config.artifacts === undefined ? {} : { artifacts: config.artifacts }),
    ...(config.artifactDemo === true ? { artifactDemo: true } : {}),
    ...(config.office === undefined ? {} : { office: config.office }),
    admin: config.admin,
    clientApp: config.app,
    ...(config.skills === undefined ? {} : { skills: config.skills }),
    ...(config.workspaceRoot === undefined ? {} : { workspaces: { root: config.workspaceRoot } }),
    ...(config.uploadRoot === undefined && config.uploadLimits === undefined
      ? {}
      : {
          uploads: {
            ...(config.uploadRoot === undefined ? {} : { root: config.uploadRoot }),
            ...(config.uploadLimits === undefined ? {} : { limits: config.uploadLimits }),
          },
        }),
    logger: (line) => process.stderr.write(`${line}\n`),
  })
  const wildcard = config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]'
  const displayHost = wildcard ? '127.0.0.1' : config.host
  process.stderr.write(
    `control-plane listening on ${config.host}:${platform.port} (local http://${displayHost}:${platform.port}, attach ws://${displayHost}:${platform.port}/attach)\n`,
  )
  if (platform.adminUrl !== null) {
    process.stderr.write(`admin console: http://${displayHost}:${platform.port}/admin\n`)
  }
  if (platform.appUrl !== null) {
    process.stderr.write(`app (webui, dev identity): http://${displayHost}:${platform.port}/app\n`)
  }
  installShutdown(platform)
  return platform
}

/** 容器编排（SIGTERM）与 Ctrl+C 都走优雅关闭：停接请求、收尾写权、释放 MySQL 连接。 */
function installShutdown(platform: Platform): void {
  let closing = false
  const shutdown = (signal: string): void => {
    if (closing) return
    closing = true
    process.stderr.write(`control-plane: ${signal.toLowerCase()} → shutting down\n`)
    const hardStop = setTimeout(() => process.exit(1), 25_000)
    hardStop.unref?.()
    void platform
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        process.stderr.write(`control-plane: close failed: ${String(error)}\n`)
        process.exit(1)
      })
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

const invokedDirectly = process.argv[1] !== undefined && /control-plane\/src\/index\.ts$/.test(process.argv[1])
if (invokedDirectly) {
  await main()
}
