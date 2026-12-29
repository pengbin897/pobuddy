import { PobuddyError } from '@pobuddy/protocol'

/**
 * 类型探测（设计 §6.1）。
 *
 * 扩展名只作提示，最终类型由魔数判定：`.exe` 改名 `.txt` 会在文本解码阶段被拒，
 * Office/压缩包按 ZIP/OLE 魔数判定，图片按文件头取尺寸。
 */
export type DetectedKind = 'text' | 'image' | 'office' | 'archive' | 'unsupported'

export type OfficeFlavor = 'docx' | 'xlsx' | 'pptx'
export type ArchiveFlavor = 'zip' | 'tar' | 'tgz'

export interface Detection {
  readonly kind: DetectedKind
  readonly mime: string
  readonly office?: OfficeFlavor
  readonly archive?: ArchiveFlavor
  readonly image?: { readonly width: number; readonly height: number }
  /** 声明为 OOXML 但魔数是 OLE：加密或旧格式。 */
  readonly encrypted?: boolean
}

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'log', 'yaml', 'yml', 'xml', 'html', 'htm',
  'ts', 'js', 'mjs', 'cjs', 'py', 'java', 'go', 'rs', 'sql', 'sh', 'bash', 'zsh', 'ini', 'conf', 'toml',
  'svg', 'css', 'scss', 'less', 'c', 'h', 'cpp', 'hpp', 'rb', 'php', 'kt', 'swift',
])

const OFFICE_MIME: Record<OfficeFlavor, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

const TEXT_MIME: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  jsonl: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  html: 'text/html',
  htm: 'text/html',
  xml: 'text/xml',
  svg: 'image/svg+xml',
}

export function extensionOf(name: string): string {
  const base = name.toLowerCase().replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1)
}

export function detectUpload(input: {
  readonly name: string
  readonly prefix: Buffer
  readonly limits: { readonly imageMaxEdge: number; readonly imageMaxPixels: number }
}): Detection {
  const ext = extensionOf(input.name)
  const prefix = input.prefix

  if (isZip(prefix)) {
    if (ext === 'docx' || ext === 'docm') return { kind: 'office', mime: OFFICE_MIME.docx, office: 'docx' }
    if (ext === 'xlsx' || ext === 'xlsm') return { kind: 'office', mime: OFFICE_MIME.xlsx, office: 'xlsx' }
    if (ext === 'pptx' || ext === 'pptm') return { kind: 'office', mime: OFFICE_MIME.pptx, office: 'pptx' }
    return { kind: 'archive', mime: 'application/zip', archive: 'zip' }
  }
  if (isOle(prefix)) {
    // 加密的 OOXML 与旧版 Office 都落在 OLE 容器：不解析、明确拒绝。
    if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx' || ext === 'docm' || ext === 'xlsm' || ext === 'pptm') {
      return { kind: 'unsupported', mime: 'application/x-ole-storage', encrypted: true }
    }
    return { kind: 'unsupported', mime: 'application/x-ole-storage' }
  }
  if (isGzip(prefix)) {
    if (ext === 'tgz' || ext === 'tar.gz' || input.name.toLowerCase().endsWith('.tar.gz')) {
      return { kind: 'archive', mime: 'application/gzip', archive: 'tgz' }
    }
    return { kind: 'archive', mime: 'application/gzip', archive: 'tgz' }
  }
  if (isTar(prefix)) return { kind: 'archive', mime: 'application/x-tar', archive: 'tar' }

  const image = imageInfo(prefix)
  if (image !== null) {
    if (ext === 'svg') return textDetection(ext)
    if (image.width > input.limits.imageMaxEdge || image.height > input.limits.imageMaxEdge) {
      throw new PobuddyError('UPLOAD_TOO_LARGE', `图片尺寸超限（单边上限 ${input.limits.imageMaxEdge}px）`)
    }
    if (image.width * image.height > input.limits.imageMaxPixels) {
      throw new PobuddyError('UPLOAD_TOO_LARGE', '图片像素总量超限')
    }
    return {
      kind: 'image',
      mime: IMAGE_MIME[image.format] ?? 'application/octet-stream',
      image: { width: image.width, height: image.height },
    }
  }

  if (ext === 'pdf' || ext === 'doc' || ext === 'xls' || ext === 'ppt' || ext === 'rar' || ext === '7z') {
    throw new PobuddyError(
      'UPLOAD_UNSUPPORTED_TYPE',
      ext === 'pdf' ? '暂不支持 PDF，请上传文本或 Office 文件' : '暂不支持该格式，请另存为 .docx/.xlsx/.pptx 或文本',
    )
  }

  if (looksLikeText(prefix)) return textDetection(ext)
  throw new PobuddyError('UPLOAD_UNSUPPORTED_TYPE', '无法识别的文件类型，请上传文本、图片、Office 或压缩包')
}

function textDetection(ext: string): Detection {
  if (!TEXT_EXTENSIONS.has(ext) && ext !== '') {
    // 没有对应扩展名时仍按文本处理：魔数/内容已判定为文本，扩展名只影响 MIME。
    return { kind: 'text', mime: 'text/plain' }
  }
  return { kind: 'text', mime: TEXT_MIME[ext] ?? 'text/plain' }
}

function isZip(prefix: Buffer): boolean {
  return prefix.length >= 4 && prefix[0] === 0x50 && prefix[1] === 0x4b && (prefix[2] === 0x03 || prefix[2] === 0x05)
}

function isOle(prefix: Buffer): boolean {
  return (
    prefix.length >= 8 &&
    prefix[0] === 0xd0 &&
    prefix[1] === 0xcf &&
    prefix[2] === 0x11 &&
    prefix[3] === 0xe0 &&
    prefix[4] === 0xa1 &&
    prefix[5] === 0xb1 &&
    prefix[6] === 0x1a &&
    prefix[7] === 0xe1
  )
}

function isGzip(prefix: Buffer): boolean {
  return prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b
}

function isTar(prefix: Buffer): boolean {
  return prefix.length >= 262 && prefix.subarray(257, 262).toString('latin1') === 'ustar'
}

/** 文本判定：前 8 KiB 无 NUL，且控制字符占比低。 */
export function looksLikeText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8192)
  if (sample.includes(0)) return false
  let control = 0
  for (const byte of sample) {
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control += 1
  }
  return sample.length === 0 || control / sample.length < 0.02
}

export function imageInfo(
  buffer: Buffer,
): { format: string; width: number; height: number } | null {
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { format: 'png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return { format: 'gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    const size = jpegSize(buffer)
    return size === null ? null : { format: 'jpeg', ...size }
  }
  if (
    buffer.length >= 16 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    const size = webpSize(buffer)
    return size === null ? null : { format: 'webp', ...size }
  }
  return null
}

function jpegSize(buffer: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1] as number
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    offset += 2 + length
  }
  return null
}

function webpSize(buffer: Buffer): { width: number; height: number } | null {
  const chunk = buffer.subarray(12, 16).toString('latin1')
  if (chunk === 'VP8X' && buffer.length >= 30) {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8L' && buffer.length >= 25) {
    const bits = buffer.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
  }
  if (chunk === 'VP8 ' && buffer.length >= 30) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
  }
  return null
}
