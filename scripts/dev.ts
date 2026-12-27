import { configFromEnv, createEchoTool, startPlatform, type Platform } from '@pobuddy/control-plane'
import {
  HttpCatalogSource,
  OpenAiCompatibleUpstream,
  TokenBucketRateLimiter,
  startModelGateway,
  type RunningGateway,
} from '@pobuddy/model-gateway'

/**
 * 一键开发启动：控制面 + 模型网关。
 *
 * 两个进程的职责边界不变（网关仍是唯一出模型口），只是为了本地开发省掉开两个终端：
 * 控制面先起，网关随后从它拉取模型目录；任一启动失败都会关掉已起的那一侧。
 * 需要单独调参时仍可用 `pnpm dev:control` / `pnpm dev:gateway`。
 */
const env = process.env
const log = (line: string): void => {
  process.stderr.write(`${line}\n`)
}

const assertPort = (value: number, name: string): number => {
  if (!Number.isInteger(value) || value <= 0 || value > 65_535) {
    throw new Error(`${name} must be a fixed port in 1..65535 so the gateway can reach the control plane`)
  }
  return value
}

const config = configFromEnv(env)
// 默认监听全部网卡（便于手机/另一台机器联调）；要收回回环显式设 POBUDDY_HOST=127.0.0.1。
const host = env['POBUDDY_HOST'] ?? '0.0.0.0'
// 0.0.0.0 / :: 只表示监听全部网卡；进程间互访固定走回环，免得把通配地址当目标。
const loopback = host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host
const controlPort = assertPort(config.port, 'PORT')
const gatewayPort = assertPort(Number(env['POBUDDY_GATEWAY_PORT'] ?? 8788), 'POBUDDY_GATEWAY_PORT')
if (controlPort === gatewayPort) {
  throw new Error(`control plane and model gateway cannot share port ${controlPort}; set POBUDDY_GATEWAY_PORT`)
}

const controlUrl = `http://${loopback}:${controlPort}`
const gatewayUrl = `http://${loopback}:${gatewayPort}`

let platform: Platform | undefined
let gateway: RunningGateway | undefined

const tools = config.toolNames
  .filter((name) => name === 'echo')
  .map(() => createEchoTool())

try {
  platform = await startPlatform({
    port: controlPort,
    host,
    gatewayUrl,
    ...(config.gatewayToken === undefined ? {} : { gatewayToken: config.gatewayToken }),
    ...(config.upstreamProvider === undefined ? {} : { upstreamProvider: config.upstreamProvider }),
    ...(config.dataDir === undefined ? {} : { dataDir: config.dataDir }),
    ...(config.sessionStore === undefined ? {} : { sessionStore: config.sessionStore }),
    ...(config.mysql === undefined ? {} : { mysql: config.mysql }),
    ...(tools.length === 0 ? {} : { tools }),
    ...(config.artifacts === undefined ? {} : { artifacts: config.artifacts }),
    ...(config.artifactDemo === true ? { artifactDemo: true } : {}),
    admin: config.admin,
    clientApp: config.app,
    logger: log,
  })

  gateway = await startModelGateway({
    catalog: new HttpCatalogSource({
      baseUrl: controlUrl,
      ...(config.gatewayToken === undefined ? {} : { token: config.gatewayToken }),
      refreshSeconds: Number(env['POBUDDY_GATEWAY_CONFIG_REFRESH'] ?? 10),
      maxStaleSeconds: Number(env['POBUDDY_GATEWAY_CONFIG_MAX_STALE'] ?? 300),
      logger: log,
    }),
    limiter: new TokenBucketRateLimiter({
      capacity: Number(env['POBUDDY_GATEWAY_BURST'] ?? 10),
      refillPerSecond: Number(env['POBUDDY_GATEWAY_RPS'] ?? 5),
    }),
    upstream: new OpenAiCompatibleUpstream(),
    port: gatewayPort,
    host,
    ...(config.gatewayToken === undefined ? {} : { bearerToken: config.gatewayToken }),
    logger: log,
  })

  const devTokens = config.admin.devTokens ?? config.admin.token === undefined
  const notes: string[] = []
  if (config.admin.secretKey === undefined) {
    notes.push('未设置 POBUDDY_SECRET_KEY：Provider 密钥只留在内存，重启即丢')
  }
  if (config.dataDir === undefined) {
    notes.push('未设置 POBUDDY_DATA_DIR：会话与治理台账只留在内存，重启即丢')
  }
  if (config.gatewayToken === undefined) {
    notes.push('未设置 GATEWAY_BEARER_TOKEN：网关不校验调用方令牌（仅适合本机开发）')
  }
  if (platform.appUrl !== null) {
    notes.push('端侧测试形态使用开发身份，只能在本机/受信内网使用')
  }
  if (host === '0.0.0.0' || host === '::' || host === '[::]') {
    notes.push('已监听全部网卡（POBUDDY_HOST=0.0.0.0）：管理台、端侧工作台与模型网关可从本机之外访问，请只在受信网络使用')
  }

  process.stdout.write(
    [
      `control-plane  ${controlUrl}`,
      `attach         ws://${loopback}:${controlPort}/attach`,
      `admin console  ${platform.adminUrl === null ? '(disabled)' : `${controlUrl}/admin`}`,
      `app (webui)    ${platform.appUrl === null ? '(disabled; set POBUDDY_APP_UI_ENABLED=1)' : `${controlUrl}/app`}`,
      `model-gateway  ${gatewayUrl}  (catalog ← ${controlUrl})`,
      '',
      ...(devTokens
        ? ['开发令牌：dev-owner-token / dev-admin-token / dev-member-token / dev-viewer-token', '']
        : []),
      ...(notes.length === 0 ? [] : ['注意：', ...notes.map((note) => `- ${note}`), '']),
      'Ctrl+C 退出（会同时关闭控制面与网关）',
      '',
    ].join('\n'),
  )

  await new Promise<void>((resolve) => {
    const onSignal = (signal: NodeJS.Signals): void => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      log(`dev: ${signal.toLowerCase()} → 正在关闭…`)
      resolve()
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  })
} finally {
  // 网关先停（不再接模型调用），再停控制面；一侧失败不影响另一侧收尾。
  for (const service of [gateway, platform]) {
    if (service === undefined) continue
    try {
      await service.close()
    } catch (error) {
      log(`dev: close failed: ${String(error)}`)
    }
  }
  log('dev: stopped')
}
