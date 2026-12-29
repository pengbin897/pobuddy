import { PobuddyError } from '@pobuddy/protocol'
import { safeEntryName } from './zip.ts'

/**
 * 最小 tar 读取器：只识别普通文件与目录，跳过 pax/长名扩展头。
 * gzip 由调用方先解一层（设计 §6.4：不递归嵌套压缩包）。
 */
export interface TarEntry {
  readonly name: string
  readonly size: number
  readonly offset: number
}

export function readTarEntries(buffer: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const rawName = readString(header, 0, 100)
    const size = readSize(header, 124, 12)
    const type = String.fromCharCode(header[156] ?? 0)
    const prefix = readString(header, 345, 155)
    const name = safeEntryName(prefix.length > 0 ? `${prefix}/${rawName}` : rawName)
    const dataOffset = offset + 512
    if (dataOffset + size > buffer.length) {
      throw new PobuddyError('UPLOAD_EXTRACT_FAILED', 'tar 结构损坏（条目越界）')
    }
    // 'x'/'g'/'L' 等扩展头只影响后续条目元数据，本实现不解析，直接跳过。
    if (type === '0' || type === '\u0000') {
      if (name !== null) entries.push({ name, size, offset: dataOffset })
    }
    offset = dataOffset + Math.ceil(size / 512) * 512
  }
  return entries
}

function readString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length)
  const end = slice.indexOf(0)
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8').trim()
}

function readSize(buffer: Buffer, start: number, length: number): number {
  const text = readString(buffer, start, length).replace(/[^0-7]/g, '')
  return text.length === 0 ? 0 : Number.parseInt(text, 8)
}
