import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PobuddyError } from '@pobuddy/protocol'
import {
  boundedDimensions,
  encodeWithinLimit,
  probeImage,
  type NormalizedMime,
} from './image.ts'

/**
 * 按模型路由派生的请求版本（设计 §6.3「视觉模型」）。
 *
 * 归一化产物是 provider 无关的；同一个附件发给不同模型时，目标尺寸与字节
 * 预算不同，因此请求版本必须单独派生并缓存。缓存键覆盖「变换版本 + 源摘要
 * + 目标尺寸 + 字节预算」，任何参数变化都会得到新版本，旧版本自然失效。
 */
export interface ImageRequestTarget {
  readonly width: number
  readonly height: number
  readonly maxBytes: number
}

/** 模型路由声明的图片参数；缺省按保守默认值处理。 */
export interface ImageRouteCapability {
  /** 总像素预算；省略表示不按像素压缩。 */
  readonly imagePixelBudget?: number
  /** 编码后字节目标。 */
  readonly imageMaxBytes?: number
  /** 单边上限。 */
  readonly imageMaxEdge?: number
}

export interface RequestImage {
  readonly data: Buffer
  readonly mime: NormalizedMime
  readonly width: number
  readonly height: number
  readonly bytes: number
  /** 派生的版本号，可用于日志与缓存诊断。 */
  readonly variant: string
}

/** 变换版本；参与缓存键，改编码参数必须提升。 */
export const REQUEST_IMAGE_TRANSFORM_VERSION = 'request-image-v1'
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_REQUEST_IMAGE_MAX_EDGE = 4096

/** 请求目标：先按像素预算等比压缩，再压长边，小图不放大。 */
export function requestImageTarget(
  source: { readonly width: number; readonly height: number },
  route: ImageRouteCapability = {},
): ImageRequestTarget {
  const maxEdge = route.imageMaxEdge ?? DEFAULT_REQUEST_IMAGE_MAX_EDGE
  const maxBytes = route.imageMaxBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES
  const budget = route.imagePixelBudget
  const scaled =
    budget === undefined || budget >= source.width * source.height
      ? { width: source.width, height: source.height }
      : boundedDimensions(source.width, source.height, Math.max(source.width, source.height), budget)
  const longEdge = Math.max(scaled.width, scaled.height)
  const capped =
    longEdge <= maxEdge
      ? scaled
      : {
          width: Math.max(1, Math.floor((scaled.width * maxEdge) / longEdge)),
          height: Math.max(1, Math.floor((scaled.height * maxEdge) / longEdge)),
        }
  return { width: Math.min(capped.width, source.width), height: Math.min(capped.height, source.height), maxBytes }
}

/** 缓存身份：源摘要 + 目标 + 变换版本，缺一不可。 */
export function requestImageVariantId(sourceDigest: string, target: ImageRequestTarget): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        transformVersion: REQUEST_IMAGE_TRANSFORM_VERSION,
        source: sourceDigest,
        width: target.width,
        height: target.height,
        maxBytes: target.maxBytes,
      }),
    )
    .digest('hex')
}

function cachePath(root: string, sourceDigest: string, variant: string): string {
  const hex = sourceDigest.slice('sha256:'.length)
  return join(root, 'request-images', hex.slice(0, 2), hex, variant)
}

async function readCached(path: string, target: ImageRequestTarget): Promise<RequestImage | null> {
  let data: Buffer
  try {
    data = await readFile(path)
  } catch {
    return null
  }
  const probed = await probeImage(data)
  if (probed === null) return null
  if (probed.width > target.width || probed.height > target.height) return null
  if (data.byteLength > target.maxBytes) return null
  return {
    data,
    mime: probed.mime,
    width: probed.width,
    height: probed.height,
    bytes: data.byteLength,
    variant: '',
  }
}

async function writeCached(path: string, data: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data, { mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * 读取（必要时生成）一张图在指定路由下的请求版本。
 *
 * 缓存命中只做头部探测，不复解像素；未命中才走缩放与质量阶梯。源图本身已经
 * 在目标尺寸与字节内时直接返回，不产生缓存副本。
 */
export async function readRequestImage(input: {
  readonly root: string
  readonly source: Buffer
  readonly sourceDigest: string
  readonly target: ImageRequestTarget
}): Promise<RequestImage> {
  const probed = await probeImage(input.source)
  if (probed === null) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片无法解码，请重新上传')
  }
  const variant = requestImageVariantId(input.sourceDigest, input.target)
  if (
    probed.width <= input.target.width &&
    probed.height <= input.target.height &&
    input.source.byteLength <= input.target.maxBytes
  ) {
    return {
      data: input.source,
      mime: probed.mime,
      width: probed.width,
      height: probed.height,
      bytes: input.source.byteLength,
      variant,
    }
  }
  const path = cachePath(input.root, input.sourceDigest, variant)
  const cached = await readCached(path, input.target)
  if (cached !== null) return { ...cached, variant }
  const encoded = await encodeWithinLimit(
    input.source,
    { width: input.target.width, height: input.target.height },
    probed.hasAlpha,
    input.target.maxBytes,
  )
  const generated = await probeImage(encoded)
  if (generated === null) {
    throw new PobuddyError('UPLOAD_DECODE_FAILED', '图片请求版本生成失败，请重新上传')
  }
  await writeCached(path, encoded)
  return {
    data: encoded,
    mime: generated.mime,
    width: generated.width,
    height: generated.height,
    bytes: encoded.byteLength,
    variant,
  }
}
