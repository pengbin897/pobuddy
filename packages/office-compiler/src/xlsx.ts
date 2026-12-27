import type { CellValue, SheetSpec, XlsxSpec } from './types.ts'
import { XML_DECL, xmlEscape } from './xml.ts'
import type { ZipEntry } from './zip.ts'

const NS_S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function columnName(index: number): string {
  let value = index + 1
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

function cellXml(value: CellValue | undefined, reference: string, style: number, numeric: boolean): string {
  if (value === undefined || value === '') return `<c r="${reference}" s="${style}"${numeric ? '' : ' t="inlineStr"'}/>`
  if (numeric && typeof value === 'number') {
    return `<c r="${reference}" s="${style}"><v>${value}</v></c>`
  }
  return `<c r="${reference}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(value))}</t></is></c>`
}

function sheetXml(sheet: SheetSpec): string {
  const columns = sheet.columns
    .map((column, index) => {
      const width = column.width ?? 14
      return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`
    })
    .join('')
  const header = `<row r="1">${columns.length === 0 ? '' : sheet.columns
    .map((column, index) => cellXml(column.header, `${columnName(index)}1`, 1, false))
    .join('')}</row>`
  const rows = sheet.rows
    .map((row, rowIndex) => {
      const rowNumber = rowIndex + 2
      const cells = sheet.columns
        .map((column, columnIndex) => {
          const value = row[columnIndex]
          return cellXml(value, `${columnName(columnIndex)}${rowNumber}`, column.type === 'number' ? 2 : 0, column.type === 'number')
        })
        .join('')
      return `<row r="${rowNumber}">${cells}</row>`
    })
    .join('')
  const frozen =
    sheet.freezeHeader === true
      ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
      : ''
  return `${XML_DECL}<worksheet xmlns="${NS_S}" xmlns:r="${NS_R}"><sheetViews><sheetView workbookViewId="0">${frozen}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>${
    columns.length === 0 ? '' : `<cols>${columns}</cols>`
  }<sheetData>${header}${rows}</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`
}

export function buildXlsx(spec: XlsxSpec): ZipEntry[] {
  const sheetCount = spec.sheets.length
  const contentTypes: string[] = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ]
  for (let index = 0; index < sheetCount; index += 1) {
    contentTypes.push(
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
  }
  const workbookRels = `${XML_DECL}<Relationships xmlns="${NS_REL}">${spec.sheets
    .map(
      (_, index) =>
        `<Relationship Id="rId${index + 1}" Type="${NS_PKG_REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
    )
    .join('')}<Relationship Id="rId${sheetCount + 1}" Type="${NS_PKG_REL}/styles" Target="styles.xml"/></Relationships>`
  const sheets = spec.sheets
    .map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('')

  const entries: ZipEntry[] = [
    { path: '[Content_Types].xml', data: utf8(`${XML_DECL}<Types xmlns="${NS_CT}">${contentTypes.join('')}</Types>`) },
    {
      path: '_rels/.rels',
      data: utf8(
        `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="${NS_PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${NS_PKG_REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
      ),
    },
    { path: 'docProps/core.xml', data: utf8(coreXml(spec.title, spec.author ?? 'Pobuddy')) },
    {
      path: 'docProps/app.xml',
      data: utf8(
        `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Pobuddy Office Compiler</Application><Sheets>${sheetCount}</Sheets><AppVersion>1.0</AppVersion></Properties>`,
      ),
    },
    {
      path: 'xl/workbook.xml',
      data: utf8(
        `${XML_DECL}<workbook xmlns="${NS_S}" xmlns:r="${NS_R}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheets}</sheets></workbook>`,
      ),
    },
    { path: 'xl/_rels/workbook.xml.rels', data: utf8(workbookRels) },
    { path: 'xl/styles.xml', data: utf8(stylesXml()) },
  ]
  spec.sheets.forEach((sheet, index) => {
    entries.push({ path: `xl/worksheets/sheet${index + 1}.xml`, data: utf8(sheetXml(sheet)) })
  })
  return entries
}

function coreXml(title: string, author: string): string {
  return `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(
    title,
  )}</dc:title><dc:creator>${xmlEscape(author)}</dc:creator><cp:lastModifiedBy>${xmlEscape(
    author,
  )}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>`
}

function stylesXml(): string {
  return `${XML_DECL}<styleSheet xmlns="${NS_S}"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.##"/></numFmts><fonts count="2"><font><sz val="11"/><color theme="1"/><name val="Microsoft YaHei"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FF1F4E79"/><name val="Microsoft YaHei"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE7EEF7"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
