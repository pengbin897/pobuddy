import { gunzipSync } from 'node:zlib'
import { PobuddyError } from '@pobuddy/protocol'
import { decodeEntities, decodeText, normalizeText, truncateChars } from './text.ts'
import { extensionOf } from './detect.ts'
import { readTarEntries } from './tar.ts'
import {
  isZipDirectory,
  isZipEncrypted,
  isZipSymlink,
  readZipEntries,
  readZipEntry,
  safeEntryName,
  type ZipEntry,
} from './zip.ts'
import { DEFAULT_LIMITS, type AttachmentLimits } from './types.ts'

/** 提取器版本：升级必须改版本号，旧会话仍按旧 sidecar 重放。 */
export const EXTRACT_VERSION = 'pobuddy-extract-1'

export interface ExtractionResult {
  readonly status: 'ready' | 'failed' | 'skipped'
  readonly version: string
  readonly text: string
  readonly chars: number
  readonly truncated: boolean
  readonly error?: { readonly code: string; readonly message: string }
}

export class ExtractionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ExtractionError'
    this.code = code
  }
}

const SKIPPED: ExtractionResult = {
  status: 'skipped',
  version: EXTRACT_VERSION,
  text: '',
  chars: 0,
  truncated: false,
}

export function extractUpload(input: {
  readonly kind: 'text' | 'image' | 'office' | 'archive' | 'unsupported'
  readonly office?: 'docx' | 'xlsx' | 'pptx'
  readonly archive?: 'zip' | 'tar' | 'tgz'
  readonly name: string
  readonly buffer: Buffer
  readonly limits: AttachmentLimits
}): ExtractionResult {
  if (input.kind === 'image') return SKIPPED
  if (input.kind === 'unsupported') return SKIPPED
  try {
    const raw =
      input.kind === 'text'
        ? extractPlainText(input.buffer, input.limits)
        : input.kind === 'office'
          ? extractOffice(input.buffer, input.office, input.limits)
          : extractArchive(input.buffer, input.archive, input.name, input.limits)
    const truncated = truncateChars(raw, input.limits.maxTextChars)
    return {
      status: 'ready',
      version: EXTRACT_VERSION,
      text: truncated.text,
      chars: truncated.text.length,
      truncated: truncated.truncated,
    }
  } catch (error) {
    // 保留稳定错误码（如 UPLOAD_DECODE_FAILED / UPLOAD_ARCHIVE_UNSAFE），
    // 端侧据此给出"另存为 UTF-8""重新打包"这类可行动提示。
    const code =
      error instanceof ExtractionError
        ? error.code
        : error instanceof PobuddyError
          ? error.code
          : 'UPLOAD_EXTRACT_FAILED'
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: 'failed',
      version: EXTRACT_VERSION,
      text: '',
      chars: 0,
      truncated: false,
      error: { code, message },
    }
  }
}

function extractPlainText(buffer: Buffer, _limits: AttachmentLimits): string {
  return normalizeText(decodeText(buffer))
}

function extractOffice(
  buffer: Buffer,
  flavor: 'docx' | 'xlsx' | 'pptx' | undefined,
  limits: AttachmentLimits,
): string {
  if (flavor === undefined) throw new ExtractionError('UPLOAD_UNSUPPORTED_TYPE', '无法识别 Office 文件类型')
  let entries: ZipEntry[]
  try {
    entries = readZipEntries(buffer)
  } catch (error) {
    throw error instanceof PobuddyError
      ? new ExtractionError(error.code, error.message)
      : new ExtractionError('UPLOAD_EXTRACT_FAILED', 'Office 文件结构损坏')
  }
  const byName = new Map<string, ZipEntry>()
  for (const entry of entries) {
    const name = safeEntryName(entry.name)
    if (name !== null) byName.set(name, entry)
  }
  if (!byName.has('[Content_Types].xml')) {
    throw new ExtractionError('UPLOAD_EXTRACT_FAILED', '不是有效的 Office（OOXML）文件')
  }
  const read = (name: string): string => {
    const entry = byName.get(name)
    if (entry === undefined) return ''
    try {
      return readZipEntry(buffer, entry, limits.archiveMaxEntryBytes).toString('utf8')
    } catch {
      return ''
    }
  }
  if (flavor === 'docx') {
    const parts = ['word/document.xml']
    for (const name of byName.keys()) {
      if (/^word\/(header|footer|footnotes|endnotes)\d*\.xml$/.test(name)) parts.push(name)
    }
    return parts
      .map((name) => wordXmlToText(read(name)))
      .filter((text) => text.trim().length > 0)
      .join('\n\n')
  }
  if (flavor === 'xlsx') return xlsxToText(read, byName, limits)
  return pptxToText(read, byName, limits)
}

/** DOCX：段落换行、单元格制表符；批注/词汇表不读。 */
function wordXmlToText(xml: string): string {
  if (xml.length === 0) return ''
  const text = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
  return normalizeText(decodeEntities(text))
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const XLSX_MAX_ROWS = 200
const XLSX_MAX_COLS = 50

function xlsxToText(
  read: (name: string) => string,
  byName: Map<string, ZipEntry>,
  limits: AttachmentLimits,
): string {
  const shared: string[] = []
  const sharedXml = read('xl/sharedStrings.xml')
  for (const match of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push(textOfXml(match[1] ?? ''))
  }
  const names: string[] = []
  for (const match of read('xl/workbook.xml').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)) {
    names.push(decodeEntities(match[1] ?? ''))
  }
  const sheets = [...byName.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((left, right) => sheetIndex(left) - sheetIndex(right))
  const blocks: string[] = []
  for (const [index, name] of sheets.entries()) {
    const rows = sheetRows(read(name), shared, limits)
    if (rows.length === 0) continue
    blocks.push(`## 工作表：${names[index] ?? `Sheet${index + 1}`}\n${rows.join('\n')}`)
  }
  if (blocks.length === 0) throw new ExtractionError('UPLOAD_EXTRACT_FAILED', 'Excel 文件没有可读取的内容')
  return blocks.join('\n\n')
}

function sheetIndex(name: string): number {
  const match = /sheet(\d+)\.xml$/.exec(name)
  return match === null ? 0 : Number(match[1])
}

function sheetRows(xml: string, shared: readonly string[], limits: AttachmentLimits): string[] {
  const rows: string[] = []
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (rows.length >= XLSX_MAX_ROWS) break
    const cells: string[] = []
    for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      if (cells.length >= XLSX_MAX_COLS) break
      const attrs = cellMatch[1] ?? ''
      const body = cellMatch[2] ?? ''
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? ''
      const column = columnIndex(/\br="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? '')
      if (column > cells.length && column < XLSX_MAX_COLS) {
        while (cells.length < column) cells.push('')
      }
      cells.push(cellValue(type, body, shared, limits))
    }
    if (cells.some((cell) => cell.length > 0)) rows.push(cells.join('\t'))
  }
  return rows
}

function cellValue(type: string, body: string, shared: readonly string[], _limits: AttachmentLimits): string {
  if (type === 's') {
    const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
    const index = Number.parseInt(raw, 10)
    return Number.isFinite(index) ? shared[index] ?? '' : ''
  }
  if (type === 'inlineStr') return textOfXml(body)
  const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
  return decodeEntities(value).replace(/[\t\r\n]+/g, ' ')
}

function columnIndex(letters: string): number {
  if (letters.length === 0) return 0
  let value = 0
  for (const char of letters) value = value * 26 + (char.charCodeAt(0) - 64)
  return value - 1
}

/** PPTX：按 slide 顺序输出正文，幻灯片之间用分节标题隔开。 */
function pptxToText(
  read: (name: string) => string,
  byName: Map<string, ZipEntry>,
  limits: AttachmentLimits,
): string {
  const slides = [...byName.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((left, right) => sheetIndex(left) - sheetIndex(right))
  const blocks: string[] = []
  for (const [index, name] of slides.entries()) {
    const xml = read(name)
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((match) => decodeEntities(match[1] ?? ''))
    if (texts.length === 0) continue
    blocks.push(`## 幻灯片 ${index + 1}\n${texts.join('\n')}`)
    if (blocks.join('\n').length > limits.maxTextChars) break
  }
  if (blocks.length === 0) throw new ExtractionError('UPLOAD_EXTRACT_FAILED', 'PPT 文件没有可读取的文字')
  return blocks.join('\n\n')
}

function textOfXml(xml: string): string {
  return decodeEntities(xml.replace(/<[^>]+>/g, '')).trim()
}

function extractArchive(
  buffer: Buffer,
  flavor: 'zip' | 'tar' | 'tgz' | undefined,
  name: string,
  limits: AttachmentLimits,
): string {
  const archiveName = name.replace(/[\r\n]/g, ' ')
  if (flavor === 'tar' || flavor === 'tgz') {
    const tarBuffer = flavor === 'tgz' ? gunzipSafe(buffer) : buffer
    const entries = readTarEntries(tarBuffer)
    if (entries.length > limits.archiveMaxEntries) {
      throw new ExtractionError('UPLOAD_ARCHIVE_UNSAFE', `压缩包条目过多（上限 ${limits.archiveMaxEntries}）`)
    }
    return renderEntries(
      archiveName,
      entries.map((entry) => ({
        name: entry.name,
        size: entry.size,
        read: () => tarBuffer.subarray(entry.offset, entry.offset + entry.size),
      })),
      buffer.length,
      limits,
    )
  }
  const entries = readZipEntries(buffer)
  if (entries.length > limits.archiveMaxEntries) {
    throw new ExtractionError('UPLOAD_ARCHIVE_UNSAFE', `压缩包条目过多（上限 ${limits.archiveMaxEntries}）`)
  }
  const files: { name: string; size: number; read: () => Buffer }[] = []
  for (const entry of entries) {
    if (isZipEncrypted(entry)) throw new ExtractionError('UPLOAD_ENCRYPTED', '压缩包内含加密条目')
    if (isZipSymlink(entry) || isZipDirectory(entry)) continue
    const safe = safeEntryName(entry.name)
    if (safe === null) continue
    files.push({
      name: safe,
      size: entry.size,
      read: () => readZipEntry(buffer, entry, limits.archiveMaxEntryBytes),
    })
  }
  return renderEntries(archiveName, files, buffer.length, limits)
}

function renderEntries(
  archiveName: string,
  entries: readonly { name: string; size: number; read: () => Buffer }[],
  compressedBytes: number,
  limits: AttachmentLimits,
): string {
  const blocks: string[] = [`# 压缩包：${archiveName}`]
  let total = 0
  let budget = limits.maxTextChars
  for (const entry of entries) {
    if (entry.size > limits.archiveMaxEntryBytes) {
      throw new ExtractionError('UPLOAD_ARCHIVE_UNSAFE', `压缩包条目过大：${entry.name}`)
    }
    total += entry.size
    if (total > limits.archiveMaxTotalBytes) {
      throw new ExtractionError('UPLOAD_ARCHIVE_UNSAFE', '解压总量超限')
    }
    if (compressedBytes > 0 && total / compressedBytes > limits.archiveMaxRatio) {
      throw new ExtractionError('UPLOAD_ARCHIVE_UNSAFE', '压缩比异常，疑似压缩炸弹')
    }
    if (budget <= 0) {
      blocks.push(`## ${entry.name}（因上下文预算未展开，可下载查看）`)
      continue
    }
    const route = routeEntry(entry.name, entry.read)
    if (route === null) {
      blocks.push(`## ${entry.name}（${formatBytes(entry.size)}，未展开）`)
      continue
    }
    const section = `## ${entry.name}（${route.label}，${formatBytes(entry.size)}）\n${route.text}`
    const clipped = truncateChars(section, budget)
    blocks.push(clipped.text)
    budget -= clipped.text.length
    if (clipped.truncated) break
  }
  return blocks.join('\n\n')
}

function routeEntry(
  name: string,
  read: () => Buffer,
): { label: string; text: string } | null {
  const ext = extensionOf(name)
  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') {
    const buffer = read()
    const flavor = ext === 'docx' ? 'docx' : ext === 'xlsx' ? 'xlsx' : 'pptx'
    return { label: 'Office', text: extractOffice(buffer, flavor, DEFAULT_LIMITS) }
  }
  if (ext === 'zip' || ext === 'tgz' || ext === 'tar' || ext === 'gz' || ext === 'rar' || ext === '7z') return null
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp') return null
  const buffer = read()
  try {
    return { label: '文本', text: normalizeText(decodeText(buffer)) }
  } catch {
    return null
  }
}

function gunzipSafe(buffer: Buffer): Buffer {
  try {
    return gunzipSync(buffer, { maxOutputLength: 200 * 1024 * 1024 })
  } catch (error) {
    throw new ExtractionError('UPLOAD_EXTRACT_FAILED', `gzip 解压失败：${error instanceof Error ? error.message : ''}`)
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

