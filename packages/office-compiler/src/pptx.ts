import type { PptxSpec, Slide, Bullet, ChartSpec, ImageAsset } from './types.ts'
import { tag, xmlEscape, XML_DECL } from './xml.ts'
import type { ZipEntry } from './zip.ts'

const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const SLIDE_W = 12_192_000
const SLIDE_H = 6_858_000
const MARGIN = 838_200
const CONTENT_W = SLIDE_W - MARGIN * 2
const TITLE_Y = 420_000
const BODY_Y = 1_524_000
const BODY_H = 4_572_000

const FONT = 'Microsoft YaHei'
const COLOR_DARK = '1F3864'
const COLOR_ACCENT = '1F4E79'
const COLOR_MUTED = '595959'
const COLOR_LIGHT = 'E7EEF7'
const COLOR_BORDER = 'B4C6E7'

interface SlideBuild {
  readonly xml: string
  readonly rels: readonly { readonly id: string; readonly type: string; readonly target: string }[]
  readonly chart?: { readonly xml: string; readonly id: string }
  readonly image?: { readonly name: string; readonly mime: string; readonly bytes: Uint8Array }
}

class ShapeSeq {
  private next = 2

  take(): number {
    const value = this.next
    this.next += 1
    return value
  }
}

function textRun(text: string, options: { size: number; bold?: boolean; color?: string; italic?: boolean; caps?: boolean }): string {
  const attrs: Record<string, string | number> = {
    lang: 'zh-CN',
    altLang: 'en-US',
    sz: options.size,
    dirty: '0',
  }
  if (options.bold === true) attrs['b'] = '1'
  if (options.italic === true) attrs['i'] = '1'
  if (options.caps === true) attrs['cap'] = 'all'
  return tag(
    'a:r',
    {},
    tag(
      'a:rPr',
      attrs,
      `${tag('a:solidFill', {}, tag('a:srgbClr', { val: options.color ?? COLOR_DARK }))}${tag('a:latin', { typeface: FONT })}${tag('a:ea', { typeface: FONT })}`,
    ) + tag('a:t', {}, xmlEscape(text)),
  )
}

function paragraph(
  text: string,
  options: {
    size: number
    bold?: boolean
    color?: string
    italic?: boolean
    align?: 'l' | 'ctr' | 'r' | 'just'
    bullet?: boolean
    level?: number
    spaceAfter?: number
  },
): string {
  const level = options.level ?? 0
  const marL = 342_900 + level * 342_900
  const attrs = [`algn="${options.align ?? 'l'}"`]
  if (options.bullet === true) {
    attrs.push(`marL="${marL}"`, 'indent="-342900"')
  }
  const children: string[] = []
  children.push(
    options.bullet === true
      ? `${tag('a:buFont', { typeface: 'Arial' })}${tag('a:buChar', { char: '•' })}`
      : tag('a:buNone'),
  )
  if (options.spaceAfter !== undefined) {
    children.push(`<a:spcAft>${tag('a:spcPts', { val: options.spaceAfter })}</a:spcAft>`)
  }
  return `<a:p><a:pPr ${attrs.join(' ')}>${children.join('')}</a:pPr>${textRun(text, options)}</a:p>`
}

function textShape(options: {
  id: number
  name: string
  x: number
  y: number
  w: number
  h: number
  paragraphs: readonly string[]
  anchor?: 't' | 'ctr' | 'b'
  autofit?: boolean
}): string {
  const bodyPr = `<a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="${options.anchor ?? 't'}">${
    options.autofit === true ? '<a:normAutofit/>' : ''
  }</a:bodyPr>`
  return `<p:sp>${tag(
    'p:nvSpPr',
    {},
    tag('p:cNvPr', { id: options.id, name: options.name }) +
      '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/>',
  )}${tag(
    'p:spPr',
    {},
    `<a:xfrm><a:off x="${options.x}" y="${options.y}"/><a:ext cx="${options.w}" cy="${options.h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
  )}<p:txBody>${bodyPr}<a:lstStyle/>${options.paragraphs.join('')}</p:txBody></p:sp>`
}

function bulletsToParagraphs(
  bullets: readonly Bullet[],
  options: { size: number; color?: string; bullet?: boolean; maxChars?: number },
): string[] {
  if (bullets.length === 0) return [paragraph('', { size: options.size })]
  return bullets.map((bullet) => {
    const text = options.maxChars === undefined ? bullet.text : bullet.text.slice(0, options.maxChars)
    return paragraph(text, {
      size: options.size,
      ...(options.color === undefined ? {} : { color: options.color }),
      bold: bullet.emphasis === true,
      bullet: options.bullet ?? true,
      level: bullet.level ?? 0,
      spaceAfter: 600,
    })
  })
}

function tableFrame(options: {
  id: number
  name: string
  x: number
  y: number
  w: number
  h: number
  columns: readonly string[]
  rows: readonly (readonly string[])[]
  maxRows: number
}): string {
  const columnCount = Math.max(1, options.columns.length)
  const columnWidth = Math.floor(options.w / columnCount)
  const rows = options.rows.slice(0, options.maxRows)
  const rowHeight = Math.max(240_000, Math.min(544_000, Math.floor(options.h / Math.max(1, rows.length + 1))))
  const cellBorder = (side: 'lnL' | 'lnR' | 'lnT' | 'lnB'): string =>
    `<a:${side} w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="${COLOR_BORDER}"/></a:solidFill><a:prstDash val="solid"/></a:${side}>`
  const cell = (text: string, header: boolean): string => {
    const fill = header ? tag('a:solidFill', {}, tag('a:srgbClr', { val: COLOR_LIGHT })) : ''
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="l"/>${textRun(text, {
      size: 1400,
      bold: header,
      color: header ? COLOR_ACCENT : COLOR_DARK,
    })}</a:p></a:txBody><a:tcPr marL="91440" marR="91440" marT="45720" marB="45720" anchor="ctr">${cellBorder('lnL')}${cellBorder(
      'lnR',
    )}${cellBorder('lnT')}${cellBorder('lnB')}${fill}</a:tcPr></a:tc>`
  }
  const headerRow = `<a:tr h="${rowHeight}">${options.columns.map((column) => cell(column, true)).join('')}</a:tr>`
  const bodyRows = rows
    .map((row) => {
      const cells = Array.from({ length: columnCount }, (_, index) => cell(row[index] ?? '', false))
      return `<a:tr h="${rowHeight}">${cells.join('')}</a:tr>`
    })
    .join('')
  const grid = Array.from({ length: columnCount }, () => `<a:gridCol w="${columnWidth}"/>`).join('')
  return `<p:graphicFrame>${tag(
    'p:nvGraphicFramePr',
    {},
    tag('p:cNvPr', { id: options.id, name: options.name }) +
      '<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/>',
  )}<p:xfrm><a:off x="${options.x}" y="${options.y}"/><a:ext cx="${options.w}" cy="${options.h}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${grid}</a:tblGrid>${headerRow}${bodyRows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
}

function chartFrame(options: {
  id: number
  name: string
  x: number
  y: number
  w: number
  h: number
  relId: string
}): string {
  return `<p:graphicFrame>${tag(
    'p:nvGraphicFramePr',
    {},
    tag('p:cNvPr', { id: options.id, name: options.name }) +
      '<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/>',
  )}<p:xfrm><a:off x="${options.x}" y="${options.y}"/><a:ext cx="${options.w}" cy="${options.h}"/></p:xfrm><a:graphic><a:graphicData uri="${NS_C}"><c:chart xmlns:c="${NS_C}" xmlns:r="${NS_R}" r:id="${options.relId}"/></a:graphicData></a:graphic></p:graphicFrame>`
}

function pictureFrame(options: {
  id: number
  name: string
  x: number
  y: number
  w: number
  h: number
  relId: string
  alt: string
}): string {
  return `<p:pic>${tag(
    'p:nvPicPr',
    {},
    tag('p:cNvPr', { id: options.id, name: options.name, descr: options.alt }) +
      '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/>',
  )}<p:blipFill><a:blip r:embed="${options.relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${options.x}" y="${options.y}"/><a:ext cx="${options.w}" cy="${options.h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
}

function buildSlide(slide: Slide, slideIndex: number, chartRelId: string, imageRelId: string, images: Readonly<Record<string, ImageAsset>>): SlideBuild {
  const shapes = new ShapeSeq()
  const titleId = shapes.take()
  const parts: string[] = []
  const rels: { id: string; type: string; target: string }[] = [
    { id: 'rId1', type: `${NS_PKG_REL}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
  ]
  let chart: SlideBuild['chart']
  let image: SlideBuild['image']

  const titleShape = (y = TITLE_Y, size = 2800): string =>
    textShape({
      id: titleId,
      name: 'Title 1',
      x: MARGIN,
      y,
      w: CONTENT_W,
      h: 780_000,
      paragraphs: [paragraph(slide.title, { size, bold: true, color: COLOR_ACCENT })],
    })

  switch (slide.layout) {
    case 'cover': {
      parts.push(
        textShape({
          id: titleId,
          name: 'Title 1',
          x: MARGIN,
          y: 1_828_800,
          w: CONTENT_W,
          h: 1_600_200,
          anchor: 'b',
          paragraphs: [
            paragraph(slide.title, { size: 4000, bold: true, color: COLOR_ACCENT }),
            ...(slide.subtitle === undefined ? [] : [paragraph(slide.subtitle, { size: 2000, color: COLOR_MUTED, spaceAfter: 600 })]),
          ],
        }),
      )
      if (slide.date !== undefined || slide.presenter !== undefined) {
        const meta = [slide.presenter, slide.date].filter((value): value is string => value !== undefined).join('  ·  ')
        parts.push(
          textShape({
            id: shapes.take(),
            name: 'Meta 2',
            x: MARGIN,
            y: 5_334_000,
            w: CONTENT_W,
            h: 457_200,
            paragraphs: [paragraph(meta, { size: 1400, color: COLOR_MUTED })],
          }),
        )
      }
      break
    }
    case 'section': {
      parts.push(
        textShape({
          id: titleId,
          name: 'Index 1',
          x: MARGIN,
          y: 1_600_200,
          w: 1_371_600,
          h: 1_371_600,
          paragraphs: [paragraph(String(slide.index ?? slideIndex), { size: 6000, bold: true, color: COLOR_ACCENT })],
        }),
        textShape({
          id: shapes.take(),
          name: 'Title 2',
          x: 2_209_800,
          y: 1_828_800,
          w: CONTENT_W - 1_371_600,
          h: 914_400,
          anchor: 'ctr',
          paragraphs: [paragraph(slide.title, { size: 3600, bold: true, color: COLOR_DARK })],
        }),
      )
      break
    }
    case 'bullets': {
      parts.push(
        titleShape(),
        textShape({
          id: shapes.take(),
          name: 'Content 2',
          x: MARGIN,
          y: BODY_Y,
          w: CONTENT_W,
          h: BODY_H,
          autofit: true,
          paragraphs: bulletsToParagraphs(slide.bullets, { size: 2000 }),
        }),
      )
      if (slide.note !== undefined) {
        parts.push(
          textShape({
            id: shapes.take(),
            name: 'Note 3',
            x: MARGIN,
            y: SLIDE_H - 685_800,
            w: CONTENT_W,
            h: 320_040,
            paragraphs: [paragraph(slide.note, { size: 1200, color: COLOR_MUTED })],
          }),
        )
      }
      break
    }
    case 'two-column': {
      const columnW = Math.floor((CONTENT_W - 274_320) / 2)
      parts.push(
        titleShape(),
        textShape({
          id: shapes.take(),
          name: 'Left 2',
          x: MARGIN,
          y: BODY_Y,
          w: columnW,
          h: BODY_H,
          autofit: true,
          paragraphs: [
            ...(slide.left.heading === undefined
              ? []
              : [paragraph(slide.left.heading, { size: 2000, bold: true, color: COLOR_ACCENT, spaceAfter: 600 })]),
            ...bulletsToParagraphs(slide.left.bullets, { size: 1800 }),
          ],
        }),
        textShape({
          id: shapes.take(),
          name: 'Right 3',
          x: MARGIN + columnW + 274_320,
          y: BODY_Y,
          w: columnW,
          h: BODY_H,
          autofit: true,
          paragraphs: [
            ...(slide.right.heading === undefined
              ? []
              : [paragraph(slide.right.heading, { size: 2000, bold: true, color: COLOR_ACCENT, spaceAfter: 600 })]),
            ...bulletsToParagraphs(slide.right.bullets, { size: 1800 }),
          ],
        }),
      )
      break
    }
    case 'table': {
      parts.push(
        titleShape(),
        tableFrame({
          id: shapes.take(),
          name: 'Table 2',
          x: MARGIN,
          y: BODY_Y,
          w: CONTENT_W,
          h: BODY_H,
          columns: slide.columns,
          rows: slide.rows,
          maxRows: 8,
        }),
      )
      if (slide.note !== undefined) {
        parts.push(
          textShape({
            id: shapes.take(),
            name: 'Note 3',
            x: MARGIN,
            y: SLIDE_H - 685_800,
            w: CONTENT_W,
            h: 320_040,
            paragraphs: [paragraph(slide.note, { size: 1200, color: COLOR_MUTED })],
          }),
        )
      }
      break
    }
    case 'summary': {
      parts.push(
        titleShape(),
        textShape({
          id: shapes.take(),
          name: 'Summary 2',
          x: MARGIN,
          y: BODY_Y,
          w: CONTENT_W,
          h: BODY_H,
          autofit: true,
          paragraphs: bulletsToParagraphs(slide.points, { size: 2200 }),
        }),
      )
      break
    }
    case 'chart': {
      parts.push(titleShape(), chartFrame({ id: shapes.take(), name: 'Chart 2', x: MARGIN, y: BODY_Y, w: CONTENT_W, h: BODY_H, relId: chartRelId }))
      rels.push({ id: chartRelId, type: `${NS_PKG_REL}/chart`, target: `../charts/chart${slideIndex + 1}.xml` })
      chart = { xml: buildChartXml(slide.chart), id: `chart${slideIndex + 1}` }
      break
    }
    case 'image': {
      const asset = images[slide.image.blobId]
      const extension = asset?.mime === 'image/jpeg' ? 'jpeg' : asset?.mime === 'image/webp' ? 'webp' : 'png'
      const mediaName = `image${slideIndex + 1}.${extension}`
      parts.push(
        titleShape(),
        pictureFrame({
          id: shapes.take(),
          name: 'Picture 2',
          x: MARGIN,
          y: BODY_Y,
          w: CONTENT_W,
          h: BODY_H,
          relId: imageRelId,
          alt: slide.image.alt ?? slide.title,
        }),
      )
      rels.push({ id: imageRelId, type: `${NS_PKG_REL}/image`, target: `../media/${mediaName}` })
      if (asset !== undefined) image = { name: mediaName, mime: asset.mime, bytes: asset.bytes }
      break
    }
  }

  const xml = `${XML_DECL}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:spTree>${tag(
    'p:nvGrpSpPr',
    {},
    '<p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/>',
  )}<p:grpSpPr/>${parts.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  return { xml, rels, ...(chart === undefined ? {} : { chart }), ...(image === undefined ? {} : { image }) }
}

function buildChartXml(chart: ChartSpec): string {
  const type = chart.type
  const seriesXml = chart.series
    .map((series, index) => {
      const categoryPoints = chart.categories
        .map((category, categoryIndex) => `<c:pt idx="${categoryIndex}"><c:v>${xmlEscape(category)}</c:v></c:pt>`)
        .join('')
      const valuePoints = series.values
        .map((value, valueIndex) => `<c:pt idx="${valueIndex}"><c:v>${value}</c:v></c:pt>`)
        .join('')
      return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xmlEscape(
        series.name,
      )}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Sheet1!$A$2:$A$${chart.categories.length + 1}</c:f><c:strCache><c:ptCount val="${
        chart.categories.length
      }"/>${categoryPoints}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Sheet1!$B$2:$B$${series.values.length + 1}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${
        series.values.length
      }"/>${valuePoints}</c:numCache></c:numRef></c:val>${type === 'line' ? '<c:marker val="1"/>' : ''}</c:ser>`
    })
    .join('')
  const plot =
    type === 'pie'
      ? `<c:pieChart><c:varyColors val="1"/>${seriesXml}</c:pieChart>`
      : type === 'line'
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${seriesXml}<c:marker val="1"/><c:axId val="111111111"/><c:axId val="222222222"/></c:lineChart>`
        : `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${seriesXml}<c:gapWidth val="80"/><c:axId val="111111111"/><c:axId val="222222222"/></c:barChart>`
  const axes =
    type === 'pie'
      ? ''
      : `<c:catAx><c:axId val="111111111"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="222222222"/></c:catAx><c:valAx><c:axId val="222222222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="111111111"/></c:valAx>`
  return `${XML_DECL}<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:chart><c:plotArea><c:layout/>${plot}${axes}</c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
}

export function buildPptx(spec: PptxSpec, images: Readonly<Record<string, ImageAsset>>): ZipEntry[] {
  const entries: ZipEntry[] = []
  const slideBuilds = spec.slides.map((slide, index) => buildSlide(slide, index, 'rId2', 'rId2', images))
  const slideCount = slideBuilds.length

  const contentTypes: string[] = [
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
    `<Default Extension="xml" ContentType="application/xml"/>`,
    `<Default Extension="png" ContentType="image/png"/>`,
    `<Default Extension="jpeg" ContentType="image/jpeg"/>`,
    `<Default Extension="webp" ContentType="image/webp"/>`,
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    `<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>`,
    `<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>`,
    `<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>`,
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`,
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`,
  ]
  for (let index = 0; index < slideCount; index += 1) {
    contentTypes.push(
      `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    if (slideBuilds[index]?.chart !== undefined) {
      contentTypes.push(
        `<Override PartName="/ppt/charts/chart${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
      )
    }
  }
  entries.push({ path: '[Content_Types].xml', data: utf8(`${XML_DECL}<Types xmlns="${NS_CT}">${contentTypes.join('')}</Types>`) })
  entries.push({
    path: '_rels/.rels',
    data: utf8(
      `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="${NS_PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${NS_PKG_REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    ),
  })
  entries.push({ path: 'docProps/core.xml', data: utf8(coreXml(spec.title, spec.author ?? 'Pobuddy')) })
  entries.push({
    path: 'docProps/app.xml',
    data: utf8(
      `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Pobuddy Office Compiler</Application><PresentationFormat>宽屏</PresentationFormat><Slides>${slideCount}</Slides><AppVersion>1.0</AppVersion></Properties>`,
    ),
  })
  entries.push({ path: 'ppt/presentation.xml', data: utf8(presentationXml(slideCount)) })
  entries.push({ path: 'ppt/_rels/presentation.xml.rels', data: utf8(presentationRels(slideCount)) })
  entries.push({ path: 'ppt/presProps.xml', data: utf8(`${XML_DECL}<p:presentationPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`) })
  entries.push({
    path: 'ppt/viewProps.xml',
    data: utf8(
      `${XML_DECL}<p:viewPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" lastView="sldView"><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`,
    ),
  })
  entries.push({
    path: 'ppt/tableStyles.xml',
    data: utf8(
      `${XML_DECL}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    ),
  })
  entries.push({ path: 'ppt/theme/theme1.xml', data: utf8(themeXml()) })
  entries.push({ path: 'ppt/slideMasters/slideMaster1.xml', data: utf8(slideMasterXml()) })
  entries.push({
    path: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    data: utf8(
      `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${NS_PKG_REL}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    ),
  })
  entries.push({ path: 'ppt/slideLayouts/slideLayout1.xml', data: utf8(slideLayoutXml()) })
  entries.push({
    path: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    data: utf8(
      `${XML_DECL}<Relationships xmlns="${NS_REL}"><Relationship Id="rId1" Type="${NS_PKG_REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    ),
  })

  slideBuilds.forEach((build, index) => {
    entries.push({ path: `ppt/slides/slide${index + 1}.xml`, data: utf8(build.xml) })
    entries.push({
      path: `ppt/slides/_rels/slide${index + 1}.xml.rels`,
      data: utf8(
        `${XML_DECL}<Relationships xmlns="${NS_REL}">${build.rels
          .map((rel) => `<Relationship Id="${rel.id}" Type="${rel.type}" Target="${rel.target}"/>`)
          .join('')}</Relationships>`,
      ),
    })
    if (build.chart !== undefined) {
      entries.push({ path: `ppt/charts/chart${index + 1}.xml`, data: utf8(build.chart.xml) })
    }
    if (build.image !== undefined) {
      entries.push({ path: `ppt/media/${build.image.name}`, data: build.image.bytes })
    }
  })

  return entries
}

function presentationXml(slideCount: number): string {
  const slides = Array.from(
    { length: slideCount },
    (_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`,
  ).join('')
  return `${XML_DECL}<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides}</p:sldIdLst><p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
}

function presentationRels(slideCount: number): string {
  const rels = [
    `<Relationship Id="rId1" Type="${NS_PKG_REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
    ...Array.from(
      { length: slideCount },
      (_, index) =>
        `<Relationship Id="rId${index + 2}" Type="${NS_PKG_REL}/slide" Target="slides/slide${index + 1}.xml"/>`,
    ),
    `<Relationship Id="rId${slideCount + 2}" Type="${NS_PKG_REL}/theme" Target="theme/theme1.xml"/>`,
    `<Relationship Id="rId${slideCount + 3}" Type="${NS_PKG_REL}/presProps" Target="presProps.xml"/>`,
    `<Relationship Id="rId${slideCount + 4}" Type="${NS_PKG_REL}/viewProps" Target="viewProps.xml"/>`,
    `<Relationship Id="rId${slideCount + 5}" Type="${NS_PKG_REL}/tableStyles" Target="tableStyles.xml"/>`,
  ]
  return `${XML_DECL}<Relationships xmlns="${NS_REL}">${rels.join('')}</Relationships>`
}

function coreXml(title: string, author: string): string {
  return `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEscape(
    title,
  )}</dc:title><dc:creator>${xmlEscape(author)}</dc:creator><cp:lastModifiedBy>${xmlEscape(
    author,
  )}</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>`
}

function slideMasterXml(): string {
  return `${XML_DECL}<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${tag(
    'p:nvGrpSpPr',
    {},
    '<p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/>',
  )}<p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="2800" b="1"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="342900" indent="-342900"><a:defRPr sz="2000"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`
}

function slideLayoutXml(): string {
  return `${XML_DECL}<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${tag(
    'p:nvGrpSpPr',
    {},
    '<p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/>',
  )}<p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
}

function themeXml(): string {
  const solidFill = (color: string): string => `<a:solidFill><a:schemeClr val="${color}"/></a:solidFill>`
  return `${XML_DECL}<a:theme xmlns:a="${NS_A}" name="Gov Blue"><a:themeElements><a:clrScheme name="Gov Blue"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F3864"/></a:dk2><a:lt2><a:srgbClr val="E7EEF7"/></a:lt2><a:accent1><a:srgbClr val="1F4E79"/></a:accent1><a:accent2><a:srgbClr val="C00000"/></a:accent2><a:accent3><a:srgbClr val="2E75B6"/></a:accent3><a:accent4><a:srgbClr val="70AD47"/></a:accent4><a:accent5><a:srgbClr val="FFC000"/></a:accent5><a:accent6><a:srgbClr val="7F7F7F"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Gov Blue"><a:majorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Gov Blue"><a:fillStyleLst>${solidFill(
    'phClr',
  )}${solidFill('phClr')}${solidFill('phClr')}</a:fillStyleLst><a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr">${solidFill(
    'phClr',
  )}<a:prstDash val="solid"/></a:ln><a:ln w="12700" cap="flat" cmpd="sng" algn="ctr">${solidFill(
    'phClr',
  )}<a:prstDash val="solid"/></a:ln><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr">${solidFill(
    'phClr',
  )}<a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>${solidFill(
    'phClr',
  )}${solidFill('phClr')}${solidFill('phClr')}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
