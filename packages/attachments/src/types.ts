import type { UploadId, UploadRecord } from '@pobuddy/protocol'

/**
 * 上传元数据存储（设计 §6.2）。
 *
 * 只存记录，不存字节：对象在 `<root>/objects`，提取产物在 `<root>/extracted`。
 * `unique(sessionId, digest)` 是去重不变量，调用方在写入前先查。
 */
export interface UploadStore {
  get(id: UploadId): Promise<UploadRecord | null>
  findByDigest(sessionId: string, digest: string): Promise<UploadRecord | null>
  insert(record: UploadRecord): Promise<UploadRecord>
  update(record: UploadRecord): Promise<UploadRecord>
  listBySession(sessionId: string): Promise<UploadRecord[]>
  listByOwner(owner: string): Promise<UploadRecord[]>
  listAll(): Promise<UploadRecord[]>
  delete(id: UploadId): Promise<void>
  close(): Promise<void>
}

export interface AttachmentLimits {
  /** 单文件上限（文本/Office）。 */
  readonly maxFileBytes: number
  /** 图片单文件上限。 */
  readonly maxImageBytes: number
  /** 压缩包单文件上限。 */
  readonly maxArchiveBytes: number
  /** 单条消息附件总量。 */
  readonly maxMessageBytes: number
  /** 单条消息附件个数。 */
  readonly maxPerMessage: number
  /** 单成员配额（staged + bound 累计字节）。 */
  readonly memberQuotaBytes: number
  /** 单文件提取文本字符上限。 */
  readonly maxTextChars: number
  /** 单文件进入模型的字符上限。 */
  readonly perFileContextChars: number
  /** 单条消息附件上下文总字符预算。 */
  readonly maxContextChars: number
  readonly imageMaxEdge: number
  readonly imageMaxPixels: number
  readonly archiveMaxEntries: number
  readonly archiveMaxEntryBytes: number
  readonly archiveMaxTotalBytes: number
  readonly archiveMaxRatio: number
  /** staged 记录保留时长。 */
  readonly stagedTtlMs: number
}

export const DEFAULT_LIMITS: AttachmentLimits = {
  maxFileBytes: 50 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxArchiveBytes: 100 * 1024 * 1024,
  maxMessageBytes: 200 * 1024 * 1024,
  maxPerMessage: 10,
  memberQuotaBytes: 2 * 1024 * 1024 * 1024,
  maxTextChars: 200_000,
  perFileContextChars: 20_000,
  maxContextChars: 60_000,
  imageMaxEdge: 8192,
  imageMaxPixels: 40_000_000,
  archiveMaxEntries: 500,
  archiveMaxEntryBytes: 50 * 1024 * 1024,
  archiveMaxTotalBytes: 200 * 1024 * 1024,
  archiveMaxRatio: 100,
  stagedTtlMs: 24 * 60 * 60 * 1000,
}

/** 一次提交装配好的上下文：`text` 是实际送模型的文本（含标记），`context` 只含附件正文。 */
export interface AssembledSubmission {
  readonly text: string
  readonly attachments: readonly UploadRecord[]
  readonly context: string
}
