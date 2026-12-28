import type { Bullet, ChartSpec, DocxBlock, OfficeSpec, SheetSpec, Slide } from './types.ts'

/**
 * Spec 预览：把已落库的文档 Spec 渲染成自包含 HTML。
 *
 * 这是「预览降级」而不是 OOXML 渲染器：不解析生成的文件、不执行脚本、不依赖
 * LibreOffice；版式与字体以下载文件为准。所有文本都按 HTML 文本节点转义，
 * 图片只接受调用方注入的 `data:` URL（同会话产物，由服务层读取）。
 */

export interface PreviewAssets {
  /** blobId → data URL；缺省时图片版式显示占位说明。 */
  readonly images?: Readonly<Record<string, string>>
}

const PALETTE = ['#1d4ed8', '#0f766e', '#b45309', '#7c3aed', '#be123c', '#475569'] as const
const MAX_PREVIEW_ROWS = 500

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

function bulletList(items: readonly Bullet[], ordered = false): string {
  const tag = ordered ? 'ol' : 'ul'
  const body = items
    .map((item) => {
      const level = Math.min(2, Math.max(0, item.level ?? 0))
      const emphasis = item.emphasis === true ? ' is-emphasis' : ''
      return `<li class="lv${level}${emphasis}">${esc(item.text)}</li>`
    })
    .join('')
  return `<${tag} class="bullets">${body}</${tag}>`
}

function dataTable(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
  options: { readonly numeric?: readonly boolean[]; readonly header?: boolean } = {},
): string {
  const head =
    headers.length === 0 || options.header === false
      ? ''
      : `<thead><tr>${headers.map((cell) => `<th>${esc(cell)}</th>`).join('')}</tr></thead>`
  const body = rows
    .map((row) => {
      const cells = row
        .map((cell, index) => {
          const numeric = options.numeric?.[index] === true
          return `<td${numeric ? ' class="num"' : ''}>${esc(cell)}</td>`
        })
        .join('')
      return `<tr>${cells}</tr>`
    })
    .join('')
  return `<div class="table-wrap"><table>${head}<tbody>${body}</tbody></table></div>`
}

function axisText(x: number, y: number, text: string, anchor: 'start' | 'middle' | 'end' = 'middle'): string {
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="axis-label">${esc(text)}</text>`
}

function chartSvg(chart: ChartSpec): string {
  const width = 720
  const height = 320
  const left = 52
  const right = 18
  const top = 24
  const bottom = 62
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  const categories = chart.categories
  const series = chart.series
  const maxValue = Math.max(1, ...series.flatMap((item) => item.values.map((value) => (Number.isFinite(value) ? value : 0))))
  const parts: string[] = []

  if (chart.type === 'pie') {
    const values = series[0]?.values ?? []
    const total = values.reduce((sum, value) => sum + Math.max(0, Number.isFinite(value) ? value : 0), 0)
    const cx = width / 2
    const cy = height / 2
    const radius = 108
    if (total <= 0) {
      parts.push(`<text x="${cx}" y="${cy}" text-anchor="middle" class="axis-label">无可绘制的数据</text>`)
    } else if (values.length === 1) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${PALETTE[0]}" />`)
    } else {
      let angle = -Math.PI / 2
      for (const [index, value] of values.entries()) {
        const sweep = (Math.max(0, value) / total) * Math.PI * 2
        const x1 = cx + radius * Math.cos(angle)
        const y1 = cy + radius * Math.sin(angle)
        const x2 = cx + radius * Math.cos(angle + sweep)
        const y2 = cy + radius * Math.sin(angle + sweep)
        const large = sweep > Math.PI ? 1 : 0
        parts.push(
          `<path d="M ${cx.toFixed(1)} ${cy.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${PALETTE[index % PALETTE.length]}" />`,
        )
        angle += sweep
      }
    }
    const legend = categories
      .map(
        (label, index) =>
          `<span class="legend-item"><i style="background:${PALETTE[index % PALETTE.length]}"></i>${esc(label)}${series[0] === undefined ? '' : ` · ${esc(String(series[0].values[index] ?? ''))}`}</span>`,
      )
      .join('')
    return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="图表预览">${parts.join('')}</svg><div class="legend">${legend}</div></div>`
  }

  // 坐标轴与网格。
  for (let step = 0; step <= 4; step += 1) {
    const y = top + (plotHeight / 4) * step
    const value = maxValue - (maxValue / 4) * step
    parts.push(`<line x1="${left}" y1="${y.toFixed(1)}" x2="${width - right}" y2="${y.toFixed(1)}" class="grid" />`)
    parts.push(axisText(left - 8, y + 4, value.toLocaleString('zh-CN'), 'end'))
  }

  const groupWidth = plotWidth / Math.max(1, categories.length)
  if (chart.type === 'bar') {
    const barWidth = Math.max(4, (groupWidth * 0.72) / Math.max(1, series.length))
    for (const [seriesIndex, item] of series.entries()) {
      for (const [index, value] of item.values.entries()) {
        const safe = Math.max(0, Number.isFinite(value) ? value : 0)
        const barHeight = (safe / maxValue) * plotHeight
        const x = left + groupWidth * index + (groupWidth - barWidth * series.length) / 2 + barWidth * seriesIndex
        const y = top + plotHeight - barHeight
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barHeight.toFixed(1)}" rx="2" fill="${PALETTE[seriesIndex % PALETTE.length]}" />`,
        )
      }
    }
  } else {
    for (const [seriesIndex, item] of series.entries()) {
      const points = item.values
        .map((value, index) => {
          const safe = Math.max(0, Number.isFinite(value) ? value : 0)
          const x = left + groupWidth * index + groupWidth / 2
          const y = top + plotHeight - (safe / maxValue) * plotHeight
          return `${x.toFixed(1)},${y.toFixed(1)}`
        })
        .join(' ')
      parts.push(
        `<polyline points="${points}" fill="none" stroke="${PALETTE[seriesIndex % PALETTE.length]}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`,
      )
      for (const [index, value] of item.values.entries()) {
        const safe = Math.max(0, Number.isFinite(value) ? value : 0)
        const x = left + groupWidth * index + groupWidth / 2
        const y = top + plotHeight - (safe / maxValue) * plotHeight
        parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${PALETTE[seriesIndex % PALETTE.length]}" />`)
      }
    }
  }

  for (const [index, label] of categories.entries()) {
    parts.push(axisText(left + groupWidth * index + groupWidth / 2, height - 28, label))
  }
  const legend = series
    .map(
      (item, index) =>
        `<span class="legend-item"><i style="background:${PALETTE[index % PALETTE.length]}"></i>${esc(item.name)}</span>`,
    )
    .join('')
  return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="图表预览">${parts.join('')}</svg><div class="legend">${legend}</div></div>`
}

function renderSlide(slide: Slide, index: number, assets: PreviewAssets): string {
  const page = `<span class="page-no">${index + 1}</span>`
  switch (slide.layout) {
    case 'cover': {
      const meta = [slide.date, slide.presenter].filter((value) => value !== undefined && value.length > 0)
      return `<section class="slide is-cover"><div class="cover-rule"></div><h1>${esc(slide.title)}</h1>${
        slide.subtitle === undefined ? '' : `<p class="cover-sub">${esc(slide.subtitle)}</p>`
      }${meta.length === 0 ? '' : `<p class="cover-meta">${esc(meta.join(' · '))}</p>`}</section>`
    }
    case 'section':
      return `<section class="slide is-section"><span class="section-index">${esc(String(slide.index ?? index + 1).padStart(2, '0'))}</span><h1>${esc(slide.title)}</h1>${page}</section>`
    case 'bullets':
      return `<section class="slide"><h1>${esc(slide.title)}</h1>${bulletList(slide.bullets)}${
        slide.note === undefined ? '' : `<p class="note">${esc(slide.note)}</p>`
      }${page}</section>`
    case 'two-column':
      return `<section class="slide"><h1>${esc(slide.title)}</h1><div class="two-col"><div><h2>${esc(slide.left.heading ?? '')}</h2>${bulletList(slide.left.bullets)}</div><div><h2>${esc(slide.right.heading ?? '')}</h2>${bulletList(slide.right.bullets)}</div></div>${page}</section>`
    case 'table':
      return `<section class="slide"><h1>${esc(slide.title)}</h1>${dataTable(slide.columns, slide.rows)}${
        slide.note === undefined ? '' : `<p class="note">${esc(slide.note)}</p>`
      }${page}</section>`
    case 'summary':
      return `<section class="slide"><h1>${esc(slide.title)}</h1>${bulletList(slide.points, true)}${page}</section>`
    case 'chart':
      return `<section class="slide"><h1>${esc(slide.title)}</h1>${chartSvg(slide.chart)}${page}</section>`
    case 'image': {
      const src = assets.images?.[slide.image.blobId]
      const content =
        src === undefined
          ? `<div class="img-missing">图片产物 <span class="mono">${esc(slide.image.blobId)}</span> 未随预览加载，请在下载文件中查看。</div>`
          : `<img src="${esc(src)}" alt="${esc(slide.image.alt ?? '')}" />`
      return `<section class="slide"><h1>${esc(slide.title)}</h1><figure class="image-frame">${content}${
        slide.image.alt === undefined ? '' : `<figcaption>${esc(slide.image.alt)}</figcaption>`
      }</figure>${page}</section>`
    }
  }
}

function renderPptx(spec: Extract<OfficeSpec, { kind: 'pptx' }>, assets: PreviewAssets): string {
  return `<div class="deck">${spec.slides.map((slide, index) => renderSlide(slide, index, assets)).join('')}</div>`
}

function renderDocxBlock(block: DocxBlock): string {
  switch (block.type) {
    case 'heading':
      return `<h${block.level} class="doc-heading">${esc(block.text)}</h${block.level}>`
    case 'paragraph':
      return `<p class="doc-paragraph${block.align === undefined ? '' : ` align-${block.align}`}">${esc(block.text)}</p>`
    case 'bullets':
      return bulletList(block.items)
    case 'numbers':
      return bulletList(block.items, true)
    case 'table':
      return dataTable(block.columns, block.rows, { header: block.header !== false })
    case 'pagebreak':
      return '<div class="pagebreak" role="separator"><span>分页</span></div>'
    case 'quote':
      return `<blockquote>${esc(block.text)}</blockquote>`
  }
}

function renderDocx(spec: Extract<OfficeSpec, { kind: 'docx' }>): string {
  const byline = spec.author === undefined ? '' : `<p class="doc-byline">${esc(spec.author)}</p>`
  return `<article class="doc"><header class="doc-head"><h1>${esc(spec.title)}</h1>${byline}</header>${spec.blocks
    .map((block) => renderDocxBlock(block))
    .join('')}</article>`
}

function renderSheet(sheet: SheetSpec): string {
  const numeric = sheet.columns.map((column) => column.type === 'number')
  const shown = sheet.rows.slice(0, MAX_PREVIEW_ROWS)
  const truncated = sheet.rows.length > shown.length
  const head = `<h2>${esc(sheet.name)}${sheet.freezeHeader === true ? '<span class="sheet-tag">冻结表头</span>' : ''}</h2>`
  const table = dataTable(
    sheet.columns.map((column) => column.header),
    shown,
    { numeric },
  )
  return `<section class="sheet">${head}${table}${
    truncated ? `<p class="note">仅显示前 ${MAX_PREVIEW_ROWS} 行，完整数据请下载文件。</p>` : ''
  }<p class="note">共 ${sheet.rows.length} 行 · ${sheet.columns.length} 列</p></section>`
}

function renderXlsx(spec: Extract<OfficeSpec, { kind: 'xlsx' }>): string {
  return `<div class="sheets">${spec.sheets.map((sheet) => renderSheet(sheet)).join('')}</div>`
}

const STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 22px 20px 36px;
  background: #eef2f7;
  color: #1f2937;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.preview-head {
  max-width: 960px;
  margin: 0 auto 18px;
  padding: 14px 18px;
  border: 1px solid #dbe3ee;
  border-radius: 12px;
  background: #fff;
}
.preview-head-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.preview-head strong { font-size: 16px; color: #0f172a; }
.preview-badge {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 2px 8px; border-radius: 999px;
  background: #e0e7ff; color: #3730a3;
  font-size: 10px; font-weight: 700; letter-spacing: .04em;
}
.preview-head p { margin: 6px 0 0; font-size: 12px; color: #64748b; }
.deck { display: flex; flex-direction: column; gap: 18px; align-items: center; }
.slide {
  position: relative;
  width: 100%;
  max-width: 960px;
  aspect-ratio: 16 / 9;
  padding: 42px 52px;
  overflow: hidden;
  border: 1px solid #dbe3ee;
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 10px 24px -18px rgba(15, 23, 42, .45);
}
.slide h1 { margin: 0 0 20px; font-size: 30px; line-height: 1.25; color: #0f172a; letter-spacing: -.01em; }
.slide h2 { margin: 0 0 8px; font-size: 16px; color: #1d4ed8; }
.slide.is-cover { display: flex; flex-direction: column; justify-content: center; background: linear-gradient(135deg, #0f2a6b 0%, #1d4ed8 62%, #2563eb 100%); color: #fff; }
.slide.is-cover h1 { margin: 0; font-size: 40px; color: #fff; }
.cover-rule { width: 64px; height: 4px; margin-bottom: 22px; border-radius: 999px; background: #93c5fd; }
.cover-sub { margin: 14px 0 0; font-size: 18px; color: #dbeafe; }
.cover-meta { margin: 26px 0 0; font-size: 13px; color: #bfdbfe; }
.slide.is-section { display: flex; flex-direction: column; justify-content: center; background: #0f172a; color: #fff; }
.slide.is-section h1 { margin: 0; color: #fff; font-size: 36px; }
.section-index { margin-bottom: 12px; font-size: 56px; font-weight: 700; line-height: 1; color: #3b82f6; opacity: .55; }
.bullets { margin: 4px 0 0; padding-left: 22px; font-size: 17px; line-height: 1.75; color: #334155; }
.bullets li { margin: 3px 0; }
.bullets li.lv1 { margin-left: 22px; font-size: 15px; color: #475569; }
.bullets li.lv2 { margin-left: 44px; font-size: 14px; color: #64748b; }
.bullets li.is-emphasis { color: #1d4ed8; font-weight: 600; }
.note { margin: 14px 0 0; font-size: 12px; color: #64748b; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; }
.table-wrap { width: 100%; max-height: 100%; overflow: auto; border: 1px solid #e2e8f0; border-radius: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { padding: 9px 12px; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
th { background: #f1f5f9; color: #334155; font-weight: 600; }
tr:last-child td { border-bottom: none; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.chart { width: 100%; }
.chart svg { display: block; width: 100%; height: auto; }
.grid { stroke: #e2e8f0; stroke-width: 1; }
.axis-label { fill: #64748b; font-size: 12px; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-top: 4px; font-size: 12px; color: #475569; }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.legend-item i { width: 9px; height: 9px; border-radius: 2px; }
.image-frame { display: flex; flex-direction: column; align-items: center; gap: 10px; height: calc(100% - 64px); }
.image-frame img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; }
.image-frame figcaption { font-size: 12px; color: #64748b; }
.img-missing { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 180px; padding: 18px; border: 1px dashed #cbd5e1; border-radius: 8px; background: #f8fafc; color: #64748b; font-size: 13px; text-align: center; }
.page-no { position: absolute; right: 22px; bottom: 16px; font-size: 11px; color: #94a3b8; }
.slide.is-section .page-no { color: #64748b; }
.doc { max-width: 820px; margin: 0 auto; padding: 46px 52px; border: 1px solid #dbe3ee; border-radius: 10px; background: #fff; box-shadow: 0 10px 24px -18px rgba(15, 23, 42, .45); }
.doc-head { margin-bottom: 26px; padding-bottom: 16px; border-bottom: 2px solid #1d4ed8; }
.doc-head h1 { margin: 0; font-size: 27px; line-height: 1.3; color: #0f172a; }
.doc-byline { margin: 8px 0 0; font-size: 13px; color: #64748b; }
.doc-heading { margin: 26px 0 10px; line-height: 1.35; color: #0f172a; }
h1.doc-heading { font-size: 23px; }
h2.doc-heading { font-size: 19px; }
h3.doc-heading { font-size: 16px; }
.doc-paragraph { margin: 10px 0; font-size: 15px; line-height: 1.85; white-space: pre-wrap; color: #334155; }
.doc-paragraph.align-center { text-align: center; }
.doc-paragraph.align-justify { text-align: justify; }
blockquote { margin: 14px 0; padding: 10px 16px; border-left: 3px solid #93c5fd; background: #f8fafc; color: #475569; font-size: 14px; line-height: 1.8; }
.pagebreak { display: flex; align-items: center; gap: 10px; margin: 26px 0; color: #94a3b8; font-size: 11px; }
.pagebreak::before, .pagebreak::after { content: ""; flex: 1; border-top: 1px dashed #cbd5e1; }
.sheets { display: flex; flex-direction: column; gap: 16px; }
.sheet { padding: 18px 20px; border: 1px solid #dbe3ee; border-radius: 10px; background: #fff; box-shadow: 0 10px 24px -18px rgba(15, 23, 42, .45); }
.sheet h2 { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 16px; color: #0f172a; }
.sheet-tag { padding: 1px 7px; border-radius: 999px; background: #ecfdf3; color: #166534; font-size: 10px; font-weight: 600; }
.sheet table { font-size: 13px; }
.sheet th { position: sticky; top: 0; z-index: 1; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
@media (max-width: 720px) {
  body { padding: 12px; }
  .slide { padding: 26px; }
  .slide h1 { font-size: 22px; }
  .slide.is-cover h1 { font-size: 28px; }
  .two-col { grid-template-columns: 1fr; gap: 14px; }
  .doc { padding: 28px 22px; }
}
`

export function previewHtml(spec: OfficeSpec, assets: PreviewAssets = {}): string {
  const kindLabel = spec.kind.toUpperCase()
  const body =
    spec.kind === 'pptx'
      ? renderPptx(spec, assets)
      : spec.kind === 'docx'
        ? renderDocx(spec)
        : renderXlsx(spec)
  return `<!doctype html>
<html lang="${esc(spec.locale ?? 'zh-CN')}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" />
<meta name="referrer" content="no-referrer" />
<title>${esc(spec.title)} · 预览</title>
<style>${STYLE}</style>
</head>
<body>
<header class="preview-head">
  <div class="preview-head-row"><span class="preview-badge">${kindLabel}</span><strong>${esc(spec.title)}</strong></div>
  <p>按文档 Spec 生成的内容预览；版式、字体与分页以下载文件为准。</p>
</header>
${body}
</body>
</html>`
}
