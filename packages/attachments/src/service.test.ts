import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { IMAGE_NORMALIZATION_VERSION } from './image.ts'
import { MemoryUploadStore } from './memory.ts'
import { UploadService } from './service.ts'
import type { AttachmentLimits } from './types.ts'

const temporary: string[] = []

afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true })
})

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

interface Harness {
  readonly service: UploadService
  readonly root: string
  readonly store: MemoryUploadStore
  readonly clock: { now: number }
}

async function harness(options: { limits?: Partial<AttachmentLimits> } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'pobuddy-uploads-'))
  temporary.push(root)
  const store = new MemoryUploadStore()
  const clock = { now: Date.parse('2026-01-01T00:00:00.000Z') }
  const service = new UploadService({
    store,
    root,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    now: () => new Date(clock.now).toISOString(),
    logger: () => undefined,
  })
  await service.init()
  return { service, root, store, clock }
}

async function* streamOf(buffer: Buffer, chunk = 5): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < buffer.length; offset += chunk) {
    yield buffer.subarray(offset, Math.min(offset + chunk, buffer.length))
  }
}

function receive(
  harnessed: Harness,
  input: { sessionId?: string; owner?: string; name?: string; bytes: Buffer; declaredMime?: string },
) {
  return harnessed.service.receive({
    sessionId: input.sessionId ?? 'sess-1',
    owner: input.owner ?? 'u-chen',
    name: input.name ?? 'notes.txt',
    ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
    stream: streamOf(input.bytes),
  })
}

const textBytes = (value: string): Buffer => Buffer.from(value, 'utf8')

describe('UploadService（设计 §6）', () => {
  it('文本上传：staged、按 sha256 存对象、提取 ready，同会话去重', async () => {
    const test = await harness()
    const first = await receive(test, { bytes: textBytes('第一段\n第二段') })

    expect(first.deduplicated).toBe(false)
    expect(first.record.state).toBe('staged')
    expect(first.record.kind).toBe('text')
    expect(first.record.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(first.record.extract.status).toBe('ready')
    expect(first.record.extract.chars).toBeGreaterThan(0)

    const hex = first.record.digest.slice('sha256:'.length)
    const objectPath = join(test.root, 'objects', hex.slice(0, 2), hex)
    expect(await readFile(objectPath, 'utf8')).toBe('第一段\n第二段')

    const again = await receive(test, { bytes: textBytes('第一段\n第二段') })
    expect(again.deduplicated).toBe(true)
    expect(again.record.id).toBe(first.record.id)
    expect(await test.service.list('sess-1', 'u-chen')).toHaveLength(1)
    // 同名不同内容不复用。
    const other = await receive(test, { bytes: textBytes('另一份内容') })
    expect(other.record.id).not.toBe(first.record.id)
  })

  it('归属校验：跨会话、跨成员读取一律 UPLOAD_NOT_FOUND', async () => {
    const test = await harness()
    const { record } = await receive(test, { bytes: textBytes('隔离') })

    await expect(test.service.require('u-he', 'sess-1', record.id)).rejects.toMatchObject({ code: 'UPLOAD_NOT_FOUND' })
    await expect(test.service.require('u-chen', 'sess-2', record.id)).rejects.toMatchObject({
      code: 'UPLOAD_NOT_FOUND',
    })
    expect(await test.service.list('sess-2', 'u-chen')).toEqual([])
  })

  it('装配：原文 + 清单标记 + 按预算截断，绑定后生成会话视图且不可按 staged 删除', async () => {
    const test = await harness({ limits: { perFileContextChars: 8, maxContextChars: 10 } })
    const a = await receive(test, { name: 'a.txt', bytes: textBytes('AAAAAAAAAAAAAAAA') })
    const b = await receive(test, { name: 'b.txt', bytes: textBytes('BBBBBBBBBBBBBBBB') })

    const assembled = await test.service.assemble({
      sessionId: 'sess-1',
      owner: 'u-chen',
      text: '请阅读附件',
      uploadIds: [a.record.id, b.record.id, a.record.id],
    })
    // 重复 id 去重，原文保留在最前，模型文本带固定标记。
    expect(assembled.records).toHaveLength(2)
    expect(assembled.submission.text.startsWith('请阅读附件')).toBe(true)
    expect(assembled.submission.text).toContain('<!-- pobuddy:attachments')
    expect(assembled.submission.context).toContain('a.txt')
    expect(assembled.submission.context).toContain('b.txt')
    expect(assembled.submission.context).toContain('（已截断）')
    // 单文件 8 字符上限 + 总预算 10：第二份只展开剩余 2 字符。
    expect(assembled.submission.context).toContain('AAAAAAAA')
    expect(assembled.submission.context).not.toContain('BBBB')

    await test.service.bind(assembled.records)
    const bound = await test.store.get(a.record.id)
    expect(bound?.state).toBe('bound')
    expect(bound?.boundAt).toBeDefined()

    const view = join(test.root, 'views', 'sess-1', a.record.id, 'a.txt')
    expect(await readFile(view, 'utf8')).toBe('AAAAAAAAAAAAAAAA')

    await expect(test.service.deleteStaged('u-chen', 'sess-1', a.record.id)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
  })

  it('配额与单条消息上限：写入前预扣，超限返回稳定错误码', async () => {
    const test = await harness({ limits: { memberQuotaBytes: 12, maxMessageBytes: 10 } })
    await receive(test, { name: 'a.txt', bytes: textBytes('12345678') })
    await expect(receive(test, { name: 'b.txt', bytes: textBytes('87654321') })).rejects.toMatchObject({
      code: 'UPLOAD_QUOTA_EXCEEDED',
    })

    const a = (await test.service.list('sess-1', 'u-chen'))[0]
    if (a === undefined) throw new Error('upload record missing')
    await expect(
      test.service.assemble({ sessionId: 'sess-1', owner: 'u-chen', text: 'x', uploadIds: [a.id] }),
    ).resolves.toBeDefined()
  })

  it('图片：完整解码记录尺寸，提交不再按视觉能力拒绝', async () => {
    const test = await harness()
    const image = await receive(test, { name: 'shot.png', bytes: PNG_1X1, declaredMime: 'image/png' })
    expect(image.record.kind).toBe('image')
    expect(image.record.mime).toBe('image/png')
    expect(image.record.extract.status).toBe('skipped')
    expect(image.record.image).toEqual({ width: 1, height: 1 })

    const assembled = await test.service.assemble({
      sessionId: 'sess-1',
      owner: 'u-chen',
      text: '看图',
      uploadIds: [image.record.id],
    })
    // 装配只写中性描述：能否看见由请求构建时的模型能力决定。
    expect(assembled.submission.context).toContain('图片附件')
    expect(assembled.submission.context).not.toContain('已作为图片附件发送')
  })

  it('图片归一化：大图缩到长边上限并重编码，元数据被剥离', async () => {
    const test = await harness()
    const wide = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#336699' } })
      .png()
      .toBuffer()
    const uploaded = await receive(test, { name: 'wide.png', bytes: wide, declaredMime: 'image/png' })

    expect(uploaded.record.image?.width).toBe(3000)
    expect(uploaded.record.image?.height).toBe(1500)
    const normalized = uploaded.record.image?.normalized
    if (normalized === undefined) throw new Error('归一化产物缺失')
    expect(Math.max(normalized.width, normalized.height)).toBe(2048)
    expect(normalized.mime).toBe('image/jpeg')

    const hex = uploaded.record.digest.slice('sha256:'.length)
    const stored = await readFile(join(test.root, 'normalized', hex.slice(0, 2), `${hex}-${IMAGE_NORMALIZATION_VERSION}`))
    const metadata = await sharp(stored).metadata()
    expect(metadata.exif).toBeUndefined()
    expect(metadata.icc).toBeUndefined()
  })

  it('图片请求版本：按路由目标降采样，缓存命中不重复编码', async () => {
    const test = await harness()
    const wide = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#804020' } })
      .png()
      .toBuffer()
    const uploaded = await receive(test, { name: 'photo.png', bytes: wide, declaredMime: 'image/png' })

    const small = await test.service.requestImage(uploaded.record, { imageMaxEdge: 512, imageMaxBytes: 256 * 1024 })
    expect(Math.max(small.width, small.height)).toBe(512)
    expect(small.bytes).toBeLessThanOrEqual(256 * 1024)

    const again = await test.service.requestImage(uploaded.record, { imageMaxEdge: 512, imageMaxBytes: 256 * 1024 })
    expect(again.variant).toBe(small.variant)
    expect(again.bytes).toBe(small.bytes)

    const larger = await test.service.requestImage(uploaded.record, { imageMaxEdge: 1024, imageMaxBytes: 256 * 1024 })
    expect(Math.max(larger.width, larger.height)).toBe(1024)
    expect(larger.variant).not.toBe(small.variant)
  })

  it('图片解码失败：伪造头部在落盘前被拒，不留对象', async () => {
    const test = await harness()
    // 头部是合法 PNG 的 IHDR，图像数据被破坏：只读头部能通过，完整解码不行。
    const broken = Buffer.concat([PNG_1X1.subarray(0, 33), Buffer.alloc(64, 0x7f)])
    await expect(receive(test, { name: 'broken.png', bytes: broken, declaredMime: 'image/png' })).rejects.toMatchObject({
      code: 'UPLOAD_DECODE_FAILED',
    })
    expect(await test.service.list('sess-1', 'u-chen')).toEqual([])
  })

  it('staged 回收：超期且无引用时删除记录与对象，bound 记录保留', async () => {
    const test = await harness({ limits: { stagedTtlMs: 1000 } })
    const staged = await receive(test, { name: 'tmp.txt', bytes: textBytes('临时') })
    const kept = await receive(test, { name: 'keep.txt', bytes: textBytes('长期') })
    await test.service.bind([kept.record])

    test.clock.now += 5000
    const swept = await test.service.sweepStaged()
    expect(swept).toBeGreaterThanOrEqual(1)

    expect(await test.store.get(staged.record.id)).toBeNull()
    expect(await test.store.get(kept.record.id)).not.toBeNull()
    const hex = staged.record.digest.slice('sha256:'.length)
    const objectPath = join(test.root, 'objects', hex.slice(0, 2), hex)
    expect(await stat(objectPath).then(() => true, () => false)).toBe(false)
  })

  it('提取失败：记录 extract=failed 并拒绝提交', async () => {
    const test = await harness()
    const broken = await receive(test, { name: 'broken.txt', bytes: Buffer.from([0xc3, 0x28]) })
    expect(broken.record.extract.status).toBe('failed')
    expect(broken.record.extract.error?.code).toBe('UPLOAD_DECODE_FAILED')

    await expect(
      test.service.assemble({ sessionId: 'sess-1', owner: 'u-chen', text: 'x', uploadIds: [broken.record.id] }),
    ).rejects.toMatchObject({ code: 'UPLOAD_EXTRACT_FAILED' })
  })
})
