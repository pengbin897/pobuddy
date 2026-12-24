export * from './catalog.ts'
export * from './credentials.ts'
export * from './rate-limit.ts'
export * from './tokens.ts'
export * from './upstream.ts'
export * from './server.ts'

import { HttpCatalogSource } from './catalog.ts'
import { TokenBucketRateLimiter } from './rate-limit.ts'
import { OpenAiCompatibleUpstream } from './upstream.ts'
import { startModelGateway, type RunningGateway } from './server.ts'

export interface GatewayConfig {
  readonly port: number
  /** 监听地址；默认全部网卡，收回回环用 POBUDDY_HOST=127.0.0.1。 */
  readonly host: string
  /** 控制面基址：模型目录与密钥都从这里拉取。 */
  readonly controlPlaneUrl: string
  readonly bearerToken?: string
  readonly configRefreshSeconds: number
  readonly maxStaleSeconds: number
  readonly requestsPerSecond: number
  readonly burst: number
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  return {
    // 一键启动（pnpm dev）时 POBUDDY_GATEWAY_PORT 优先，避免与控制面的 PORT 抢同一个变量。
    port: Number(env['POBUDDY_GATEWAY_PORT'] ?? env['PORT'] ?? 8788),
    host: env['POBUDDY_HOST'] ?? '0.0.0.0',
    controlPlaneUrl: env['POBUDDY_CONTROL_PLANE_URL'] ?? 'http://127.0.0.1:8787',
    ...(env['GATEWAY_BEARER_TOKEN'] === undefined ? {} : { bearerToken: env['GATEWAY_BEARER_TOKEN'] }),
    configRefreshSeconds: Number(env['POBUDDY_GATEWAY_CONFIG_REFRESH'] ?? 10),
    maxStaleSeconds: Number(env['POBUDDY_GATEWAY_CONFIG_MAX_STALE'] ?? 300),
    requestsPerSecond: Number(env['POBUDDY_GATEWAY_RPS'] ?? 5),
    burst: Number(env['POBUDDY_GATEWAY_BURST'] ?? 10),
  }
}

/** 独立进程启动（`pnpm dev:gateway`）。 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<RunningGateway> {
  const config = configFromEnv(env)
  const gateway = await startModelGateway({
    catalog: new HttpCatalogSource({
      baseUrl: config.controlPlaneUrl,
      ...(config.bearerToken === undefined ? {} : { token: config.bearerToken }),
      refreshSeconds: config.configRefreshSeconds,
      maxStaleSeconds: config.maxStaleSeconds,
      logger: (line) => process.stderr.write(`${line}\n`),
    }),
    limiter: new TokenBucketRateLimiter({ capacity: config.burst, refillPerSecond: config.requestsPerSecond }),
    upstream: new OpenAiCompatibleUpstream(),
    port: config.port,
    host: config.host,
    ...(config.bearerToken === undefined ? {} : { bearerToken: config.bearerToken }),
    logger: (line) => process.stderr.write(`${line}\n`),
  })
  const wildcard = config.host === '0.0.0.0' || config.host === '::' || config.host === '[::]'
  const displayHost = wildcard ? '127.0.0.1' : config.host
  process.stderr.write(
    `model-gateway listening on ${config.host}:${gateway.port} (local http://${displayHost}:${gateway.port}, catalog from ${config.controlPlaneUrl}, maxStale=${config.maxStaleSeconds}s)\n`,
  )
  installShutdown(gateway)
  return gateway
}

function installShutdown(gateway: RunningGateway): void {
  let closing = false
  const shutdown = (signal: string): void => {
    if (closing) return
    closing = true
    process.stderr.write(`model-gateway: ${signal.toLowerCase()} → shutting down\n`)
    void gateway
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        process.stderr.write(`model-gateway: close failed: ${String(error)}\n`)
        process.exit(1)
      })
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
}

const invokedDirectly = process.argv[1] !== undefined && /model-gateway\/src\/index\.ts$/.test(process.argv[1])
if (invokedDirectly) {
  await main()
}
