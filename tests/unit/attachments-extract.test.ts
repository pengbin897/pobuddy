import { DEFAULT_LIMITS, detectUpload, extractUpload } from '@pobuddy/attachments'
import { writeZip } from '@pobuddy/office-compiler'
import { describe, expect, it } from 'vitest'

/**
 * 附件类型探测与文本提取（设计 §6.1 / §6.4 / §6.7）。
 *
 * 夹具用 office-compiler 的确定性 ZIP 写入器构造，保证解包路径与真实文档一致。
 */

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)
const buffer = (value: string): Buffer => Buffer.from(value, 'utf8')

const DOCX = Buffer.from(
  writeZip([
    { path: '[Content_Types].xml', data: utf8('<Types/>') },
    {
      path: 'word/document.xml',
      data: utf8(
        '<w:document><w:body><w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>',
      ),
    },
  ]),
)

const XLSX = Buffer.from(
  writeZip([
    { path: '[Content_Types].xml', data: utf8('<Types/>') },
    { path: 'xl/sharedStrings.xml', data: utf8('<sst><si><t>姓名</t></si><si><t>年龄</t></si></sst>') },
    { path: 'xl/workbook.xml', data: utf8('<workbook><sheets><sheet name="人员" sheetId="1"/></sheets></workbook>') },
    {
      path: 'xl/worksheets/sheet1.xml',
      data: utf8(
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>张三</t></is></c><c r="B2"><v>30</v></c></row></sheetData></worksheet>',
      ),
    },
  ]),
)

const PPTX = Buffer.from(
  writeZip([
    { path: '[Content_Types].xml', data: utf8('<Types/>') },
    { path: 'ppt/slides/slide1.xml', data: utf8('<p:sld><a:t>封面</a:t><a:t>副标题</a:t></p:sld>') },
    { path: 'ppt/slides/slide2.xml', data: utf8('<p:sld><a:t>第二页</a:t></p:sld>') },
  ]),
)

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

describe('detectUpload（魔数优先）', () => {
  it('文本按扩展名给 MIME，SVG 仍按文本处理', () => {
    expect(detectUpload({ name: 'notes.txt', prefix: buffer('hello'), limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'text',
      mime: 'text/plain',
    })
    expect(detectUpload({ name: 'readme.md', prefix: buffer('# 标题'), limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'text',
      mime: 'text/markdown',
    })
    expect(detectUpload({ name: 'logo.svg', prefix: buffer('<svg/>'), limits: DEFAULT_LIMITS }).kind).toBe('text')
  })

  it('ZIP 按扩展名分流 Office，否则归档', () => {
    expect(detectUpload({ name: '报告.docx', prefix: DOCX, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'office',
      office: 'docx',
    })
    expect(detectUpload({ name: '表格.xlsx', prefix: XLSX, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'office',
      office: 'xlsx',
    })
    expect(detectUpload({ name: '包.zip', prefix: DOCX, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'archive',
      archive: 'zip',
    })
  })

  it('OLE 容器：声明 OOXML 视为加密，旧格式按不支持', () => {
    const ole = Buffer.alloc(16)
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(ole, 0)
    expect(detectUpload({ name: 'locked.docx', prefix: ole, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'unsupported',
      encrypted: true,
    })
    expect(detectUpload({ name: 'old.doc', prefix: ole, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'unsupported',
    })
  })

  it('图片按文件头取尺寸；超单边/总像素拒绝', () => {
    expect(detectUpload({ name: 'shot.png', prefix: PNG, limits: DEFAULT_LIMITS })).toMatchObject({
      kind: 'image',
      mime: 'image/png',
      image: { width: 1, height: 1 },
    })

    const huge = Buffer.alloc(33)
    huge.write('\x89PNG\r\n\x1a\n', 0, 'latin1')
    huge.writeUInt32BE(9000, 16)
    huge.writeUInt32BE(9000, 20)
    expect(() => detectUpload({ name: 'huge.png', prefix: huge, limits: DEFAULT_LIMITS })).toThrowError(
      expect.objectContaining({ code: 'UPLOAD_TOO_LARGE' }),
    )
  })

  it('PDF 与不可识别二进制直接拒绝', () => {
    expect(() => detectUpload({ name: 'a.pdf', prefix: buffer('%PDF-1.7'), limits: DEFAULT_LIMITS })).toThrowError(
      expect.objectContaining({ code: 'UPLOAD_UNSUPPORTED_TYPE' }),
    )
    expect(() =>
      detectUpload({ name: 'a.txt', prefix: Buffer.from([0x00, 0x01, 0x02]), limits: DEFAULT_LIMITS }),
    ).toThrowError(expect.objectContaining({ code: 'UPLOAD_UNSUPPORTED_TYPE' }))
  })
})

describe('extractUpload（只读文本抽取）', () => {
  it('DOCX：段落按行输出', () => {
    const result = extractUpload({
      kind: 'office',
      office: 'docx',
      name: '报告.docx',
      buffer: DOCX,
      limits: DEFAULT_LIMITS,
    })
    expect(result.status).toBe('ready')
    expect(result.text).toContain('第一段')
    expect(result.text).toContain('第二段')
    expect(result.text.split('\n')[0]).toBe('第一段')
  })

  it('XLSX：共享字符串 + 工作表标题 + 行内字符串', () => {
    const result = extractUpload({
      kind: 'office',
      office: 'xlsx',
      name: '表格.xlsx',
      buffer: XLSX,
      limits: DEFAULT_LIMITS,
    })
    expect(result.status).toBe('ready')
    expect(result.text).toContain('## 工作表：人员')
    expect(result.text).toContain('姓名\t年龄')
    expect(result.text).toContain('张三\t30')
  })

  it('PPTX：按页输出并保留顺序', () => {
    const result = extractUpload({
      kind: 'office',
      office: 'pptx',
      name: '汇报.pptx',
      buffer: PPTX,
      limits: DEFAULT_LIMITS,
    })
    expect(result.status).toBe('ready')
    expect(result.text.indexOf('## 幻灯片 1')).toBeLessThan(result.text.indexOf('## 幻灯片 2'))
    expect(result.text).toContain('封面')
    expect(result.text).toContain('第二页')
  })

  it('ZIP：文本条目逐条渲染，路径穿越条目被跳过，内嵌 Office 递归提取', () => {
    const archive = Buffer.from(
      writeZip([
        { path: 'a.txt', data: utf8('hello archive') },
        { path: '../evil.txt', data: utf8('evil content') },
        { path: 'inner/report.docx', data: new Uint8Array(DOCX) },
      ]),
    )
    const result = extractUpload({ kind: 'archive', archive: 'zip', name: '包.zip', buffer: archive, limits: DEFAULT_LIMITS })
    expect(result.status).toBe('ready')
    expect(result.text).toContain('# 压缩包：包.zip')
    expect(result.text).toContain('hello archive')
    expect(result.text).not.toContain('evil content')
    expect(result.text).toContain('第一段')
  })

  it('ZIP：条目数超限按 UPLOAD_ARCHIVE_UNSAFE 拒绝', () => {
    const archive = Buffer.from(
      writeZip([
        { path: 'a.txt', data: utf8('a') },
        { path: 'b.txt', data: utf8('b') },
      ]),
    )
    const result = extractUpload({
      kind: 'archive',
      archive: 'zip',
      name: '包.zip',
      buffer: archive,
      limits: { ...DEFAULT_LIMITS, archiveMaxEntries: 1 },
    })
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('UPLOAD_ARCHIVE_UNSAFE')
  })

  it('非法 UTF-8 文本保留稳定错误码，超长按 maxTextChars 截断', () => {
    const broken = extractUpload({
      kind: 'text',
      name: 'broken.txt',
      buffer: Buffer.from([0xc3, 0x28]),
      limits: DEFAULT_LIMITS,
    })
    expect(broken.status).toBe('failed')
    expect(broken.error?.code).toBe('UPLOAD_DECODE_FAILED')

    const long = extractUpload({
      kind: 'text',
      name: 'long.txt',
      buffer: buffer('abcdefghij'),
      limits: { ...DEFAULT_LIMITS, maxTextChars: 4 },
    })
    expect(long.status).toBe('ready')
    expect(long.text).toBe('abcd')
    expect(long.truncated).toBe(true)
  })

  it('图片与不支持类型只保存原文件（skipped）', () => {
    expect(extractUpload({ kind: 'image', name: 'a.png', buffer: PNG, limits: DEFAULT_LIMITS }).status).toBe('skipped')
    expect(extractUpload({ kind: 'unsupported', name: 'a.bin', buffer: Buffer.alloc(4), limits: DEFAULT_LIMITS }).status).toBe(
      'skipped',
    )
  })
})
