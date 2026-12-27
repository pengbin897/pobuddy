export type ArtifactStatus = 'available' | 'expired' | 'deleted'

/**
 * 产物元数据。
 *
 * 权限不独立于会话（设计 §4.2）：记录只带 `sessionId`，访问时由调用方
 * 读取会话 Document 的 owner 判定，因此 fork / 权限变化不会留下旁路。
 */
export interface ArtifactRecord {
  readonly id: string
  readonly sessionId: string
  /** 下载文件名（已清洗，无路径分隔符）。 */
  readonly name: string
  readonly mime: string
  readonly size: number
  /** 内容 SHA-256（hex），用于去重与完整性校验。 */
  readonly digest: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly status: ArtifactStatus
  /** 生成它的工具与调用；用于审计、幂等与事件流关联。 */
  readonly tool?: string
  readonly callId?: string
  /** 改稿链：当前产物基于哪个旧产物生成。 */
  readonly parentId?: string
  /** 生成参数摘要（格式、页数、主题等），不放正文。 */
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface PutArtifactInput {
  readonly sessionId: string
  readonly name: string
  readonly mime: string
  readonly bytes: Uint8Array
  /** 覆盖默认保留期；单位毫秒。 */
  readonly ttlMs?: number
  readonly tool?: string
  /** 同一会话内相同 callId 重试时返回首次产物（幂等）。 */
  readonly callId?: string
  readonly parentId?: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface ArtifactStats {
  readonly count: number
  readonly available: number
  readonly expired: number
  readonly deleted: number
  /** 当前可下载产物的字节数（按记录累加，去重内容只算一次）。 */
  readonly bytes: number
}

export interface PurgeResult {
  readonly removed: number
  readonly bytes: number
}

export interface ArtifactStoreOptions {
  /** 默认保留期；`PutArtifactInput.ttlMs` 可覆盖。 */
  readonly retentionMs?: number
  /** 存储配额；0 表示不限制。 */
  readonly maxBytes?: number
  readonly now?: () => number
  readonly logger?: (line: string) => void
}

export interface ArtifactStore {
  readonly kind: 'memory' | 'file'
  put(input: PutArtifactInput): Promise<ArtifactRecord>
  /** 返回记录；已过期但未清理时 status 为 `expired`。 */
  get(id: string): Promise<ArtifactRecord | undefined>
  /** 读取内容；不存在 / 已删除 / 已过期 / 校验失败均抛 `ArtifactStoreError`。 */
  read(id: string): Promise<{ readonly record: ArtifactRecord; readonly bytes: Uint8Array }>
  listBySession(sessionId: string): Promise<readonly ArtifactRecord[]>
  /** 全局清单（最新在前，含过期/已删除状态）；管理台总览用，只返回元数据。`limit` 缺省 50、上限 500。 */
  list(limit?: number): Promise<readonly ArtifactRecord[]>
  /** 软删除并尽量回收无引用内容；返回是否命中。 */
  remove(id: string): Promise<boolean>
  /** 把到期的可用记录置为 deleted 并回收内容。 */
  purgeExpired(): Promise<PurgeResult>
  stats(): Promise<ArtifactStats>
  /** 治理策略变更后同步默认保留期（新产物生效，历史记录不改写）。 */
  setDefaultRetention?(retentionMs: number): void
  close(): Promise<void>
}
