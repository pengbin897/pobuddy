import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { encodeGatewayChunk, toErrorShape, type GatewayChunk, type GatewayRequest } from '@pobuddy/protocol'
import type { CatalogSource, GatewayModelRoute, LoadedCatalog } from './catalog.ts'
import type { CredentialStore } from './credentials.ts'
import type { TokenBucketRateLimiter } from './rate-limit.ts'
import { clampMaxOutputTokens, estimateInputTokens } from './tokens.ts'
import { sanitizeLogText, type Upstream } from './upstream.ts'

export interface GatewayServerOptions {
  /** 模型目录来源：生产为控制面拉取，测试为静态目录。 */
  readonly catalog: CatalogSource
  /** 兼容位：目录未携带密钥时按 providerId 回落到环境变量密钥。 */
  readonly credentials?: CredentialStore
  readonly limiter: TokenBucketRateLimiter
  readonly upstream: Upstream
  /** 控制面到网关的共享令牌；未设置表示不做本层鉴权（仅测试用）。 */
  readonly bearerToken?: string
  /** 监听端口；省略时绑定随机端口（测试用）。 */
  readonly port?: number
  readonly host?: string
  readonly logger?: (line: string) => void
}

export interface RunningGateway {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

interface ModelError {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly detail?: unknown
}

/**
 * 模型网关（设计 §3.2 / 任务 1.4，管理端 §6）。
 *
 * - 唯一出模型口：Provider 凭证只在本进程内使用，内核与执行端拿不到；
 * - 只认模型 ID：Provider、接入地址、密钥全部来自控制面下发的目录快照；
 * - 上下文与输出硬约束在这里执行：超限 422、`max_tokens` 截断，不静默放行；
 * - 取消传播：客户端断开 → 本请求 abort → 上游 fetch abort；
 * - 用户级速率限制：超限返回 `GATEWAY_RATE_LIMITED` 错误帧。
 */
export async function startModelGateway(options: GatewayServerOptions): Promise<RunningGateway> {
  const server = createServer((req, res) => {
    void handle(req, res, options)
  })

  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0

  return {
    url: `http://${host}:${port}`,
    port,
    async close() {
      await closeServer(server)
    },
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, options: GatewayServerOptions): Promise<void> {
  const log = options.logger ?? (() => undefined)
  if (req.method === 'GET' && req.url === '/healthz') {
    try {
      const loaded = await options.catalog.load()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          catalog: {
            source: options.catalog.kind,
            detail: options.catalog.describe(),
            etag: loaded.snapshot.etag,
            models: loaded.snapshot.models.length,
            stale: loaded.stale,
            ageSeconds: loaded.ageSeconds,
          },
        }),
      )
    } catch (error) {
      const shape = toErrorShape(error)
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: shape }))
    }
    return
  }
  if (req.method !== 'POST' || req.url !== '/v1/stream') {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
    return
  }

  if (options.bearerToken !== undefined) {
    const header = req.headers.authorization ?? ''
    if (header !== `Bearer ${options.bearerToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
  }

  let request: GatewayRequest
  try {
    request = (await readJson(req)) as GatewayRequest
  } catch (error) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify(toErrorShape(error)))
    return
  }
  if (typeof request.model !== 'string' || !Array.isArray(request.messages)) {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 'BAD_REQUEST', message: 'model/messages are required', retryable: false }))
    return
  }

  const subject = String(request.userId ?? 'anonymous')
  const limit = options.limiter.tryAcquire(subject)
  if (!limit.allowed) {
    return fail(res, {
      status: 429,
      code: 'GATEWAY_RATE_LIMITED',
      message: `rate limit exceeded for ${subject}; retry in ${limit.retryAfterMs}ms`,
      retryable: true,
    })
  }

  let loaded: LoadedCatalog
  try {
    loaded = await options.catalog.load()
  } catch (error) {
    const shape = toErrorShape(error)
    return fail(res, {
      status: 503,
      code: shape.code,
      message: shape.message,
      retryable: true,
      ...(shape.detail === undefined ? {} : { detail: shape.detail }),
    })
  }

  const route = loaded.snapshot.models.find((item) => item.modelId === request.model)
  if (route === undefined) {
    return fail(res, {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message: `model ${request.model} is not registered in the catalog`,
      retryable: false,
    })
  }

  const unavailable = routeUnavailable(route)
  if (unavailable !== null) {
    return fail(res, { status: 409, code: 'MODEL_DISABLED', message: unavailable, retryable: false })
  }

  if ((request.tools?.length ?? 0) > 0 && !route.supportsTools) {
    return fail(res, {
      status: 400,
      code: 'BAD_REQUEST',
      message: `model ${route.modelId} does not support tool calls`,
      retryable: false,
    })
  }

  let apiKey = route.apiKey
  if (apiKey === null && options.credentials !== undefined) {
    apiKey = (await options.credentials.resolve(route.providerId)) ?? null
  }
  if (apiKey === null) {
    return fail(res, {
      status: 401,
      code: 'PROVIDER_UNAUTHORIZED',
      message: `provider ${route.providerName} has no credential configured`,
      retryable: false,
    })
  }

  const estimatedInput = estimateInputTokens(request.messages, request.tools)
  const maxTokens = clampMaxOutputTokens(request.maxTokens, route.maxOutputTokens, route.defaultMaxTokens)
  const availableInput = route.contextWindow - maxTokens
  if (estimatedInput > availableInput) {
    return fail(res, {
      status: 422,
      code: 'MODEL_CONTEXT_EXCEEDED',
      message: `input (~${estimatedInput} tokens) exceeds model window after reserving ${maxTokens} output tokens`,
      retryable: false,
      detail: {
        estimatedInputTokens: estimatedInput,
        contextWindow: route.contextWindow,
        reservedOutputTokens: maxTokens,
      },
    })
  }

  res.writeHead(200, {
    'content-type': 'application/x-ndjson',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  })

  const controller = new AbortController()
  const onClose = (): void => controller.abort()
  req.on('close', onClose)
  const timeout = AbortSignal.timeout(route.timeoutMs)
  const signal = AbortSignal.any([controller.signal, timeout])

  const started = Date.now()
  let errorFrame: Extract<GatewayChunk, { type: 'error' }> | undefined
  try {
    for await (const chunk of options.upstream.stream({
      request,
      messages: request.messages,
      tools: request.tools,
      apiKey,
      signal,
      route,
      maxTokens,
    })) {
      res.write(encodeGatewayChunk(chunk))
      if (chunk.type === 'error') {
        errorFrame = chunk
        break
      }
      if (chunk.type === 'finish') break
    }
  } catch (error) {
    errorFrame = {
      type: 'error',
      code: 'GATEWAY_UPSTREAM_FAILED',
      message: sanitizeLogText(error instanceof Error ? error.message : String(error)),
      retryable: true,
    }
    res.write(encodeGatewayChunk(errorFrame))
  } finally {
    req.off('close', onClose)
    res.end()
    log(
      `gateway.request model=${request.model} upstream=${route.upstreamModel} provider=${route.providerId} maxTokens=${maxTokens} ` +
        `stale=${loaded.stale} ms=${Date.now() - started}` +
        (errorFrame === undefined
          ? ''
          : ` error.code=${errorFrame.code} error.upstreamStatus=${errorFrame.upstreamStatus ?? '-'} error.message=${sanitizeLogText(errorFrame.message, 240)}`),
    )
  }
}

/** 统一错误出口：NDJSON 单帧 + 对应 HTTP 状态码，便于适配器直接抛出。 */
function fail(res: ServerResponse, error: ModelError): void {
  res.writeHead(error.status, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
  res.write(
    encodeGatewayChunk({
      type: 'error',
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    }),
  )
  res.end()
}

function routeUnavailable(route: GatewayModelRoute): string | null {
  if (route.providerStatus !== 'enabled') return `provider ${route.providerName} is disabled`
  if (route.status === 'disabled') return `model ${route.modelId} is disabled`
  if (route.baseUrl.trim().length === 0) return `provider ${route.providerName} has no base url`
  return null
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined || error === null ? resolve() : reject(error)))
  })
}

export type { GatewayChunk }
