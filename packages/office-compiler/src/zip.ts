import { deflateRawSync } from 'node:zlib'

/**
 * 确定性 ZIP 写入器（契约 §6.2）。
 *
 * 只依赖 `node:zlib`：条目顺序由调用方固定、`mtime` 固定 1980-01-01、不写 OS 属性、
 * 不写额外字段，因此同一输入在不同进程中产生同一字节流（同一 zlib 版本内）。
 */

export interface ZipEntry {
  readonly path: string
  readonly data: Uint8Array
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index] ?? 0
    crc = (crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const DOS_TIME = 0
/** 1980-01-01 00:00:00：day=1, month=1, year=1980（DOS 日期从 1980 起算）。 */
const DOS_DATE = 33
const VERSION = 20
const FLAG_UTF8 = 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8

interface PreparedEntry {
  readonly name: Buffer
  readonly data: Buffer
  readonly method: number
  readonly crc: number
  readonly compressed: Buffer
  readonly offset: number
}

export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  const seen = new Set<string>()
  const chunks: Buffer[] = []
  const prepared: PreparedEntry[] = []
  let offset = 0

  for (const entry of entries) {
    if (seen.has(entry.path)) throw new Error(`duplicate zip entry: ${entry.path}`)
    seen.add(entry.path)
    const name = Buffer.from(entry.path, 'utf8')
    const data = Buffer.from(entry.data)
    const crc = crc32(data)
    const deflated = deflateRawSync(data, { level: 9 })
    const useDeflate = deflated.byteLength < data.byteLength
    const compressed = useDeflate ? deflated : data
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(VERSION, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.byteLength, 18)
    local.writeUInt32LE(data.byteLength, 22)
    local.writeUInt16LE(name.byteLength, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, compressed)
    prepared.push({ name, data, method, crc, compressed, offset })
    offset += local.byteLength + name.byteLength + compressed.byteLength
  }

  const centralStart = offset
  for (const entry of prepared) {
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(VERSION, 4)
    central.writeUInt16LE(VERSION, 6)
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(entry.method, 10)
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(entry.crc, 16)
    central.writeUInt32LE(entry.compressed.byteLength, 20)
    central.writeUInt32LE(entry.data.byteLength, 24)
    central.writeUInt16LE(entry.name.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(entry.offset, 42)
    chunks.push(central, entry.name)
    offset += central.byteLength + entry.name.byteLength
  }
  const centralSize = offset - centralStart

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(prepared.length, 8)
  end.writeUInt16LE(prepared.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(centralStart, 16)
  end.writeUInt16LE(0, 20)
  chunks.push(end)

  return new Uint8Array(Buffer.concat(chunks))
}
