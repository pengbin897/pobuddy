import { inflateRawSync } from 'node:zlib'
import { PobuddyError } from '@pobuddy/protocol'

/**
 * 最小 ZIP 读取器（设计 §6.4）。
 *
 * 只依赖 central directory 与 `zlib.inflateRawSync`，不引入第三方解包库：
 * 需要的能力只有"列出条目 + 解压单个 entry"，且必须能逐项施加限额。
 */
export interface ZipEntry {
  readonly name: string
  readonly method: number
  readonly flags: number
  readonly compressedSize: number
  readonly size: number
  readonly externalAttrs: number
  readonly localOffset: number
}

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

export function readZipEntries(buffer: Buffer): ZipEntry[] {
  const eocd = findEocd(buffer)
  if (eocd === null) throw new PobuddyError('UPLOAD_EXTRACT_FAILED', '压缩包结构损坏（找不到中央目录）')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new PobuddyError('UPLOAD_EXTRACT_FAILED', '暂不支持 ZIP64 压缩包')
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new PobuddyError('UPLOAD_EXTRACT_FAILED', '压缩包中央目录越界')
  }
  const entries: ZipEntry[] = []
  let offset = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL) {
      throw new PobuddyError('UPLOAD_EXTRACT_FAILED', '压缩包中央目录损坏')
    }
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const size = buffer.readUInt32LE(offset + 24)
    const nameLen = buffer.readUInt16LE(offset + 28)
    const extraLen = buffer.readUInt16LE(offset + 30)
    const commentLen = buffer.readUInt16LE(offset + 32)
    const externalAttrs = buffer.readUInt32LE(offset + 38)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    entries.push({ name, method, flags, compressedSize, size, externalAttrs, localOffset })
    offset += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export function isZipEncrypted(entry: ZipEntry): boolean {
  return (entry.flags & 0x1) !== 0
}

/** 符号链接 entry：不落盘、不解压（zip slip 的第二条路径）。 */
export function isZipSymlink(entry: ZipEntry): boolean {
  const mode = entry.externalAttrs >>> 16
  return (mode & 0o170000) === 0o120000
}

export function isZipDirectory(entry: ZipEntry): boolean {
  return entry.name.endsWith('/') || (entry.externalAttrs & 0x10) !== 0
}

export function readZipEntry(buffer: Buffer, entry: ZipEntry, maxBytes: number): Buffer {
  if (isZipEncrypted(entry)) throw new PobuddyError('UPLOAD_ENCRYPTED', `压缩包内含加密条目：${entry.name}`)
  if (entry.size > maxBytes) throw new PobuddyError('UPLOAD_ARCHIVE_UNSAFE', `压缩包条目过大：${entry.name}`)
  const offset = entry.localOffset
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL) {
    throw new PobuddyError('UPLOAD_EXTRACT_FAILED', `压缩包条目头损坏：${entry.name}`)
  }
  const nameLen = buffer.readUInt16LE(offset + 26)
  const extraLen = buffer.readUInt16LE(offset + 28)
  const start = offset + 30 + nameLen + extraLen
  const end = start + entry.compressedSize
  if (end > buffer.length) throw new PobuddyError('UPLOAD_EXTRACT_FAILED', `压缩包条目越界：${entry.name}`)
  const raw = buffer.subarray(start, end)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method !== 8) {
    throw new PobuddyError('UPLOAD_EXTRACT_FAILED', `不支持的压缩方式 ${entry.method}：${entry.name}`)
  }
  try {
    return inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) })
  } catch (error) {
    throw new PobuddyError('UPLOAD_EXTRACT_FAILED', `解压失败：${entry.name}`, { cause: error })
  }
}

/** 安全相对名：去绝对路径与 `..`，保留子目录结构用于展示。 */
export function safeEntryName(name: string): string | null {
  const cleaned = name.replace(/\\/g, '/').replace(/[\u0000-\u001f\u007f]/g, '')
  const segments: string[] = []
  for (const segment of cleaned.split('/')) {
    if (segment.length === 0 || segment === '.') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  if (segments.length === 0) return null
  return segments.join('/')
}

function findEocd(buffer: Buffer): number | null {
  const minOffset = Math.max(0, buffer.length - 65_557)
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD) return offset
  }
  return null
}
