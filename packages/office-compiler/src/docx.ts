import type { DocxBlock, DocxSpec } from './types.ts'
import { XML_DECL, xmlEscape } from './xml.ts'
import type { ZipEntry } from './zip.ts'

const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const PAGE_W = 11_906
const PAGE_H = 16_838
const MARGIN = 1_440
const CONTENT_W = PAGE_W - MARGIN * 2

function run(text: string, options: { bold?: boolean; italic?: boolean } = {}): string {
  const rPr =
    options.bold === true || options.italic === true
      ? `<w:rPr>${options.bold === true ? '<w:b/>' : ''}${options.italic === true ? '<w:i/>' : ''}</w:rPr>`
      : ''
  return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`
}

function paragraph(text: string, options: { style?: string; align?: string; bold?: boolean; italic?: boolean } = {}): string {
  const pPr: string[] = []
  if (options.style !== undefined) pPr.push(`<w:pStyle w:val="${options.style}"/>`)
  if (options.align !== undefined) pPr.push(`<w:jc w:val="${options.align}"/>`)
  return `<w:p>${pPr.length === 0 ? '' : `<w:pPr>${pPr.join('')}</w:pPr>`}${run(text, {
    ...(options.bold === undefined ? {} : { bold: options.bold }),
    ...(options.italic === undefined ? {} : { italic: options.italic }),
  })}</w:p>`
}

function listParagraph(text: string, level: number, ordered: boolean): string {
  return `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${ordered ? 2 : 1}"/></w:numPr></w:pPr>${run(text)}</w:p>`
}

function tableXml(columns: readonly string[], rows: readonly (readonly string[])[], header: boolean, maxRows: number): string {
  const columnCount = Math.max(1, columns.length)
  const width = Math.floor(CONTENT_W / columnCount)
  const grid = Array.from({ length: columnCount }, () => `<w:gridCol w:w="${width}"/>`).join('')
  const cell = (text: string, isHeader: boolean): string => {
    const shading = isHeader && header ? '<w:shd w:val="clear" w:color="auto" w:fill="E7EEF7"/>' : ''
    return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shading}</w:tcPr>${paragraph(text, {
      bold: isHeader && header,
    })}</w:tc>`
  }
  const headerRow = `<w:tr>${columns.map((column) => cell(column, true)).join('')}</w:tr>`
  const bodyRows = rows
    .slice(0, maxRows)
    .map((row) => `<w:tr>${Array.from({ length: columnCount }, (_, index) => cell(row[index] ?? '', false)).join('')}</w:tr>`)
    .join('')
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${CONTENT_W}" w:type="dxa"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${headerRow}${bodyRows}</w:tbl>${paragraph(
    '',
  )}`
}

function blockXml(block: DocxBlock, maxRows: number): string {
  switch (block.type) {
    case 'heading':
      return paragraph(block.text, { style: `Heading${block.level}` })
    case 'paragraph':
      return paragraph(block.text, {
        ...(block.align === undefined ? {} : { align: block.align === 'left' ? 'left' : block.align === 'center' ? 'center' : 'both' }),
      })
    case 'bullets':
    case 'numbers':
      return block.items.length === 0
        ? paragraph('')
        : block.items.map((item) => listParagraph(item.text, item.level ?? 0, block.type === 'numbers')).join('')
    case 'table':
      return tableXml(block.columns, block.rows, block.header ?? true, maxRows)
    case 'pagebreak':
      return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
    case 'quote':
      return paragraph(block.text, { style: 'Quote' })
  }
}

export function buildDocx(spec: DocxSpec): ZipEntry[] {
  const body = spec.blocks.map((block) => blockXml(block, 50)).join('')
  const documentXml = `${XML_DECL}<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:body>${body}<w:sectPr><w:pgSz w:w="${PAGE_W}" w:h="${PAGE_H}"/><w:pgMar w:top="${MARGIN}" w:right="${MARGIN}" w:bottom="${MARGIN}" w:left="${MARGIN}" w:header="851" w:footer="992" w:gutter="0"/><w:cols w:space="708"/></w:sectPr></w:body></w:document>`

  const contentTypes = `${XML_DECL}<Types xmlns="${NS_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`

  return [
    { path: '[Content_Types].xml', data: utf8(contentTypes) },
    {
      path: '_rels/.rels',
      data: utf8(
        `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${NS_PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${NS_PKG_REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
      ),
    },
    { path: 'docProps/core.xml', data: utf8(coreXml(spec.title, spec.author ?? 'Pobuddy')) },
    {
      path: 'docProps/app.xml',
      data: utf8(
        `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Pobuddy Office Compiler</Application><AppVersion>1.0</AppVersion></Properties>`,
      ),
    },
    { path: 'word/document.xml', data: utf8(documentXml) },
    {
      path: 'word/_rels/document.xml.rels',
      data: utf8(
        `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${NS_PKG_REL}/numbering" Target="numbering.xml"/></Relationships>`,
      ),
    },
    { path: 'word/styles.xml', data: utf8(stylesXml()) },
    { path: 'word/numbering.xml', data: utf8(numberingXml()) },
  ]
}

function coreXml(title: string, author: string): string {
  return `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(
    title,
  )}</dc:title><dc:creator>${xmlEscape(author)}</dc:creator><cp:lastModifiedBy>${xmlEscape(
    author,
  )}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>`
}

function stylesXml(): string {
  return `${XML_DECL}<w:styles xmlns:w="${NS_W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/><w:color w:val="1F4E79"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/><w:color w:val="1F4E79"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/><w:color w:val="1F4E79"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720" w:right="720"/><w:spacing w:before="120" w:after="120"/></w:pPr><w:rPr><w:i/><w:color w:val="595959"/></w:rPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/><w:left w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/><w:right w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="B4C6E7"/></w:tblBorders></w:tblPr></w:style></w:styles>`
}

function numberingXml(): string {
  const bulletLevel = (level: number, char: string): string =>
    `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${char}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + level * 360}" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/></w:rPr></w:lvl>`
  const numberLevel = (level: number): string =>
    `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + level * 360}" w:hanging="360"/></w:pPr></w:lvl>`
  return `${XML_DECL}<w:numbering xmlns:w="${NS_W}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${bulletLevel(
    0,
    '•',
  )}${bulletLevel(1, '◦')}${bulletLevel(2, '▪')}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${numberLevel(
    0,
  )}${numberLevel(1)}${numberLevel(2)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
