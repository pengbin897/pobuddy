import { createHash, randomUUID } from 'node:crypto'
import { copyFile, link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PobuddyError,
  UPLOAD_MAX_PER_MESSAGE,
  type UploadImageInfo,
  type UploadRecord,
  type UserAttachmentRef,
} from '@pobuddy/protocol'
import { detectUpload, type Detection } from './detect.ts'
import { EXTRACT_VERSION, extractUpload } from './extract.ts'
import { IMAGE_NORMALIZATION_VERSION, decodeImage, normalizeImage } from './image.ts'
import { readRequestImage, requestImageTarget, type ImageRouteCapability, type RequestImage } from './request.ts'
import { DEFAULT_LIMITS, type AssembledSubmission, type AttachmentLimits, type UploadStore } from './types.ts'

export interface UploadServiceOptions {
  readonly store: UploadStore
  /** 附件根：`objects/`、`normalized/`、`request-images/`、`extracted/`、`views/`、`tmp/` 都在其下。 */
  readonly root: string
  readonly limits?: Partial<AttachmentLimits>
  readonly now?: () => string
  readonly logger?: (line: string) => void
}

export interface ReceiveInput {
  readonly sessionId: string
  readonly owner: string
  readonly name: string
  readonly declaredMime?: string
  readonly stream: AsyncIterable<Buffer>
}

export interface ReceiveResult {
  readonly record: UploadRecord
  readonly deduplicated: boolean
}

const PREFIX_BYTES = 8192

/**
 * 附件服务（设计 §6）。
 *
 * 存储布局：
 *   objects/<aa>/<sha256>                 权威对象，逐字节（下载与预览用）
 *   normalized/<aa>/<sha256>-<version>     图片归一化产物，不可变、可重建
 *   request-images/<aa>/<sha256>/<variant> 按模型路由派生的请求版本，派生物
 *   extracted/<sha256>-<version>.md        提取产物，不可变
 *   views/<sessionId>/<uploadId>/<name>    会话视图（硬链接），只读
 *   tmp/<uuid>                             上传临时文件
 *
 * 失败关闭：类型不支持、超限、解码或提取失败都返回稳定错误码；不落半成品对象。
 */
export class UploadService {
  private readonly store: UploadStore
  private readonly root: string
  private readonly limits: AttachmentLimits
  private readonly now: () => string
  private readonly log: (line: string) => void
  private ready: Promise<void> | null = null

  constructor(options: UploadServiceOptions) {
    this.store = options.store
    this.root = options.root
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) }
    this.now = options.now ?? (() => new Date().toISOString())
    this.log = options.logger ?? (() => undefined)
  }

  get currentLimits(): AttachmentLimits {
    return this.limits
  }

  async init(): Promise<void> {
    if (this.ready !== null) return this.ready
    this.ready = (async () => {
      for (const dir of ['objects', 'normalized', 'request-images', 'extracted', 'views', 'tmp']) {
        await mkdir(join(this.root, dir), { recursive: true })
      }
    })()
    return this.ready
  }

  async receive(input: ReceiveInput): Promise<ReceiveResult> {
    await this.init()
    const name = sanitizeFileName(input.name)
    const temp = join(this.root, 'tmp', `${randomUUID()}.part`)
    const preliminaryLimit = limitForName(name, this.limits)
    const hash = createHash('sha256')
    let bytes = 0
    let prefix = Buffer.alloc(0)
    const handle = await open(temp, 'w')
    try {
      for await (const chunk of input.stream) {
        bytes += chunk.length
        if (bytes > preliminaryLimit) {
          throw new PobuddyError('UPLOAD_TOO_LARGE', `文件超过上限（${formatBytes(preliminaryLimit)}）`)
        }
        hash.update(chunk)
        if (prefix.length < PREFIX_BYTES) {
          prefix = Buffer.concat([prefix, chunk.subarray(0, PREFIX_BYTES - prefix.length)])
        }
        await handle.write(chunk)
      }
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(temp, { force: true })
      throw error
    }
    await handle.close()

    if (bytes === 0) {
      await rm(temp, { force: true })
      throw new PobuddyError('UPLOAD_EMPTY', '文件为空')
    }

    let detection: Detection
    try {
      detection = detectUpload({ name, prefix, limits: this.limits })
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
    const kindLimit =
      detection.kind === 'image'
        ? this.limits.maxImageBytes
        : detection.kind === 'archive'
          ? this.limits.maxArchiveBytes
          : this.limits.maxFileBytes
    if (bytes > kindLimit) {
      await rm(temp, { force: true })
      throw new PobuddyError('UPLOAD_TOO_LARGE', `${kindLabel(detection.kind)}超过上限（${formatBytes(kindLimit)}）`)
    }
    if (detection.encrypted === true) {
      await rm(temp, { force: true })
      throw new PobuddyError('UPLOAD_ENCRYPTED', '文件已加密或为旧版 Office 格式，请另存为未加密的 .docx/.xlsx/.pptx')
    }

    const digest = `sha256:${hash.digest('hex')}`
    const hex = digest.slice('sha256:'.length)
    const existing = await this.store.findByDigest(input.sessionId, digest)
    if (existing !== null) {
      await rm(temp, { force: true })
      this.log(`upload.dedup session=${input.sessionId} id=${existing.id}`)
      return { record: existing, deduplicated: true }
    }

    // 解码与提取都在对象落盘之前完成：失败只删临时文件，不留无人引用的对象。
    const content = await readFile(temp)
    let decoded: { readonly info: UploadImageInfo; readonly normalized: Buffer | null } | null = null
    let extraction: ReturnType<typeof extractUpload>
    try {
      if (detection.kind === 'image') decoded = await this.decodeImageRecord(content)
      extraction = extractUpload({
        kind: detection.kind,
        ...(detection.office === undefined ? {} : { office: detection.office }),
        ...(detection.archive === undefined ? {} : { archive: detection.archive }),
        name,
        buffer: content,
        limits: this.limits,
      })
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
    try {
      await this.assertQuota(input.owner, bytes)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }

    const objectPath = join(this.root, 'objects', hex.slice(0, 2), hex)
    await mkdir(join(this.root, 'objects', hex.slice(0, 2)), { recursive: true })
    const objectExists = await stat(objectPath).then(() => true).catch(() => false)
    if (objectExists) await rm(temp, { force: true })
    else await rename(temp, objectPath)

    if (extraction.status === 'ready' && extraction.text.length > 0) {
      await this.writeExtract(hex, extraction.text)
    }
    if (decoded?.normalized !== null && decoded?.normalized !== undefined) {
      await this.writeNormalized(hex, decoded.normalized)
    }

    const record: UploadRecord = {
      id: `up-${randomUUID()}`,
      sessionId: input.sessionId,
      owner: input.owner,
      digest,
      bytes,
      name,
      mime: detection.mime,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      kind: detection.kind,
      state: 'staged',
      extract: {
        status: extraction.status,
        version: extraction.version,
        chars: extraction.chars,
        ...(extraction.truncated ? { truncated: true } : {}),
        ...(extraction.error === undefined ? {} : { error: extraction.error }),
      },
      ...(decoded === null ? {} : { image: decoded.info }),
      createdAt: this.now(),
    }
    const stored = await this.store.insert(record)
    this.log(
      `upload.store session=${input.sessionId} id=${stored.id} kind=${stored.kind} bytes=${bytes} extract=${extraction.status}`,
    )
    return { record: stored, deduplicated: false }
  }

  async list(sessionId: string, owner: string): Promise<UploadRecord[]> {
    const records = await this.store.listBySession(sessionId)
    return records.filter((record) => record.owner === owner)
  }

  /** 读取记录：`sessionId + owner` 都必须匹配；不泄露其他会话是否存在。 */
  async require(owner: string, sessionId: string, id: string): Promise<UploadRecord> {
    const record = await this.store.get(id)
    if (record === null || record.sessionId !== sessionId || record.owner !== owner) {
      throw new PobuddyError('UPLOAD_NOT_FOUND', '附件不存在或已删除')
    }
    return record
  }

  /** 原始字节路径；调用方负责以流方式返回。 */
  async contentPath(record: UploadRecord): Promise<string> {
    const hex = record.digest.slice('sha256:'.length)
    const path = join(this.root, 'objects', hex.slice(0, 2), hex)
    const exists = await stat(path).then(() => true).catch(() => false)
    if (!exists) throw new PobuddyError('UPLOAD_NOT_FOUND', '附件内容不存在')
    return path
  }

  async readExtract(record: UploadRecord): Promise<string | null> {
    if (record.extract.status !== 'ready') return null
    const hex = record.digest.slice('sha256:'.length)
    try {
      return await readFile(join(this.root, 'extracted', `${hex}-${record.extract.version}.md`), 'utf8')
    } catch {
      return null
    }
  }

  /**
   * 内核请求期解析图片：按记录派生请求版本；记录不存在或不是图片返回 null。
   *
   * 这里不校验会话归属：调用方是已鉴权的模型请求路径，附件 id 来自本会话的
   * transcript 引用，端侧无法直接触达。
   */
  async resolveRequestImage(id: string, route: ImageRouteCapability = {}): Promise<RequestImage | null> {
    const record = await this.store.get(id)
    if (record === null || record.kind !== 'image') return null
    return await this.requestImage(record, route)
  }

  /**
   * 读取（必要时派生）一张图在指定路由目标下的请求版本。
   *
   * 归一化字节是 provider 无关的源；请求版本在其上再缩放、重编码，缓存到
   * `request-images/<aa>/<sha256>/<variant>`，随源对象一起删除。
   */
  async requestImage(record: UploadRecord, route: ImageRouteCapability = {}): Promise<RequestImage> {
    if (record.kind !== 'image' || record.image === undefined) {
      throw new PobuddyError('UPLOAD_UNSUPPORTED_TYPE', '该附件不是图片')
    }
    const source = await this.readNormalized(record)
    const target = requestImageTarget(record.image.normalized ?? record.image, route)
    return await readRequestImage({ root: this.root, source, sourceDigest: record.digest, target })
  }

  /** 归一化字节；源图已经合规时就是权威对象本身，派生文件丢失时回退到源对象。 */
  async readNormalized(record: UploadRecord): Promise<Buffer> {    if (record.image?.normalized === undefined) return await readFile(await this.contentPath(record))
    const hex = record.digest.slice('sha256:'.length)
    const path = join(this.root, 'normalized', hex.slice(0, 2), `${hex}-${IMAGE_NORMALIZATION_VERSION}`)
    try {
      return await readFile(path)
    } catch {
      return await readFile(await this.contentPath(record))
    }
  }

  async deleteStaged(owner: string, sessionId: string, id: string): Promise<void> {
    const record = await this.require(owner, sessionId, id)
    if (record.state !== 'staged') {
      throw new PobuddyError('BAD_REQUEST', '已随消息提交的附件不可删除')
    }
    await this.store.delete(record.id)
    await rm(join(this.root, 'views', sessionId, record.id), { recursive: true, force: true })
  }

  /**
   * 提交装配（设计 §6.5）：校验归属与状态，把提取文本拼进本轮上下文。
   *
   * 这里只判断「附件本身是否可以提交」（提取失败、超出总量）。图片能否被模型
   * 看到取决于提交时选定的模型路由，属于请求构建期的判定，不在装配阶段拒绝——
   * 否则同一条消息换到视觉模型后仍然看不到先前上传的图。
   */
  async assemble(input: {
    readonly sessionId: string
    readonly owner: string
    readonly text: string
    readonly uploadIds: readonly string[]
  }): Promise<{ submission: AssembledSubmission; records: readonly UploadRecord[] }> {
    const ids = [...new Set(input.uploadIds.map((id) => id.trim()).filter((id) => id.length > 0))]
    if (ids.length === 0) {
      return { submission: { text: input.text, attachments: [], context: '' }, records: [] }
    }
    if (ids.length > Math.min(UPLOAD_MAX_PER_MESSAGE, this.limits.maxPerMessage)) {
      throw new PobuddyError('UPLOAD_TOO_LARGE', `单条消息最多 ${this.limits.maxPerMessage} 个附件`)
    }
    const records: UploadRecord[] = []
    let totalBytes = 0
    for (const id of ids) {
      const record = await this.require(input.owner, input.sessionId, id)
      if (record.state === 'rejected' || record.extract.status === 'failed') {
        throw new PobuddyError('UPLOAD_EXTRACT_FAILED', `附件「${record.name}」提取失败，请移除后重新上传`)
      }
      totalBytes += record.bytes
      records.push(record)
    }
    if (totalBytes > this.limits.maxMessageBytes) {
      throw new PobuddyError('UPLOAD_TOO_LARGE', `附件总量超过上限（${formatBytes(this.limits.maxMessageBytes)}）`)
    }

    const sections: string[] = []
    let budget = this.limits.maxContextChars
    for (const [index, record] of records.entries()) {
      const heading = `### 附件 ${index + 1}：${record.name}（${kindLabel(record.kind)}，${formatBytes(record.bytes)}）`
      const text = (await this.readExtract(record)) ?? ''
      if (record.kind === 'image') {
        // 图片按引用随消息发送，能否真正看见由请求构建时的模型能力决定。
        // 这里不能写「已发送给模型」：文本模型下那就是虚假陈述。
        sections.push(`${heading}\n（图片附件，尺寸 ${record.image?.width ?? 0}×${record.image?.height ?? 0}，未展开为文本）`)
        continue
      }
      if (budget <= 0 || text.length === 0) {
        sections.push(`${heading}\n（因上下文预算未展开，可下载查看）`)
        continue
      }
      const clipped = text.length > this.limits.perFileContextChars
        ? { text: text.slice(0, this.limits.perFileContextChars), truncated: true }
        : { text, truncated: false }
      const usable = clipped.text.length > budget ? clipped.text.slice(0, budget) : clipped.text
      const truncated = clipped.truncated || usable.length < clipped.text.length
      sections.push(`${heading}${truncated ? '（已截断）' : ''}\n${usable}`)
      budget -= usable.length
    }

    const manifest = JSON.stringify({
      items: records.map((record) => ({
        id: record.id,
        name: record.name,
        kind: record.kind,
        bytes: record.bytes,
        digest: record.digest,
        chars: record.extract.chars,
        truncated: record.extract.truncated === true,
      })),
    })
    const context = sections.join('\n\n')
    const text = `${input.text}\n\n<!-- pobuddy:attachments\n${manifest}\n-->\n${context}\n<!-- /pobuddy:attachments -->`
    return { submission: { text, attachments: records, context }, records }
  }

  /** 首次提交后绑定：状态置 bound，并生成会话视图（只读、硬链接）。 */
  async bind(records: readonly UploadRecord[]): Promise<void> {
    const now = this.now()
    for (const record of records) {
      if (record.state === 'bound') await this.ensureView(record)
      else {
        const bound: UploadRecord = { ...record, state: 'bound', boundAt: now }
        await this.store.update(bound)
        await this.ensureView(bound)
      }
    }
  }

  /** staged 超期回收；对象只在没有记录引用时删除（digest 跨会话共享）。 */
  async sweepStaged(): Promise<number> {
    const now = Date.parse(this.now())
    const all = await this.store.listAll()
    const expired = all.filter(
      (record) =>
        record.state === 'staged' && now - Date.parse(record.createdAt) > this.limits.stagedTtlMs,
    )
    if (expired.length === 0) return 0
    for (const record of expired) {
      await this.store.delete(record.id)
      await rm(join(this.root, 'views', record.sessionId, record.id), { recursive: true, force: true })
      this.log(`upload.gc id=${record.id} session=${record.sessionId}`)
    }
    const remaining = await this.store.listAll()
    const referenced = new Set(remaining.map((record) => record.digest))
    for (const record of expired) {
      if (referenced.has(record.digest)) continue
      const hex = record.digest.slice('sha256:'.length)
      await rm(join(this.root, 'objects', hex.slice(0, 2), hex), { force: true })
      await rm(join(this.root, 'normalized', hex.slice(0, 2), `${hex}-${IMAGE_NORMALIZATION_VERSION}`), { force: true })
      await rm(join(this.root, 'request-images', hex.slice(0, 2), hex), { recursive: true, force: true })
      await rm(join(this.root, 'extracted', `${hex}-${EXTRACT_VERSION}.md`), { force: true })
    }
    return expired.length
  }

  async close(): Promise<void> {
    await this.store.close()
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private async assertQuota(owner: string, bytes: number): Promise<void> {
    const records = await this.store.listByOwner(owner)
    const used = records.reduce((sum, record) => sum + record.bytes, 0)
    if (used + bytes > this.limits.memberQuotaBytes) {
      throw new PobuddyError(
        'UPLOAD_QUOTA_EXCEEDED',
        `附件空间已用尽（已用 ${formatBytes(used)}，上限 ${formatBytes(this.limits.memberQuotaBytes)}）`,
      )
    }
  }

  private async writeExtract(hex: string, text: string): Promise<void> {
    const dir = join(this.root, 'extracted')
    const target = join(dir, `${hex}-${EXTRACT_VERSION}.md`)
    const temp = `${target}.${process.pid}.tmp`
    await writeFile(temp, text, 'utf8')
    await rename(temp, target)
  }

  /** 完整解码一次并产出归一化产物；源图已合规时不产生额外副本。 */
  private async decodeImageRecord(
    content: Buffer,
  ): Promise<{ readonly info: UploadImageInfo; readonly normalized: Buffer | null }> {
    const decoded = await decodeImage(content, {
      maxEdge: this.limits.imageMaxEdge,
      maxPixels: this.limits.imageMaxPixels,
    })
    const normalized = await normalizeImage(content, decoded)
    if (!normalized.changed) {
      return { info: { width: decoded.width, height: decoded.height }, normalized: null }
    }
    return {
      info: {
        width: decoded.width,
        height: decoded.height,
        normalized: {
          width: normalized.width,
          height: normalized.height,
          bytes: normalized.data.byteLength,
          mime: normalized.mime,
        },
      },
      normalized: normalized.data,
    }
  }

  private async writeNormalized(hex: string, data: Buffer): Promise<void> {
    const dir = join(this.root, 'normalized', hex.slice(0, 2))
    await mkdir(dir, { recursive: true })
    const target = join(dir, `${hex}-${IMAGE_NORMALIZATION_VERSION}`)
    const temp = `${target}.${process.pid}.tmp`
    await writeFile(temp, data)
    await rename(temp, target)
  }

  private async ensureView(record: UploadRecord): Promise<void> {
    const dir = join(this.root, 'views', record.sessionId, record.id)
    await mkdir(dir, { recursive: true })
    const target = join(dir, record.name)
    const source = await this.contentPath(record)
    const exists = await stat(target).then(() => true).catch(() => false)
    if (exists) return
    try {
      await link(source, target)
    } catch {
      await copyFile(source, target)
    }
  }
}

export function toAttachmentRef(record: UploadRecord): UserAttachmentRef {
  return {
    id: record.id,
    name: record.name,
    mime: record.mime,
    kind: record.kind,
    bytes: record.bytes,
    digest: record.digest,
    extract: record.extract,
    ...(record.image === undefined ? {} : { image: record.image }),
  }
}

export function sanitizeFileName(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const cleaned = base.length === 0 ? 'file' : base
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned
}

function limitForName(name: string, limits: AttachmentLimits): number {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  if (ext === 'zip') return limits.maxArchiveBytes
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp') return limits.maxImageBytes
  // 提前用较大的上限接收，最终按检测结果复核；避免把已压缩包误判为超大文本。
  return Math.max(limits.maxFileBytes, limits.maxArchiveBytes)
}

function kindLabel(kind: UploadRecord['kind']): string {
  if (kind === 'text') return '文本'
  if (kind === 'image') return '图片'
  if (kind === 'office') return 'Office 文档'
  if (kind === 'archive') return '压缩包'
  return '文件'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
