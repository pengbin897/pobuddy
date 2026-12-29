import { PobuddyError } from '@pobuddy/protocol'
import sharp from 'sharp'

/**
 * 图片完整解码与 provider 无关归一化（设计 §6.3 图片）。
 *
 * 两件事必须分开：
 *   1. `decodeImage()` 完整解码一次，确认字节真的是声明的格式，并拿到 EXIF
 *      旋转后的感知尺寸；只改扩展名或伪造头部的文件在这一步被拒。
 *   2. `normalizeImage()` 产出长边与字节都受限的 8-bit sRGB 单帧图；已经
 *      合规的源图按原字节通过，不做无意义的重编码。
 *
 * 归一化产物 provider 无关；按模型路由再派生的请求版本见 `request.ts`。
 */

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** 归一化后允许的编码：动画与透明走 WebP，其余走 JPEG。 */
export type NormalizedMime = 'image/png' | 'image/jpeg' | 'image/webp'

export interface DecodedImage {
  readonly mime: ImageMime
  /** EXIF 旋转后的感知宽高。 */
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
  readonly animated: boolean
  /** 携带 EXIF/XMP/ICC/注释等元数据：必须重编码剥离。 */
  readonly carriesMetadata: boolean
  readonly depth: string
  readonly space: string
}

export interface NormalizedImage {
  readonly data: Buffer
  readonly mime: NormalizedMime
  readonly width: number
  readonly height: number
  /** 源图被缩放或重编码时为 true。 */
  readonly changed: boolean
}

export interface NormalizationPolicy {
  /** 长边上限。 */
  readonly maxEdge?: number
  /** 编码后字节上限。 */
  readonly maxBytes?: number
  /** 解码后像素总量上限。 */
  readonly maxPixels?: number
}

/** 归一化版本；参与缓存路径，改编码参数必须提升。 */
export const IMAGE_NORMALIZATION_VERSION = 'image-v1'

export const NORMALIZE_MAX_EDGE = 2048
export const NORMALIZE_MAX_BYTES = 4 * 1024 * 1024
export const NORMALIZE_MAX_PIXELS = 4_194_304

/** 质量阶梯：取第一个满足字节上限的档位，都不满足时保留最小的。 */
const QUALITY_LADDER = [90, 82, 74, 66, 58, 50] as const

const MIME_BY_FORMAT: Record<string, ImageMime> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

const EXTENSION_BY_MIME: Record<NormalizedMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

export function extensionForMime(mime: NormalizedMime): string {
  return EXTENSION_BY_MIME[mime]
}

export function isImageMime(mime: string): mime is ImageMime {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif'
}

/**
 * 解码并发闸门：完整解码会分配整幅像素缓冲，40MP 单张就是 160MB；
 * 多个大图同时上传不能一起解。
 */
const DECODE_CONCURRENCY = 2
let decoding = 0
const decodeWaiters: (() => void)[] = []

/** `sharp` 用 `export =` 导出，命名空间类型只能从这里取。 */
type SharpMetadata = Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>

async function withDecodeSlot<T>(task: () => Promise<T>): Promise<T> {
  if (decoding >= DECODE_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      decodeWaiters.push(resolve)
    })
  }
  decoding += 1
  try {
    return await task()
  } finally {
    decoding -= 1
    decodeWaiters.shift()?.()
  }
}

function carriesMetadata(metadata: SharpMetadata): boolean {
  return (
    metadata.exif !== undefined ||
    metadata.xmp !== undefined ||
    metadata.iptc !== undefined ||
    metadata.icc !== undefined ||
    metadata.hasProfile === true ||
    metadata.comments !== undefined ||
    metadata.orientation !== undefined
  )
}

/**
 * 完整解码一张图并返回可发送的事实。
 *
 * 只读头部无法排除损坏或伪造：`raw().toBuffer()` 才是解码器真正认可的证据。
 * 尺寸检查放在完整解码之前，超限图不会分配像素缓冲。
 */
export async function decodeImage(
  data: Buffer,
  limits: { readonly maxEdge: number; readonly maxPixels: number },
): Promise<DecodedImage> {
  const image = sharp(data, { failOn: 'error', limitInputPixels: false })
  let metadata: SharpMetadata
  try {
    metadata = await withDecodeSlot(() => image.metadata())
  } catch (error) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片无法解码，请重新导出后再上传')
  }
  const mime = MIME_BY_FORMAT[metadata.format ?? '']
  if (mime === undefined) {
    throw new PobuddyError('UPLOAD_UNSUPPORTED_TYPE', '仅支持 PNG/JPEG/WebP/GIF 图片')
  }
  const oriented = metadata.autoOrient
  const width = oriented?.width ?? metadata.width ?? 0
  const height = oriented?.height ?? metadata.height ?? 0
  if (width <= 0 || height <= 0) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片尺寸无法识别，请重新导出后再上传')
  }
  if (width > limits.maxEdge || height > limits.maxEdge) {
    throw new PobuddyError('UPLOAD_TOO_LARGE', `图片尺寸超限（单边上限 ${limits.maxEdge}px）`)
  }
  if (width * height > limits.maxPixels) {
    throw new PobuddyError('UPLOAD_TOO_LARGE', '图片像素总量超限')
  }
  try {
    await withDecodeSlot(() => image.raw().toBuffer())
  } catch (error) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片数据损坏，请重新导出后再上传')
  }
  return {
    mime,
    width,
    height,
    hasAlpha: metadata.hasAlpha === true,
    animated: (metadata.pages ?? 1) > 1,
    carriesMetadata: carriesMetadata(metadata),
    depth: metadata.depth ?? 'uchar',
    space: metadata.space ?? 'srgb',
  }
}

/** 等比缩到像素预算内，再限制长边；不会放大。 */
export function boundedDimensions(
  width: number,
  height: number,
  maxEdge: number,
  maxPixels: number,
): { width: number; height: number } {
  let scaled = { width, height }
  const pixels = width * height
  if (pixels > maxPixels) {
    const scale = Math.sqrt(maxPixels / pixels)
    scaled = {
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
    }
  }
  const longEdge = Math.max(scaled.width, scaled.height)
  if (longEdge <= maxEdge) return scaled
  const scale = maxEdge / longEdge
  return {
    width: Math.max(1, Math.floor(scaled.width * scale)),
    height: Math.max(1, Math.floor(scaled.height * scale)),
  }
}

function canPassThrough(
  decoded: DecodedImage,
  bytes: number,
  maxEdge: number,
  maxPixels: number,
  maxBytes: number,
): boolean {
  return (
    decoded.mime !== 'image/gif' &&
    !decoded.animated &&
    !decoded.carriesMetadata &&
    decoded.depth === 'uchar' &&
    decoded.space === 'srgb' &&
    bytes <= maxBytes &&
    decoded.width * decoded.height <= maxPixels &&
    Math.max(decoded.width, decoded.height) <= maxEdge
  )
}

export async function encodeWithinLimit(
  data: Buffer,
  target: { readonly width: number; readonly height: number },
  hasAlpha: boolean,
  maxBytes: number,
): Promise<Buffer> {
  const prepared = sharp(data, { failOn: 'error', limitInputPixels: false })
    .rotate()
    .toColourspace('srgb')
    .resize({ width: target.width, height: target.height, fit: 'inside', withoutEnlargement: true })
  let smallest: Buffer | null = null
  for (const quality of QUALITY_LADDER) {
    const encoded = hasAlpha
      ? await prepared.clone().webp({ quality, effort: 4, alphaQuality: 100 }).toBuffer()
      : await prepared.clone().jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:2:0' }).toBuffer()
    if (smallest === null || encoded.byteLength < smallest.byteLength) smallest = encoded
    if (encoded.byteLength <= maxBytes) return encoded
  }
  return smallest as Buffer
}

/**
 * 产出 provider 无关的规范化图。
 *
 * 已经干净的 PNG/JPEG/WebP（非动画、无元数据、8-bit sRGB、在上限内）原样通过；
 * 其余重编码为 WebP（保留透明/首帧）或 JPEG。所有档位都超字节上限时保留最小的
 * 一档——provider 侧的字节上限由请求版本继续约束。
 */
export async function normalizeImage(
  data: Buffer,
  decoded: DecodedImage,
  policy: NormalizationPolicy = {},
): Promise<NormalizedImage> {
  const maxEdge = policy.maxEdge ?? NORMALIZE_MAX_EDGE
  const maxBytes = policy.maxBytes ?? NORMALIZE_MAX_BYTES
  const maxPixels = policy.maxPixels ?? NORMALIZE_MAX_PIXELS
  if (canPassThrough(decoded, data.byteLength, maxEdge, maxPixels, maxBytes)) {
    return {
      data,
      mime: decoded.mime as NormalizedMime,
      width: decoded.width,
      height: decoded.height,
      changed: false,
    }
  }
  const target = boundedDimensions(decoded.width, decoded.height, maxEdge, maxPixels)
  const hasAlpha = decoded.hasAlpha || decoded.mime === 'image/gif'
  try {
    const encoded = await withDecodeSlot(() => encodeWithinLimit(data, target, hasAlpha, maxBytes))
    return {
      data: encoded,
      mime: hasAlpha ? 'image/webp' : 'image/jpeg',
      width: target.width,
      height: target.height,
      changed: true,
    }
  } catch (error) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片无法转换为可发送的格式，请重新导出后再上传')
  }
}

/** 已归一化字节的只读探测：确认尺寸未超出预期，不重复完整解码。 */
export async function probeImage(data: Buffer): Promise<{
  readonly mime: NormalizedMime
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
} | null> {
  try {
    const metadata = await sharp(data, { failOn: 'error', limitInputPixels: false }).metadata()
    const mime = MIME_BY_FORMAT[metadata.format ?? '']
    const width = metadata.autoOrient?.width ?? metadata.width ?? 0
    const height = metadata.autoOrient?.height ?? metadata.height ?? 0
    if (mime === undefined || mime === 'image/gif' || width <= 0 || height <= 0) return null
    return { mime, width, height, hasAlpha: metadata.hasAlpha === true }
  } catch {
    return null
  }
}
