import type {
  Bullet,
  ChartSeries,
  ChartSpec,
  DocxBlock,
  DocxSpec,
  LintIssue,
  OfficeSpec,
  PptxSpec,
  SheetColumn,
  SheetSpec,
  Slide,
  XlsxSpec,
} from './types.ts'

export const MAX_SPEC_BYTES = 512 * 1024
export const MAX_SLIDES = 30
export const MAX_BLOCKS = 80
export const MAX_SHEETS = 10
export const MAX_SHEET_ROWS = 5_000
export const MAX_SHEET_CELLS = 50_000
export const MAX_TITLE_CHARS = 60
export const MAX_BULLET_CHARS = 120
export const MAX_CELL_CHARS = 500
export const MAX_PAGE_BULLETS = 6
export const MAX_COLUMN_BULLETS = 4
export const MAX_TABLE_COLUMNS = 6
export const MAX_PAGE_TABLE_ROWS = 8
export const MAX_CHART_SERIES = 4
export const MAX_CHART_CATEGORIES = 12
export const DEFAULT_THEME = 'gov-blue'

const SLIDE_LAYOUTS = new Set(['cover', 'section', 'bullets', 'two-column', 'table', 'summary', 'chart', 'image'])
const DOCX_BLOCKS = new Set(['heading', 'paragraph', 'bullets', 'numbers', 'table', 'pagebreak', 'quote'])
const CHART_TYPES = new Set(['bar', 'line', 'pie'])

export interface ValidateOptions {
  /** 部署侧主题白名单；缺省只允许 `gov-blue`。 */
  readonly themeWhitelist?: readonly string[]
}

export interface ValidateResult {
  readonly spec?: OfficeSpec
  /** 无 error 级问题时为 true。 */
  readonly ok: boolean
  readonly issues: readonly LintIssue[]
}

class IssueSink {
  readonly issues: LintIssue[] = []

  error(path: string, code: LintIssue['code'], message: string): void {
    this.issues.push({ path, code, severity: 'error', message })
  }

  warn(path: string, code: LintIssue['code'], message: string): void {
    this.issues.push({ path, code, severity: 'warning', message })
  }

  get hasError(): boolean {
    return this.issues.some((issue) => issue.severity === 'error')
  }
}

export function normalizeText(value: string): string {
  return value.normalize('NFC').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function joinPath(base: string, segment: string): string {
  return base === '/' || base.length === 0 ? `/${segment}` : `${base}/${segment}`
}

function checkKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  sink: IssueSink,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) sink.error(joinPath(path, key), 'SPEC_INVALID', `unknown field "${key}"`)
  }
}

function readString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  sink: IssueSink,
  options: { required?: boolean; max?: number; title?: boolean } = {},
): string | undefined {
  const raw = value[key]
  if (raw === undefined) {
    if (options.required === true) sink.error(path, 'SPEC_INVALID', `"${key}" is required`)
    return undefined
  }
  if (typeof raw !== 'string') {
    sink.error(path, 'SPEC_INVALID', `"${key}" must be a string`)
    return undefined
  }
  const text = normalizeText(raw).trim()
  if (options.required === true && text.length === 0) {
    sink.error(path, 'SPEC_INVALID', `"${key}" must not be empty`)
    return undefined
  }
  if (options.max !== undefined && text.length > options.max) {
    if (options.title === true) {
      sink.error(path, 'TITLE_TOO_LONG', `title exceeds ${options.max} characters`)
    } else {
      sink.warn(path, 'TEXT_OVERFLOW', `text exceeds ${options.max} characters (${text.length})`)
    }
  }
  return text
}

function readOptionalBoolean(value: Record<string, unknown>, key: string, path: string, sink: IssueSink): boolean | undefined {
  const raw = value[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') {
    sink.error(path, 'SPEC_INVALID', `"${key}" must be a boolean`)
    return undefined
  }
  return raw
}

function readOptionalInteger(
  value: Record<string, unknown>,
  key: string,
  path: string,
  sink: IssueSink,
  min: number,
  max: number,
): number | undefined {
  const raw = value[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    sink.error(path, 'SPEC_INVALID', `"${key}" must be an integer in [${min}, ${max}]`)
    return undefined
  }
  return raw
}

function readBullets(
  value: Record<string, unknown>,
  key: string,
  path: string,
  sink: IssueSink,
  maxItems: number,
): Bullet[] {
  const raw = value[key]
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    sink.error(path, 'SPEC_INVALID', `"${key}" must be an array`)
    return []
  }
  if (raw.length === 0) sink.warn(path, 'EMPTY_SLOT', `${key} is empty`)
  if (raw.length > maxItems) {
    sink.warn(path, 'TOO_MANY_BULLETS', `${key} has ${raw.length} items (max ${maxItems})`)
  }
  const bullets: Bullet[] = []
  raw.forEach((item, index) => {
    const itemPath = `${path}/${index}`
    if (!isRecord(item)) {
      sink.error(itemPath, 'SPEC_INVALID', 'bullet must be an object')
      return
    }
    checkKeys(item, new Set(['text', 'level', 'emphasis']), itemPath, sink)
    const text = readString(item, 'text', `${itemPath}/text`, sink, { required: true, max: MAX_BULLET_CHARS })
    if (text === undefined) return
    const level = readOptionalInteger(item, 'level', `${itemPath}/level`, sink, 0, 2) as 0 | 1 | 2 | undefined
    const emphasis = readOptionalBoolean(item, 'emphasis', `${itemPath}/emphasis`, sink)
    bullets.push({
      text,
      ...(level === undefined ? {} : { level }),
      ...(emphasis === undefined ? {} : { emphasis }),
    })
  })
  return bullets
}

function readTwoColumn(value: Record<string, unknown>, key: string, path: string, sink: IssueSink): { heading?: string; bullets: Bullet[] } | undefined {
  const raw = value[key]
  if (!isRecord(raw)) {
    sink.error(path, 'SPEC_INVALID', `"${key}" must be an object`)
    return undefined
  }
  checkKeys(raw, new Set(['heading', 'bullets']), path, sink)
  const heading = readString(raw, 'heading', `${path}/heading`, sink, { max: MAX_TITLE_CHARS, title: true })
  const bullets = readBullets(raw, 'bullets', `${path}/bullets`, sink, MAX_COLUMN_BULLETS)
  return {
    ...(heading === undefined ? {} : { heading }),
    bullets,
  }
}

function readTable(
  value: Record<string, unknown>,
  path: string,
  sink: IssueSink,
): { columns: string[]; rows: string[][] } {
  const rawColumns = value['columns']
  const columns: string[] = []
  if (!Array.isArray(rawColumns) || rawColumns.length === 0) {
    sink.error(`${path}/columns`, 'SPEC_INVALID', '"columns" must be a non-empty array')
  } else {
    if (rawColumns.length > MAX_TABLE_COLUMNS) {
      sink.warn(`${path}/columns`, 'TABLE_TOO_WIDE', `table has ${rawColumns.length} columns (max ${MAX_TABLE_COLUMNS})`)
    }
    rawColumns.forEach((column, index) => {
      if (typeof column !== 'string') {
        sink.error(`${path}/columns/${index}`, 'SPEC_INVALID', 'column must be a string')
        return
      }
      columns.push(normalizeText(column).trim())
    })
  }
  const rawRows = value['rows']
  const rows: string[][] = []
  if (!Array.isArray(rawRows)) {
    sink.error(`${path}/rows`, 'SPEC_INVALID', '"rows" must be an array')
    return { columns, rows }
  }
  if (rawRows.length === 0) sink.warn(`${path}/rows`, 'EMPTY_SLOT', 'table has no rows')
  if (rawRows.length > MAX_PAGE_TABLE_ROWS) {
    sink.warn(`${path}/rows`, 'TABLE_TOO_WIDE', `table has ${rawRows.length} rows; only the first ${MAX_PAGE_TABLE_ROWS} are rendered`)
  }
  rawRows.forEach((row, rowIndex) => {
    const rowPath = `${path}/rows/${rowIndex}`
    if (!Array.isArray(row)) {
      sink.error(rowPath, 'SPEC_INVALID', 'row must be an array')
      return
    }
    if (columns.length > 0 && row.length !== columns.length) {
      sink.error(rowPath, 'SPEC_INVALID', `row has ${row.length} cells; expected ${columns.length}`)
    }
    const cells: string[] = []
    row.forEach((cell, cellIndex) => {
      if (typeof cell !== 'string' && typeof cell !== 'number') {
        sink.error(`${rowPath}/${cellIndex}`, 'SPEC_INVALID', 'cell must be a string or number')
        return
      }
      const text = normalizeText(String(cell))
      if (text.length > MAX_CELL_CHARS) {
        sink.warn(`${rowPath}/${cellIndex}`, 'TABLE_TOO_WIDE', `cell exceeds ${MAX_CELL_CHARS} characters`)
      }
      cells.push(text)
    })
    rows.push(cells)
  })
  return { columns, rows }
}

function readChart(value: Record<string, unknown>, path: string, sink: IssueSink): ChartSpec | undefined {
  const raw = value['chart']
  if (!isRecord(raw)) {
    sink.error(path, 'SPEC_INVALID', '"chart" must be an object')
    return undefined
  }
  checkKeys(raw, new Set(['type', 'categories', 'series']), path, sink)
  const type = readString(raw, 'type', `${path}/type`, sink, { required: true })
  if (type === undefined || !CHART_TYPES.has(type)) {
    sink.error(`${path}/type`, 'SPEC_INVALID', 'chart type must be bar|line|pie')
    return undefined
  }
  const rawCategories = raw['categories']
  const categories: string[] = []
  if (!Array.isArray(rawCategories) || rawCategories.length === 0) {
    sink.error(`${path}/categories`, 'SPEC_INVALID', '"categories" must be a non-empty array')
  } else {
    if (rawCategories.length > MAX_CHART_CATEGORIES) {
      sink.warn(`${path}/categories`, 'CHART_TOO_MANY_SERIES', `chart has ${rawCategories.length} categories (max ${MAX_CHART_CATEGORIES})`)
    }
    rawCategories.forEach((category, index) => {
      if (typeof category !== 'string') {
        sink.error(`${path}/categories/${index}`, 'SPEC_INVALID', 'category must be a string')
        return
      }
      categories.push(normalizeText(category))
    })
  }
  const rawSeries = raw['series']
  const series: ChartSeries[] = []
  if (!Array.isArray(rawSeries) || rawSeries.length === 0) {
    sink.error(`${path}/series`, 'SPEC_INVALID', '"series" must be a non-empty array')
  } else {
    if (rawSeries.length > MAX_CHART_SERIES) {
      sink.warn(`${path}/series`, 'CHART_TOO_MANY_SERIES', `chart has ${rawSeries.length} series (max ${MAX_CHART_SERIES})`)
    }
    rawSeries.forEach((item, seriesIndex) => {
      const seriesPath = `${path}/series/${seriesIndex}`
      if (!isRecord(item)) {
        sink.error(seriesPath, 'SPEC_INVALID', 'series must be an object')
        return
      }
      checkKeys(item, new Set(['name', 'values']), seriesPath, sink)
      const name = readString(item, 'name', `${seriesPath}/name`, sink, { required: true, max: MAX_TITLE_CHARS })
      const rawValues = item['values']
      const values: number[] = []
      if (!Array.isArray(rawValues)) {
        sink.error(`${seriesPath}/values`, 'SPEC_INVALID', '"values" must be an array')
        return
      }
      rawValues.forEach((rawValue, valueIndex) => {
        if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
          sink.error(`${seriesPath}/values/${valueIndex}`, 'SPEC_INVALID', 'value must be a finite number')
          return
        }
        values.push(rawValue)
      })
      if (categories.length > 0 && values.length !== categories.length) {
        sink.error(
          `${seriesPath}/values`,
          'CHART_LENGTH_MISMATCH',
          `series has ${values.length} values; expected ${categories.length}`,
        )
      }
      if (name === undefined) return
      series.push({ name, values })
    })
  }
  if (type === 'pie' && series.length > 1) {
    sink.warn(`${path}/series`, 'CHART_TOO_MANY_SERIES', 'pie chart renders only the first series')
  }
  return { type: type as ChartSpec['type'], categories, series }
}

function readSlide(raw: unknown, path: string, sink: IssueSink): Slide | undefined {
  if (!isRecord(raw)) {
    sink.error(path, 'SPEC_INVALID', 'slide must be an object')
    return undefined
  }
  const layout = readString(raw, 'layout', `${path}/layout`, sink, { required: true })
  if (layout === undefined) return undefined
  if (!SLIDE_LAYOUTS.has(layout)) {
    sink.error(`${path}/layout`, 'UNSUPPORTED_BLOCK', `unsupported layout "${layout}"`)
    return undefined
  }
  const title = readString(raw, 'title', `${path}/title`, sink, {
    required: true,
    max: MAX_TITLE_CHARS,
    title: true,
  })
  const base = title === undefined ? undefined : { title }
  switch (layout) {
    case 'cover': {
      checkKeys(raw, new Set(['layout', 'title', 'subtitle', 'date', 'presenter']), path, sink)
      const subtitle = readString(raw, 'subtitle', `${path}/subtitle`, sink, { max: MAX_TITLE_CHARS })
      const date = readString(raw, 'date', `${path}/date`, sink, { max: 40 })
      const presenter = readString(raw, 'presenter', `${path}/presenter`, sink, { max: 40 })
      if (base === undefined) return undefined
      return {
        layout: 'cover',
        ...base,
        ...(subtitle === undefined ? {} : { subtitle }),
        ...(date === undefined ? {} : { date }),
        ...(presenter === undefined ? {} : { presenter }),
      }
    }
    case 'section': {
      checkKeys(raw, new Set(['layout', 'title', 'index']), path, sink)
      const index = readOptionalInteger(raw, 'index', `${path}/index`, sink, 1, 99)
      if (base === undefined) return undefined
      return { layout: 'section', ...base, ...(index === undefined ? {} : { index }) }
    }
    case 'bullets': {
      checkKeys(raw, new Set(['layout', 'title', 'bullets', 'note']), path, sink)
      const bullets = readBullets(raw, 'bullets', `${path}/bullets`, sink, MAX_PAGE_BULLETS)
      const note = readString(raw, 'note', `${path}/note`, sink, { max: 500 })
      if (base === undefined) return undefined
      return { layout: 'bullets', ...base, bullets, ...(note === undefined ? {} : { note }) }
    }
    case 'two-column': {
      checkKeys(raw, new Set(['layout', 'title', 'left', 'right']), path, sink)
      const left = readTwoColumn(raw, 'left', `${path}/left`, sink)
      const right = readTwoColumn(raw, 'right', `${path}/right`, sink)
      if (base === undefined || left === undefined || right === undefined) return undefined
      return { layout: 'two-column', ...base, left, right }
    }
    case 'table': {
      checkKeys(raw, new Set(['layout', 'title', 'columns', 'rows', 'note']), path, sink)
      const table = readTable(raw, path, sink)
      const note = readString(raw, 'note', `${path}/note`, sink, { max: 500 })
      if (base === undefined) return undefined
      return { layout: 'table', ...base, ...table, ...(note === undefined ? {} : { note }) }
    }
    case 'summary': {
      checkKeys(raw, new Set(['layout', 'title', 'points']), path, sink)
      const points = readBullets(raw, 'points', `${path}/points`, sink, MAX_PAGE_BULLETS)
      if (base === undefined) return undefined
      return { layout: 'summary', ...base, points }
    }
    case 'chart': {
      checkKeys(raw, new Set(['layout', 'title', 'chart']), path, sink)
      const chart = readChart(raw, path, sink)
      if (base === undefined || chart === undefined) return undefined
      return { layout: 'chart', ...base, chart }
    }
    case 'image': {
      checkKeys(raw, new Set(['layout', 'title', 'image']), path, sink)
      const rawImage = raw['image']
      if (!isRecord(rawImage)) {
        sink.error(`${path}/image`, 'SPEC_INVALID', '"image" must be an object')
        return undefined
      }
      checkKeys(rawImage, new Set(['blobId', 'alt', 'fit']), `${path}/image`, sink)
      const blobId = readString(rawImage, 'blobId', `${path}/image/blobId`, sink, { required: true, max: 120 })
      const alt = readString(rawImage, 'alt', `${path}/image/alt`, sink, { max: MAX_TITLE_CHARS })
      const fit = readString(rawImage, 'fit', `${path}/image/fit`, sink)
      if (fit !== undefined && fit !== 'contain' && fit !== 'cover') {
        sink.error(`${path}/image/fit`, 'SPEC_INVALID', 'fit must be contain|cover')
      }
      if (base === undefined || blobId === undefined) return undefined
      return {
        layout: 'image',
        ...base,
        image: {
          blobId,
          ...(alt === undefined ? {} : { alt }),
          ...(fit === undefined || (fit !== 'contain' && fit !== 'cover') ? {} : { fit }),
        },
      }
    }
    default:
      return undefined
  }
}

interface SpecBase {
  readonly specVersion: 1
  readonly title: string
  readonly author?: string
  readonly theme: string
  readonly locale?: string
  readonly meta?: Record<string, string>
}

function validatePptx(body: Record<string, unknown>, base: SpecBase, sink: IssueSink): PptxSpec | undefined {
  checkKeys(body, new Set(['specVersion', 'kind', 'title', 'author', 'theme', 'locale', 'meta', 'slides']), '/', sink)
  const rawSlides = body['slides']
  if (!Array.isArray(rawSlides) || rawSlides.length === 0) {
    sink.error('/slides', 'SPEC_INVALID', '"slides" must be a non-empty array')
    return undefined
  }
  if (rawSlides.length > MAX_SLIDES) {
    sink.error('/slides', 'LIMIT_EXCEEDED', `slides exceed ${MAX_SLIDES}`)
  }
  const slides: Slide[] = []
  rawSlides.forEach((raw, index) => {
    const slide = readSlide(raw, `/slides/${index}`, sink)
    if (slide !== undefined) slides.push(slide)
  })
  for (let index = 1; index < slides.length; index += 1) {
    const previous = slides[index - 1]?.title
    const current = slides[index]?.title
    if (previous !== undefined && current !== undefined && previous === current) {
      sink.warn(`/slides/${index}/title`, 'DUPLICATE_TITLE', `title repeats slide ${index - 1}`)
    }
  }
  if (slides.length === 0) return undefined
  return { ...base, specVersion: 1, kind: 'pptx', slides } as PptxSpec
}

function validateDocx(body: Record<string, unknown>, base: SpecBase, sink: IssueSink): DocxSpec | undefined {
  checkKeys(body, new Set(['specVersion', 'kind', 'title', 'author', 'theme', 'locale', 'meta', 'blocks']), '/', sink)
  const rawBlocks = body['blocks']
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    sink.error('/blocks', 'SPEC_INVALID', '"blocks" must be a non-empty array')
    return undefined
  }
  if (rawBlocks.length > MAX_BLOCKS) {
    sink.error('/blocks', 'LIMIT_EXCEEDED', `blocks exceed ${MAX_BLOCKS}`)
  }
  const blocks: DocxBlock[] = []
  let lastHeading = 0
  rawBlocks.forEach((raw, index) => {
    const path = `/blocks/${index}`
    if (!isRecord(raw)) {
      sink.error(path, 'SPEC_INVALID', 'block must be an object')
      return
    }
    const type = readString(raw, 'type', `${path}/type`, sink, { required: true })
    if (type === undefined) return
    if (!DOCX_BLOCKS.has(type)) {
      sink.error(`${path}/type`, 'UNSUPPORTED_BLOCK', `unsupported block "${type}"`)
      return
    }
    switch (type) {
      case 'heading': {
        checkKeys(raw, new Set(['type', 'level', 'text']), path, sink)
        const level = readOptionalInteger(raw, 'level', `${path}/level`, sink, 1, 3)
        const text = readString(raw, 'text', `${path}/text`, sink, { required: true, max: MAX_TITLE_CHARS, title: true })
        if (level === undefined || text === undefined) return
        if (lastHeading === 0 && level !== 1) {
          sink.error(`${path}/level`, 'HEADING_ORDER', 'first heading must be level 1')
        } else if (lastHeading > 0 && level > lastHeading + 1) {
          sink.error(`${path}/level`, 'HEADING_ORDER', `heading jumps from ${lastHeading} to ${level}`)
        }
        lastHeading = level
        blocks.push({ type: 'heading', level: level as 1 | 2 | 3, text })
        return
      }
      case 'paragraph': {
        checkKeys(raw, new Set(['type', 'text', 'align']), path, sink)
        const text = readString(raw, 'text', `${path}/text`, sink, { required: true })
        const align = readString(raw, 'align', `${path}/align`, sink)
        if (align !== undefined && align !== 'left' && align !== 'center' && align !== 'justify') {
          sink.error(`${path}/align`, 'SPEC_INVALID', 'align must be left|center|justify')
        }
        if (text === undefined) return
        blocks.push({
          type: 'paragraph',
          text,
          ...(align === 'left' || align === 'center' || align === 'justify' ? { align } : {}),
        })
        return
      }
      case 'bullets':
      case 'numbers': {
        checkKeys(raw, new Set(['type', 'items']), path, sink)
        const items = readBullets(raw, 'items', `${path}/items`, sink, 20)
        blocks.push({ type, items })
        return
      }
      case 'table': {
        checkKeys(raw, new Set(['type', 'columns', 'rows', 'header']), path, sink)
        const table = readTable(raw, path, sink)
        const header = readOptionalBoolean(raw, 'header', `${path}/header`, sink)
        blocks.push({ type: 'table', ...table, ...(header === undefined ? {} : { header }) })
        return
      }
      case 'pagebreak': {
        checkKeys(raw, new Set(['type']), path, sink)
        blocks.push({ type: 'pagebreak' })
        return
      }
      case 'quote': {
        checkKeys(raw, new Set(['type', 'text']), path, sink)
        const text = readString(raw, 'text', `${path}/text`, sink, { required: true })
        if (text === undefined) return
        blocks.push({ type: 'quote', text })
        return
      }
      default:
        return
    }
  })
  if (blocks.length === 0) return undefined
  return { ...base, specVersion: 1, kind: 'docx', blocks } as DocxSpec
}

function validateSheetName(name: string): boolean {
  return name.length > 0 && name.length <= 31 && !/[\[\]:*?/\\]/.test(name)
}

function validateXlsx(body: Record<string, unknown>, base: SpecBase, sink: IssueSink): XlsxSpec | undefined {
  checkKeys(body, new Set(['specVersion', 'kind', 'title', 'author', 'theme', 'locale', 'meta', 'sheets']), '/', sink)
  const rawSheets = body['sheets']
  if (!Array.isArray(rawSheets) || rawSheets.length === 0) {
    sink.error('/sheets', 'SPEC_INVALID', '"sheets" must be a non-empty array')
    return undefined
  }
  if (rawSheets.length > MAX_SHEETS) {
    sink.error('/sheets', 'LIMIT_EXCEEDED', `sheets exceed ${MAX_SHEETS}`)
  }
  const sheets: SheetSpec[] = []
  const names = new Set<string>()
  let totalCells = 0
  rawSheets.forEach((raw, sheetIndex) => {
    const path = `/sheets/${sheetIndex}`
    if (!isRecord(raw)) {
      sink.error(path, 'SPEC_INVALID', 'sheet must be an object')
      return
    }
    checkKeys(raw, new Set(['name', 'freezeHeader', 'columns', 'rows']), path, sink)
    const name = readString(raw, 'name', `${path}/name`, sink, { required: true, max: 31 })
    if (name === undefined) return
    if (!validateSheetName(name)) {
      sink.error(`${path}/name`, 'SHEET_NAME_INVALID', 'sheet name is invalid (1..31 chars, no []:*?/\\\\)')
    }
    if (names.has(name.toLowerCase())) {
      sink.error(`${path}/name`, 'SHEET_NAME_INVALID', `duplicate sheet name "${name}"`)
    }
    names.add(name.toLowerCase())

    const freezeHeader = readOptionalBoolean(raw, 'freezeHeader', `${path}/freezeHeader`, sink)
    const rawColumns = raw['columns']
    const columns: SheetColumn[] = []
    if (!Array.isArray(rawColumns) || rawColumns.length === 0) {
      sink.error(`${path}/columns`, 'SPEC_INVALID', '"columns" must be a non-empty array')
    } else {
      rawColumns.forEach((item, columnIndex) => {
        const columnPath = `${path}/columns/${columnIndex}`
        if (!isRecord(item)) {
          sink.error(columnPath, 'SPEC_INVALID', 'column must be an object')
          return
        }
        checkKeys(item, new Set(['header', 'type', 'width']), columnPath, sink)
        const header = readString(item, 'header', `${columnPath}/header`, sink, { required: true, max: MAX_TITLE_CHARS })
        const type = readString(item, 'type', `${columnPath}/type`, sink, { required: true })
        const width = readOptionalInteger(item, 'width', `${columnPath}/width`, sink, 1, 255)
        if (header === undefined || type === undefined) return
        if (type !== 'text' && type !== 'number') {
          sink.error(`${columnPath}/type`, 'SPEC_INVALID', 'column type must be text|number')
          return
        }
        columns.push({ header, type, ...(width === undefined ? {} : { width }) })
      })
    }
    if (columns.length === 0) return

    const rawRows = raw['rows']
    if (!Array.isArray(rawRows)) {
      sink.error(`${path}/rows`, 'SPEC_INVALID', '"rows" must be an array')
      return
    }
    if (rawRows.length > MAX_SHEET_ROWS) {
      sink.error(`${path}/rows`, 'LIMIT_EXCEEDED', `sheet rows exceed ${MAX_SHEET_ROWS}`)
    }
    const rows: (readonly (string | number)[])[] = []
    rawRows.forEach((rawRow, rowIndex) => {
      const rowPath = `${path}/rows/${rowIndex}`
      if (!Array.isArray(rawRow)) {
        sink.error(rowPath, 'SPEC_INVALID', 'row must be an array')
        return
      }
      totalCells += rawRow.length
      if (rawRow.length !== columns.length) {
        sink.error(rowPath, 'SPEC_INVALID', `row has ${rawRow.length} cells; expected ${columns.length}`)
      }
      const cells: (string | number)[] = []
      rawRow.forEach((rawCell, cellIndex) => {
        const cellPath = `${rowPath}/${cellIndex}`
        const column = columns[cellIndex]
        if (typeof rawCell === 'string') {
          const text = normalizeText(rawCell)
          if (text.startsWith('=')) {
            sink.error(cellPath, 'FORMULA_NOT_ALLOWED', 'formula cells are not allowed; provide a value')
          }
          if (text.length > MAX_CELL_CHARS) {
            sink.warn(cellPath, 'TEXT_OVERFLOW', `cell exceeds ${MAX_CELL_CHARS} characters`)
          }
          if (column?.type === 'number' && text.trim().length > 0) {
            sink.error(cellPath, 'SPEC_INVALID', 'column type is number; cell must be a finite number')
          }
          cells.push(text)
          return
        }
        if (typeof rawCell === 'number' && Number.isFinite(rawCell)) {
          if (column?.type === 'text') {
            cells.push(String(rawCell))
          } else {
            cells.push(rawCell)
          }
          return
        }
        sink.error(cellPath, 'SPEC_INVALID', 'cell must be a string or finite number')
      })
      rows.push(cells)
    })
    sheets.push({
      name,
      ...(freezeHeader === undefined ? {} : { freezeHeader }),
      columns,
      rows,
    })
  })
  if (totalCells > MAX_SHEET_CELLS) {
    sink.error('/sheets', 'LIMIT_EXCEEDED', `total cells exceed ${MAX_SHEET_CELLS}`)
  }
  if (sheets.length === 0) return undefined
  return { ...base, specVersion: 1, kind: 'xlsx', sheets } as XlsxSpec
}

function readMeta(value: Record<string, unknown>, sink: IssueSink): Record<string, string> | undefined {
  const raw = value['meta']
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    sink.error('/meta', 'SPEC_INVALID', '"meta" must be an object')
    return undefined
  }
  const keys = Object.keys(raw)
  if (keys.length > 8) sink.error('/meta', 'SPEC_INVALID', 'meta supports at most 8 keys')
  const meta: Record<string, string> = {}
  for (const key of keys) {
    const item = raw[key]
    if (typeof item !== 'string') {
      sink.error(`/meta/${key}`, 'SPEC_INVALID', 'meta values must be strings')
      continue
    }
    if (key.length > 40 || item.length > 200) {
      sink.error(`/meta/${key}`, 'SPEC_INVALID', 'meta key/value is too long')
      continue
    }
    meta[key] = normalizeText(item)
  }
  return meta
}

/**
 * 校验 + 规范化 Spec。未知字段、类型错误、限额与 lint 规则统一产出 `issues`；
 * 有 error 级问题时调用方不得编译（`ok=false`）。
 */
export function validateSpec(input: unknown, options: ValidateOptions = {}): ValidateResult {
  const sink = new IssueSink()
  if (!isRecord(input)) {
    sink.error('/', 'SPEC_INVALID', 'spec must be a JSON object')
    return { ok: false, issues: sink.issues }
  }
  let encodedBytes: number
  try {
    encodedBytes = Buffer.byteLength(JSON.stringify(input), 'utf8')
  } catch {
    sink.error('/', 'SPEC_INVALID', 'spec is not JSON serializable')
    return { ok: false, issues: sink.issues }
  }
  if (encodedBytes > MAX_SPEC_BYTES) {
    sink.error('/', 'LIMIT_EXCEEDED', `spec exceeds ${MAX_SPEC_BYTES} bytes`)
    return { ok: false, issues: sink.issues }
  }

  if (input['specVersion'] !== 1) {
    sink.error('/specVersion', 'SPEC_INVALID', 'specVersion must be 1')
  }
  const kind = input['kind']
  if (kind !== 'pptx' && kind !== 'docx' && kind !== 'xlsx') {
    sink.error('/kind', 'SPEC_INVALID', 'kind must be pptx|docx|xlsx')
    return { ok: false, issues: sink.issues }
  }
  const title = readString(input, 'title', '/title', sink, {
    required: true,
    max: MAX_TITLE_CHARS,
    title: true,
  })
  const author = readString(input, 'author', '/author', sink, { max: 32 })
  const locale = readString(input, 'locale', '/locale', sink, { max: 20 })
  const theme = readString(input, 'theme', '/theme', sink, { max: 40 })
  const whitelist = options.themeWhitelist ?? [DEFAULT_THEME]
  const effectiveTheme = theme === undefined || theme.length === 0 ? DEFAULT_THEME : theme
  if (!whitelist.includes(effectiveTheme)) {
    sink.error('/theme', 'SPEC_INVALID', `theme "${effectiveTheme}" is not in the deployment whitelist`)
  }
  const meta = readMeta(input, sink)
  if (title === undefined) return { ok: false, issues: sink.issues }

  const base: SpecBase = {
    specVersion: 1,
    title,
    ...(author === undefined ? {} : { author }),
    theme: effectiveTheme,
    ...(locale === undefined ? {} : { locale }),
    ...(meta === undefined ? {} : { meta }),
  }
  const spec =
    kind === 'pptx'
      ? validatePptx(input, base, sink)
      : kind === 'docx'
        ? validateDocx(input, base, sink)
        : validateXlsx(input, base, sink)
  if (spec === undefined || sink.hasError) {
    return { ok: false, issues: sink.issues }
  }
  return { ok: true, spec, issues: sink.issues }
}

/** 只跑 lint（schema 已通过时用于渲染阶段补警告）。 */
export function lintSpec(spec: OfficeSpec): readonly LintIssue[] {
  const sink = new IssueSink()
  if (spec.kind === 'pptx') {
    for (let index = 0; index < spec.slides.length; index += 1) {
      const slide = spec.slides[index]
      if (slide === undefined) continue
      if (slide.layout === 'bullets' || slide.layout === 'summary') {
        const bullets = slide.layout === 'bullets' ? slide.bullets : slide.points
        checkOverflow(sink, `/slides/${index}`, bullets, 20, 11.5 * 72, 4.6 * 72)
      }
      if (slide.layout === 'two-column') {
        checkOverflow(sink, `/slides/${index}/left`, slide.left.bullets, 18, 5.2 * 72, 3.2 * 72)
        checkOverflow(sink, `/slides/${index}/right`, slide.right.bullets, 18, 5.2 * 72, 3.2 * 72)
      }
    }
  }
  if (spec.kind === 'docx') {
    // docx 由流式排版承载，长度问题交给 Word；这里只提示空段落。
    spec.blocks.forEach((block, index) => {
      if ((block.type === 'paragraph' || block.type === 'quote') && block.text.trim().length === 0) {
        sink.warn(`/blocks/${index}`, 'EMPTY_SLOT', 'empty paragraph')
      }
    })
  }
  return sink.issues
}

function estimateLines(text: string, fontSizePt: number, widthPt: number): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    // CJK / 全角标点按 1em，其余按 0.55em 估算。
    width += code >= 0x2e80 && code <= 0xffef ? fontSizePt : fontSizePt * 0.55
  }
  return Math.max(1, Math.ceil(width / Math.max(1, widthPt)))
}

function checkOverflow(
  sink: IssueSink,
  path: string,
  bullets: readonly Bullet[],
  fontSize: number,
  widthPt: number,
  heightPt: number,
): void {
  const lineHeight = fontSize * 1.35
  const capacity = Math.max(1, Math.floor(heightPt / lineHeight))
  let lines = 0
  bullets.forEach((bullet) => {
    lines += estimateLines(bullet.text, fontSize, widthPt)
  })
  if (lines > capacity) {
    sink.warn(path, 'TEXT_OVERFLOW', `estimated ${lines} lines exceed slot capacity ${capacity}`)
  }
}
