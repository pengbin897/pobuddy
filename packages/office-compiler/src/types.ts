/** Office 文档 Spec v1 的公共类型（契约：design/office-suite.md §4）。 */

export type OfficeKind = 'pptx' | 'docx' | 'xlsx'

export type LintCode =
  | 'SPEC_INVALID'
  | 'LIMIT_EXCEEDED'
  | 'UNSUPPORTED_BLOCK'
  | 'TEXT_OVERFLOW'
  | 'TOO_MANY_BULLETS'
  | 'TITLE_TOO_LONG'
  | 'EMPTY_SLOT'
  | 'DUPLICATE_TITLE'
  | 'TABLE_TOO_WIDE'
  | 'CHART_TOO_MANY_SERIES'
  | 'CHART_LENGTH_MISMATCH'
  | 'HEADING_ORDER'
  | 'SHEET_NAME_INVALID'
  | 'FORMULA_NOT_ALLOWED'

export type LintSeverity = 'error' | 'warning'

export interface LintIssue {
  readonly path: string
  readonly code: LintCode
  readonly severity: LintSeverity
  readonly message: string
}

export interface SpecMeta {
  readonly [key: string]: string
}

export interface BaseSpec {
  readonly specVersion: 1
  readonly title: string
  readonly author?: string
  readonly theme?: string
  readonly locale?: string
  readonly meta?: SpecMeta
}

export interface Bullet {
  readonly text: string
  readonly level?: 0 | 1 | 2
  readonly emphasis?: boolean
}

export interface CoverSlide {
  readonly layout: 'cover'
  readonly title: string
  readonly subtitle?: string
  readonly date?: string
  readonly presenter?: string
}

export interface SectionSlide {
  readonly layout: 'section'
  readonly title: string
  readonly index?: number
}

export interface BulletsSlide {
  readonly layout: 'bullets'
  readonly title: string
  readonly bullets: readonly Bullet[]
  readonly note?: string
}

export interface ColumnBlock {
  readonly heading?: string
  readonly bullets: readonly Bullet[]
}

export interface TwoColumnSlide {
  readonly layout: 'two-column'
  readonly title: string
  readonly left: ColumnBlock
  readonly right: ColumnBlock
}

export interface TableSlide {
  readonly layout: 'table'
  readonly title: string
  readonly columns: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly note?: string
}

export interface SummarySlide {
  readonly layout: 'summary'
  readonly title: string
  readonly points: readonly Bullet[]
}

export type ChartType = 'bar' | 'line' | 'pie'

export interface ChartSeries {
  readonly name: string
  readonly values: readonly number[]
}

export interface ChartSpec {
  readonly type: ChartType
  readonly categories: readonly string[]
  readonly series: readonly ChartSeries[]
}

export interface ChartSlide {
  readonly layout: 'chart'
  readonly title: string
  readonly chart: ChartSpec
}

export interface ImageSpec {
  readonly blobId: string
  readonly alt?: string
  readonly fit?: 'contain' | 'cover'
}

export interface ImageSlide {
  readonly layout: 'image'
  readonly title: string
  readonly image: ImageSpec
}

export type Slide =
  | CoverSlide
  | SectionSlide
  | BulletsSlide
  | TwoColumnSlide
  | TableSlide
  | SummarySlide
  | ChartSlide
  | ImageSlide

export interface PptxSpec extends BaseSpec {
  readonly kind: 'pptx'
  readonly slides: readonly Slide[]
}

export interface HeadingBlock {
  readonly type: 'heading'
  readonly level: 1 | 2 | 3
  readonly text: string
}

export interface ParagraphBlock {
  readonly type: 'paragraph'
  readonly text: string
  readonly align?: 'left' | 'center' | 'justify'
}

export interface ListBlock {
  readonly type: 'bullets' | 'numbers'
  readonly items: readonly Bullet[]
}

export interface DocxTableBlock {
  readonly type: 'table'
  readonly columns: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly header?: boolean
}

export interface PageBreakBlock {
  readonly type: 'pagebreak'
}

export interface QuoteBlock {
  readonly type: 'quote'
  readonly text: string
}

export type DocxBlock = HeadingBlock | ParagraphBlock | ListBlock | DocxTableBlock | PageBreakBlock | QuoteBlock

export interface DocxSpec extends BaseSpec {
  readonly kind: 'docx'
  readonly blocks: readonly DocxBlock[]
}

export type ColumnType = 'text' | 'number'

export interface SheetColumn {
  readonly header: string
  readonly type: ColumnType
  readonly width?: number
}

export type CellValue = string | number

export interface SheetSpec {
  readonly name: string
  readonly freezeHeader?: boolean
  readonly columns: readonly SheetColumn[]
  readonly rows: readonly (readonly CellValue[])[]
}

export interface XlsxSpec extends BaseSpec {
  readonly kind: 'xlsx'
  readonly sheets: readonly SheetSpec[]
}

export type OfficeSpec = PptxSpec | DocxSpec | XlsxSpec

export interface ImageAsset {
  readonly bytes: Uint8Array
  readonly mime: 'image/png' | 'image/jpeg' | 'image/webp'
}

export interface CompileAssets {
  readonly images?: Readonly<Record<string, ImageAsset>>
}

export interface CompileResult {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly extension: OfficeKind
  readonly pages: number
  readonly issues: readonly LintIssue[]
  /** 规范化 Spec 的 UTF-8 字节；用于 Spec 旁路存储与审计摘要。 */
  readonly canonicalSpec: Uint8Array
}
