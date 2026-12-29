import { PobuddyError } from '@pobuddy/protocol'
import type { QuotaPolicy } from '@pobuddy/governance/quota'

/**
 * 网关侧模型目录（管理端 §6.5 / §6.7）。
 *
 * 网关只认模型 ID：Provider、接入地址、密钥都由控制面下发，调用方不能指定。
 * 快照带 etag；控制面不可达时按 `maxStaleSeconds` 判定，超期 fail-closed。
 */
export type GatewayModelStatus = 'enabled' | 'deprecated' | 'disabled'

export interface GatewayModelRoute {
  /** 目录模型 ID：调用方（内核/端侧）提交时使用。 */
  readonly modelId: string
  /** 上游模型 ID：转发给 LLM API 的 `model` 参数。 */
  readonly upstreamModel: string
  readonly displayName: string
  readonly providerId: string
  readonly providerName: string
  readonly baseUrl: string
  readonly apiKey: string | null
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  /** 是否接受图片输入；缺省按不支持处理。 */
  readonly supportsVision?: boolean
  readonly status: GatewayModelStatus
  readonly providerStatus: 'enabled' | 'disabled'
}

export interface GatewayCatalogSnapshot {
  readonly etag: string
  readonly generatedAt: string
  readonly models: readonly GatewayModelRoute[]
  /** 四维配额策略：网关在出口按 session > member > model > org 预检（X2/T8）。 */
  readonly quotas: readonly QuotaPolicy[]
}

export interface LoadedCatalog {
  readonly snapshot: GatewayCatalogSnapshot
  readonly stale: boolean
  readonly ageSeconds: number
}

export interface CatalogSource {
  load(): Promise<LoadedCatalog>
  readonly kind: 'static' | 'http'
  describe(): string
}

/** 静态目录：单元测试与离线运行使用；生产走 HTTP 拉取。 */
export class StaticCatalogSource implements CatalogSource {
  readonly kind = 'static' as const
  private models: readonly GatewayModelRoute[]
  private etag: string
  private quotas: readonly QuotaPolicy[]

  constructor(
    models: readonly GatewayModelRoute[],
    options: { etag?: string; quotas?: readonly QuotaPolicy[] } = {},
  ) {
    this.models = models
    this.etag = options.etag ?? 'static'
    this.quotas = options.quotas ?? []
  }

  setModels(models: readonly GatewayModelRoute[], etag = `static-${Date.now()}`): void {
    this.models = models
    this.etag = etag
  }

  setQuotas(quotas: readonly QuotaPolicy[]): void {
    this.quotas = quotas
    this.etag = `static-${Date.now()}`
  }

  describe(): string {
    return `static:${this.models.length}`
  }

  async load(): Promise<LoadedCatalog> {
    return {
      snapshot: {
        etag: this.etag,
        generatedAt: new Date().toISOString(),
        models: this.models,
        quotas: this.quotas,
      },
      stale: false,
      ageSeconds: 0,
    }
  }
}

export interface HttpCatalogSourceOptions {
  /** 控制面基址，例如 http://127.0.0.1:8787。 */
  readonly baseUrl: string
  /** 控制面 ↔ 网关共享令牌。 */
  readonly token?: string
  /** 缓存新鲜期：期内不重复请求。 */
  readonly refreshSeconds?: number
  /** 控制面不可达时允许继续使用旧快照的秒数；超过即拒绝服务。 */
  readonly maxStaleSeconds?: number
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly logger?: (line: string) => void
}

interface CacheEntry {
  readonly snapshot: GatewayCatalogSnapshot
  fetchedAt: number
}

/** 从控制面 `GET /internal/gateway/config` 拉取快照，带 etag 与新鲜度判定。 */
export class HttpCatalogSource implements CatalogSource {
  readonly kind = 'http' as const
  private readonly options: HttpCatalogSourceOptions
  private readonly fetchImpl: typeof fetch
  private readonly clock: () => number
  private readonly log: (line: string) => void
  private cache: CacheEntry | undefined
  private inflight: Promise<LoadedCatalog> | undefined
  private lastError: string | null = null

  constructor(options: HttpCatalogSourceOptions) {
    this.options = options
    this.fetchImpl = options.fetchImpl ?? fetch
    this.clock = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
  }

  describe(): string {
    const cache = this.cache
    return cache === undefined ? 'http:empty' : `http:etag=${cache.snapshot.etag}`
  }

  get error(): string | null {
    return this.lastError
  }

  async load(): Promise<LoadedCatalog> {
    const now = this.clock()
    const refreshMs = (this.options.refreshSeconds ?? 10) * 1_000
    if (this.cache !== undefined && now - this.cache.fetchedAt < refreshMs) {
      return this.result(this.cache, now, false)
    }
    if (this.inflight !== undefined) return this.inflight
    this.inflight = this.refresh(now).finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async refresh(now: number): Promise<LoadedCatalog> {
    try {
      const headers: Record<string, string> = {}
      if (this.cache !== undefined) headers['if-none-match'] = this.cache.snapshot.etag
      if (this.options.token !== undefined) headers['authorization'] = `Bearer ${this.options.token}`
      const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, '')}/internal/gateway/config`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      })
      if (response.status === 304 && this.cache !== undefined) {
        this.cache = { snapshot: this.cache.snapshot, fetchedAt: now }
        this.lastError = null
        return this.result(this.cache, now, false)
      }
      if (response.status === 401 || response.status === 403) {
        throw new PobuddyError('GATEWAY_UNAUTHORIZED', 'control plane rejected gateway token')
      }
      if (!response.ok) {
        throw new Error(`control plane responded ${response.status}`)
      }
      const payload = (await response.json()) as GatewayCatalogSnapshot
      if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.models)) {
        throw new Error('invalid catalog payload')
      }
      // 旧版控制面不携带 quotas：按「未配置配额」处理，保持向后兼容。
      const quotas = Array.isArray(payload.quotas) ? payload.quotas : []
      this.cache = { snapshot: { ...payload, quotas }, fetchedAt: now }
      this.lastError = null
      return this.result(this.cache, now, false)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      const maxStaleMs = (this.options.maxStaleSeconds ?? 300) * 1_000
      if (this.cache !== undefined && now - this.cache.fetchedAt <= maxStaleMs) {
        this.log(`gateway.config.stale age=${Math.round((now - this.cache.fetchedAt) / 1_000)}s reason=${message}`)
        return this.result(this.cache, now, true)
      }
      this.log(`gateway.config.unavailable reason=${message}`)
      throw new PobuddyError('GATEWAY_CONFIG_STALE', 'model catalog is unavailable or too stale', {
        detail: { reason: message, maxStaleSeconds: this.options.maxStaleSeconds ?? 300 },
      })
    }
  }

  private result(cache: CacheEntry, now: number, stale: boolean): LoadedCatalog {
    return {
      snapshot: cache.snapshot,
      stale,
      ageSeconds: Math.max(0, Math.round((now - cache.fetchedAt) / 1_000)),
    }
  }
}
