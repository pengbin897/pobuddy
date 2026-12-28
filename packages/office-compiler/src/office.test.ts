import { describe, expect, it } from 'vitest'
import { inflateRawSync } from 'node:zlib'
import { canonicalJson, compileSpec, previewHtml, sha256Hex, validateSpec, writeZip } from './index.ts'

function unzipEntry(bytes: Uint8Array, path: string): Buffer {
  const buffer = Buffer.from(bytes)
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8')
    const dataStart = offset + 30 + nameLength + extraLength
    const data = buffer.subarray(dataStart, dataStart + compressedSize)
    offset = dataStart + compressedSize
    if (name !== path) continue
    return method === 8 ? inflateRawSync(data) : Buffer.from(data)
  }
  throw new Error(`zip entry not found: ${path}`)
}

const PPTX = {
  specVersion: 1,
  kind: 'pptx',
  title: '三季度治安态势分析',
  slides: [
    { layout: 'cover', title: '封面', subtitle: '副标题' },
    {
      layout: 'bullets',
      title: '要点',
      bullets: [{ text: '第一点' }, { text: '第二点', level: 1 }],
    },
    {
      layout: 'table',
      title: '数据',
      columns: ['月份', '案件量'],
      rows: [['7月', '120'], ['8月', '98']],
    },
  ],
} as const

function compile(input: unknown): Uint8Array {
  const result = validateSpec(input)
  expect(result.ok).toBe(true)
  expect(result.spec).toBeDefined()
  return compileSpec(result.spec!).bytes
}

describe('office-compiler', () => {
  it('同一 Spec 的字节输出可复现，包内条目顺序稳定', () => {
    const first = compile(PPTX)
    const second = compile(PPTX)
    expect(sha256Hex(first)).toBe(sha256Hex(second))
    expect(Buffer.from(first).subarray(0, 4).toString('hex')).toBe('504b0304')
    // zip 条目名按写入顺序出现：[Content_Types].xml 在首位。
    expect(Buffer.from(first).toString('latin1')).toContain('[Content_Types].xml')
  })

  it('zip 写入器对相同条目产生相同字节', () => {
    const entries = [
      { path: 'a.txt', data: new TextEncoder().encode('hello') },
      { path: 'b.txt', data: new TextEncoder().encode('world') },
    ]
    expect(Buffer.from(writeZip(entries)).equals(Buffer.from(writeZip(entries)))).toBe(true)
    expect(() => writeZip([entries[0]!, entries[0]!])).toThrow('duplicate zip entry')
  })

  it('规范化 JSON 按键排序，Spec digest 不受字段顺序影响', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}')
  })

  it('拒绝未知字段、超长标题与越界主题', () => {
    const unknown = validateSpec({ ...PPTX, extra: true })
    expect(unknown.ok).toBe(false)
    expect(unknown.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'SPEC_INVALID', path: '/extra' })]),
    )

    const longTitle = validateSpec({ ...PPTX, title: 'x'.repeat(61) })
    expect(longTitle.ok).toBe(false)
    expect(longTitle.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'TITLE_TOO_LONG' })]))

    const theme = validateSpec({ ...PPTX, theme: 'unknown' }, { themeWhitelist: ['gov-blue'] })
    expect(theme.ok).toBe(false)
    expect(theme.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/theme' })]))
  })

  it('lint 覆盖重复标题、表格过宽与图表长度不一致', () => {
    const duplicate = validateSpec({
      specVersion: 1,
      kind: 'pptx',
      title: '重复标题',
      slides: [
        { layout: 'cover', title: '同一标题' },
        { layout: 'cover', title: '同一标题' },
      ],
    })
    expect(duplicate.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_TITLE' })]))

    const wide = validateSpec({
      ...PPTX,
      slides: [
        {
          layout: 'table',
          title: '宽表',
          columns: ['1', '2', '3', '4', '5', '6', '7'],
          rows: [['a', 'b', 'c', 'd', 'e', 'f', 'g']],
        },
      ],
    })
    expect(wide.ok).toBe(true)
    expect(wide.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'TABLE_TOO_WIDE' })]))

    const chart = validateSpec({
      specVersion: 1,
      kind: 'pptx',
      title: '图表',
      slides: [
        {
          layout: 'chart',
          title: '趋势',
          chart: { type: 'bar', categories: ['7月', '8月'], series: [{ name: '案件量', values: [120] }] },
        },
      ],
    })
    expect(chart.ok).toBe(false)
    expect(chart.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CHART_LENGTH_MISMATCH' })]))
  })

  it('docx 标题跳级、xlsx 公式与非法表名被拒绝', () => {
    const docx = validateSpec({
      specVersion: 1,
      kind: 'docx',
      title: '通知',
      blocks: [{ type: 'heading', level: 2, text: '跳级' }],
    })
    expect(docx.ok).toBe(false)
    expect(docx.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'HEADING_ORDER' })]))

    const xlsx = validateSpec({
      specVersion: 1,
      kind: 'xlsx',
      title: '表格',
      sheets: [
        {
          name: '非法/名称',
          columns: [{ header: '值', type: 'text' }],
          rows: [['=SUM(A1:A2)']],
        },
      ],
    })
    expect(xlsx.ok).toBe(false)
    expect(xlsx.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'SHEET_NAME_INVALID' }),
        expect.objectContaining({ code: 'FORMULA_NOT_ALLOWED' }),
      ]),
    )
  })

  it('XML 文本做转义，非法字符被清理', () => {
    const bytes = compile({ ...PPTX, title: 'A<&>"B"' })
    expect(Buffer.from(bytes).toString('utf8')).not.toContain('<a:t>A<&>')
    const result = validateSpec({ ...PPTX, slides: [{ layout: 'cover', title: 'a\u0000b' }] })
    expect(result.ok).toBe(true)
    expect(result.spec?.kind).toBe('pptx')
    expect(result.spec?.kind === 'pptx' ? result.spec.slides[0]?.title : undefined).toBe('ab')
  })

  it('编译器生成的 chart 不含外部数据链接', () => {
    const bytes = compile({
      specVersion: 1,
      kind: 'pptx',
      title: '图表',
      slides: [
        {
          layout: 'chart',
          title: '趋势',
          chart: { type: 'bar', categories: ['7月', '8月'], series: [{ name: '案件量', values: [120, 98] }] },
        },
      ],
    })
    const text = unzipEntry(bytes, 'ppt/charts/chart1.xml').toString('utf8')
    expect(text).toContain('<c:barChart>')
    expect(text).not.toContain('externalData')
  })

  it('Spec 预览覆盖三种格式、转义文本且不引入脚本', () => {
    const pptx = previewHtml(
      {
        specVersion: 1,
        kind: 'pptx',
        title: '预览 <PPT>',
        slides: [
          { layout: 'cover', title: '封面 & 标题', subtitle: '副标题' },
          { layout: 'bullets', title: '要点', bullets: [{ text: 'A < B', emphasis: true }, { text: '缩进', level: 1 }] },
          { layout: 'table', title: '表格', columns: ['列'], rows: [['<script>alert(1)</script>']] },
          {
            layout: 'chart',
            title: '趋势',
            chart: { type: 'line', categories: ['7月', '8月'], series: [{ name: '案件量', values: [120, 98] }] },
          },
          { layout: 'image', title: '图片', image: { blobId: 'art-image', alt: '现场图' } },
        ],
      },
      { images: { 'art-image': 'data:image/png;base64,AAAA' } },
    )
    expect(pptx).toContain('<!doctype html>')
    expect(pptx).toContain('Content-Security-Policy')
    expect(pptx).not.toContain('<script>')
    expect(pptx).toContain('封面 &amp; 标题')
    expect(pptx).toContain('A &lt; B')
    expect(pptx).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(pptx).toContain('data:image/png;base64,AAAA')
    expect(pptx).toContain('alt="现场图"')
    expect(previewHtml({ specVersion: 1, kind: 'pptx', title: '缺图', slides: [{ layout: 'image', title: '图', image: { blobId: 'art-missing' } }] })).toContain(
      'art-missing',
    )

    const docx = previewHtml({
      specVersion: 1,
      kind: 'docx',
      title: '通知',
      blocks: [
        { type: 'heading', level: 1, text: '一、总体态势' },
        { type: 'paragraph', text: '第一段\n第二段' },
        { type: 'quote', text: '引用' },
      ],
    })
    expect(docx).toContain('一、总体态势')
    expect(docx).toContain('第一段\n第二段')
    expect(docx).toContain('blockquote')

    const xlsx = previewHtml({
      specVersion: 1,
      kind: 'xlsx',
      title: '统计',
      sheets: [
        {
          name: '月度',
          freezeHeader: true,
          columns: [
            { header: '月份', type: 'text' },
            { header: '案件量', type: 'number' },
          ],
          rows: [['7月', 120]],
        },
      ],
    })
    expect(xlsx).toContain('冻结表头')
    expect(xlsx).toContain('7月')
    expect(xlsx).toContain('class="num"')
  })
})
