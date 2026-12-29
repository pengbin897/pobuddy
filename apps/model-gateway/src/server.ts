import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { encodeGatewayChunk, toErrorShape, type GatewayChunk, type GatewayRequest } from '@pobuddy/protocol'
import { QuotaGovernor, selectQuotaPolicy } from '@pobuddy/governance/quota'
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
  /**
   * 四维配额（X2/T8）：复用治理域的 `QuotaGovernor`。
   * 省略时新建实例；时钟与测试可注入。
   */
  readonly quota?: QuotaGovernor
  /** `onExceed: 'queue'` 时并发排队的上限（毫秒），默认 5s；超时按 429 拒绝。 */
  readonly quotaQueueTimeoutMs?: number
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
  /** 429 时的可重试秒数，写入 `retry-after` 响应头。 */
  readonly retryAfterSeconds?: number
}

/** 配额运行态：判定器 + 各策略当前并发（并发维度只在网关侧可见）。 */
interface QuotaRuntime {
  readonly governor: QuotaGovernor
  readonly active: Map<string, number>
}

/**
 * 模型网关（设计 §3.2 / 任务 1.4，管理端 §6）。
 *
 * - 唯一出模型口：Provider 凭证只在本进程内使用，内核与执行端拿不到；
 * - 只认模型 ID：Provider、接入地址、密钥全部来自控制面下发的目录快照；
 * - 上下文与输出硬约束在这里执行：超限 422、`max_tokens` 截断，不静默放行；
 * - 取消传播：客户端断开 → 本请求 abort → 上游 fetch abort；
 * - 用户级速率限制：超限返回 `GATEWAY_RATE_LIMITED` 错误帧；
 * - 四维配额：目录快照携带策略，按 session > member > model > org 预检与结算，
 *   超限返回 `QUOTA_EXCEEDED` + `retry-after`（X2/T8）。
 */
export async function startModelGateway(options: GatewayServerOptions): Promise<RunningGateway> {
  const quota: QuotaRuntime = {
    governor: options.quota ?? new QuotaGovernor(),
    active: new Map<string, number>(),
  }
  const server = createServer((req, res) => {
    void handle(req, res, options, quota)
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

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: GatewayServerOptions,
  quota: QuotaRuntime,
): Promise<void> {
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
            quotas: loaded.snapshot.quotas.length,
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
      retryAfterSeconds: Math.max(1, Math.ceil(limit.retryAfterMs / 1_000)),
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

  // 能力兜底：控制面已经按目录投影过图片，这里再拒绝一次纯文本路由带图，
  // 避免把 image part 发给不认识它的上游。
  if (carriesImage(request.messages) && route.supportsVision !== true) {
    return fail(res, {
      status: 400,
      code: 'UPLOAD_VISION_UNAVAILABLE',
      message: `model ${route.modelId} does not accept image input`,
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

  // 四维配额（X2/T8）：session > member > model > org；超限 429 + retry-after。
  // 未携带 sessionId/userId 的请求只会命中 model/org 维度（与治理域口径一致）。
  const quotas = loaded.snapshot.quotas
  const quotaInput = {
    memberId: request.userId === undefined ? '' : String(request.userId),
    sessionId: request.sessionId === undefined ? '' : String(request.sessionId),
    model: request.model,
    tokens: estimatedInput,
  }
  const quotaPolicy = selectQuotaPolicy(quotas, quotaInput)
  const quotaKey = quotaPolicy === undefined ? undefined : `${quotaPolicy.scope}:${quotaPolicy.subject}`
  const concurrency = quotaKey === undefined ? 0 : (quota.active.get(quotaKey) ?? 0)
  let currentConcurrency = concurrency
  let quotaDecision = quota.governor.check(quotas, { ...quotaInput, concurrency }, false)
  // 排队只适用于并发维度：token 超限由治理域直接判 reject-429。
  const queueDeadline = Date.now() + (options.quotaQueueTimeoutMs ?? 5_000)
  while (!quotaDecision.allowed && quotaDecision.decision === 'queue' && Date.now() < queueDeadline) {
    await sleep(50)
    currentConcurrency = quotaKey === undefined ? 0 : (quota.active.get(quotaKey) ?? 0)
    quotaDecision = quota.governor.check(quotas, { ...quotaInput, concurrency: currentConcurrency }, false)
  }
  if (!quotaDecision.allowed) {
    // 被拒绝的请求不消耗 token 额度，但计入请求数（防止超限后无限重试）。
    quota.governor.check(quotas, { ...quotaInput, concurrency: currentConcurrency }, true)
    const scopeLabel = quotaPolicy === undefined ? '' : QUOTA_SCOPE_LABEL[quotaPolicy.scope]
    return fail(res, {
      status: 429,
      code: 'QUOTA_EXCEEDED',
      message: `${scopeLabel}配额已用尽：${quotaDecision.reason}，约 ${formatRetryAfter(quotaDecision.retryAfterSeconds)}后可重试`,
      retryable: true,
      retryAfterSeconds: quotaDecision.retryAfterSeconds,
    })
  }
  quota.governor.check(quotas, { ...quotaInput, concurrency: currentConcurrency }, true)
  if (quotaKey !== undefined) quota.active.set(quotaKey, currentConcurrency + 1)
  const releaseQuota = (): void => {
    if (quotaKey === undefined) return
    const current = quota.active.get(quotaKey) ?? 0
    if (current <= 1) quota.active.delete(quotaKey)
    else quota.active.set(quotaKey, current - 1)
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
  /** 上游最终 usage；请求结束后按实际用量修正预占（X2/T8）。 */
  let actualTokens: number | undefined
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
      // 超时与"客户端取消"共用 aborted 终结帧，但两者对端侧含义不同：
      // 取消不该打扰用户，超时必须说清楚，否则只表现为"答到一半没了"。
      if (chunk.type === 'finish' && chunk.reason === 'aborted' && timeout.aborted && !controller.signal.aborted) {
        errorFrame = {
          type: 'error',
          code: 'GATEWAY_TIMEOUT',
          message: `模型响应超时（${Math.round(route.timeoutMs / 1_000)}s），已生成内容未完成`,
          retryable: true,
        }
        res.write(encodeGatewayChunk(errorFrame))
        break
      }
      res.write(encodeGatewayChunk(chunk))
      if (chunk.type === 'usage') actualTokens = chunk.inputTokens + chunk.outputTokens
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
    // 实际用量与预估值有差额时结算；未拿到 usage（失败/中止）保留预占，避免漏计。
    if (actualTokens !== undefined) {
      quota.governor.adjust(quotas, quotaInput, actualTokens - estimatedInput)
    }
    releaseQuota()
    log(
      `gateway.request model=${request.model} upstream=${route.upstreamModel} provider=${route.providerId} maxTokens=${maxTokens} ` +
        `quota=${quotaDecision.policyId ?? '-'} tokens=${actualTokens ?? estimatedInput} ` +
        `stale=${loaded.stale} ms=${Date.now() - started}` +
        (errorFrame === undefined
          ? ''
          : ` error.code=${errorFrame.code} error.upstreamStatus=${errorFrame.upstreamStatus ?? '-'} error.message=${sanitizeLogText(errorFrame.message, 240)}`),
    )
  }
}

const QUOTA_SCOPE_LABEL: Record<'org' | 'member' | 'session' | 'model', string> = {
  org: '组织',
  member: '成员',
  session: '会话',
  model: '模型',
}

/** 用户可读的重试等待：秒级保留秒，超过一分钟按分/小时展示。 */
function formatRetryAfter(seconds: number): string {
  const total = Math.max(1, Math.ceil(seconds))
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  if (minutes < 60) return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`
  const hours = Math.floor(minutes / 60)
  const remain = minutes % 60
  return remain === 0 ? `${hours} 小时` : `${hours} 小时 ${remain} 分`
}

/** 统一错误出口：NDJSON 单帧 + 对应 HTTP 状态码，便于适配器直接抛出。 */
function fail(res: ServerResponse, error: ModelError): void {
  res.writeHead(error.status, {
    'content-type': 'application/x-ndjson',
    'cache-control': 'no-store',
    ...(error.retryAfterSeconds === undefined ? {} : { 'retry-after': String(error.retryAfterSeconds) }),
  })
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 请求里是否带图片片段；纯文本内容（字符串）永远不含图片。 */
function carriesImage(messages: GatewayRequest['messages']): boolean {
  for (const message of messages) {
    const content = message.content
    if (typeof content === 'string') continue
    for (const part of content) {
      if (part.type === 'image') return true
    }
  }
  return false
}

export type { GatewayChunk }
