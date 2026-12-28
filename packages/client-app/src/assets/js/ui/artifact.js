import { describeError } from '../core/errors.js'
import { el } from './dom.js'
import { icon } from './icons.js'
import { openHtmlPreview } from './preview.js'

/**
 * 产物卡：工具步骤下的可预览、可下载文件。
 *
 * 端侧只拿得到引用（id / name / mime / size），不接触存储路径；点击后先向
 * 控制面换取短期下载票据，再用 `<a download>` 触发浏览器下载。票据 + 会话
 * owner 双重校验由服务端完成，端侧不缓存字节。Office 产物额外提供预览：
 * 服务端按 Spec 渲成无脚本 HTML，端侧放进 sandbox iframe。
 */

const KIND_BY_EXT = {
  docx: { badge: 'DOCX', tone: 'doc', label: 'Word 文档' },
  doc: { badge: 'DOC', tone: 'doc', label: 'Word 文档' },
  pptx: { badge: 'PPTX', tone: 'slide', label: '演示文稿' },
  ppt: { badge: 'PPT', tone: 'slide', label: '演示文稿' },
  xlsx: { badge: 'XLSX', tone: 'sheet', label: '表格' },
  xls: { badge: 'XLS', tone: 'sheet', label: '表格' },
  csv: { badge: 'CSV', tone: 'sheet', label: '表格' },
  pdf: { badge: 'PDF', tone: 'pdf', label: 'PDF' },
  md: { badge: 'MD', tone: 'text', label: 'Markdown' },
  txt: { badge: 'TXT', tone: 'text', label: '文本' },
  json: { badge: 'JSON', tone: 'text', label: 'JSON' },
  png: { badge: 'PNG', tone: 'image', label: '图片' },
  jpg: { badge: 'JPG', tone: 'image', label: '图片' },
  jpeg: { badge: 'JPG', tone: 'image', label: '图片' },
  webp: { badge: 'WEBP', tone: 'image', label: '图片' },
}

const KIND_BY_MIME = [
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml/, { badge: 'DOCX', tone: 'doc', label: 'Word 文档' }],
  [/^application\/vnd\.openxmlformats-officedocument\.presentationml/, { badge: 'PPTX', tone: 'slide', label: '演示文稿' }],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml/, { badge: 'XLSX', tone: 'sheet', label: '表格' }],
  [/^application\/pdf/, { badge: 'PDF', tone: 'pdf', label: 'PDF' }],
  [/^image\//, { badge: 'IMG', tone: 'image', label: '图片' }],
  [/^text\//, { badge: 'TXT', tone: 'text', label: '文本' }],
]

export function artifactKind(ref) {
  const name = String(ref?.name ?? '')
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  const byExt = KIND_BY_EXT[ext]
  if (byExt !== undefined) return byExt
  const mime = String(ref?.mime ?? '').toLowerCase()
  for (const [pattern, kind] of KIND_BY_MIME) {
    if (pattern.test(mime)) return kind
  }
  return { badge: ext.length > 0 ? ext.slice(0, 4).toUpperCase() : 'FILE', tone: 'file', label: '文件' }
}

export function formatBytes(size) {
  const value = Number(size)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/** 版本徽标：只有改稿产物（v2+）才显示，普通产物保持原样。 */
export function artifactVersionLabel(meta) {
  const version = Number(meta?.version)
  if (!Number.isInteger(version) || version < 2) return ''
  return `v${version}`
}

/** 改稿链说明：本地修改不会回流，避免用户误以为下载后手改会影响下一版。 */
export function artifactLineageText(meta) {
  if (meta?.parentId === undefined || meta?.parentId === null) return ''
  const version = Number(meta?.version)
  if (Number.isInteger(version) && version > 1) {
    return `第 ${version} 版 · 基于上一版重新生成，本地修改不包含在内`
  }
  return '基于上一版重新生成，本地修改不包含在内'
}

/**
 * @param {{ id?: unknown, name?: unknown, mime?: unknown, size?: unknown, version?: unknown, parentId?: unknown }} ref
 * @param {{ preview?: boolean, api: { artifactTicket: (id: string) => Promise<unknown>, artifact?: (id: string) => Promise<unknown>, artifactPreview?: (id: string) => Promise<string> } }} options
 */
export function createArtifactCard(ref, options) {
  const artifactId = String(ref?.id ?? '')
  const name = String(ref?.name ?? '').trim()
  const displayName = name.length > 0 ? name : `产物 ${artifactId.slice(-8)}`
  const kind = artifactKind(ref)
  const hint = el('div', { class: 'artifact-hint' })
  const versionBadge = el('span', { class: 'artifact-version', hidden: true })
  const lineage = el('div', { class: 'artifact-lineage', hidden: true })
  let busy = false

  const applyMeta = (meta) => {
    const label = artifactVersionLabel(meta)
    if (label.length > 0) {
      versionBadge.textContent = label
      versionBadge.hidden = false
    }
    const text = artifactLineageText(meta)
    if (text.length > 0) {
      lineage.textContent = text
      lineage.hidden = false
    }
  }
  applyMeta(ref)
  // tool.result 只带引用；版本链在产物元数据里，卡片挂载后补一次（失败不影响下载）。
  if (artifactId.length > 0 && typeof options.api?.artifact === 'function') {
    void Promise.resolve(options.api.artifact(artifactId))
      .then((detail) => applyMeta(detail?.artifact))
      .catch(() => undefined)
  }

  const download = el(
    'button',
    {
      type: 'button',
      class: 'artifact-download',
      attrs: { 'aria-label': `下载 ${displayName}` },
      onClick: async () => {
        if (busy) return
        busy = true
        download.disabled = true
        hint.textContent = ''
        hint.className = 'artifact-hint'
        try {
          const issued = await options.api.artifactTicket(artifactId)
          const url = issued !== null && typeof issued === 'object' ? issued.url : null
          if (typeof url !== 'string' || url.length === 0) {
            throw Object.assign(new Error('下载票据缺失'), { code: 'ARTIFACT_TICKET_INVALID' })
          }
          const anchor = el('a', {
            href: url,
            download: displayName,
            rel: 'noopener',
            attrs: { hidden: 'hidden' },
          })
          document.body.append(anchor)
          try {
            anchor.click()
          } finally {
            anchor.remove()
          }
        } catch (error) {
          const described = describeError(error)
          hint.textContent = described.message ?? '下载失败，请稍后重试'
          hint.className = 'artifact-hint is-error'
        } finally {
          busy = false
          download.disabled = false
        }
      },
    },
    [icon('download', 13), el('span', {}, '下载')],
  )

  const previewable =
    options.preview === true &&
    (kind.badge === 'DOCX' || kind.badge === 'PPTX' || kind.badge === 'XLSX') &&
    typeof options.api?.artifactPreview === 'function'
  const preview = previewable
    ? el(
        'button',
        {
          type: 'button',
          class: 'artifact-preview',
          attrs: { 'aria-label': `预览 ${displayName}` },
          onClick: async () => {
            if (busy) return
            busy = true
            preview.disabled = true
            download.disabled = true
            hint.textContent = ''
            hint.className = 'artifact-hint'
            try {
              const html = await options.api.artifactPreview(artifactId)
              if (typeof html !== 'string' || html.length === 0) {
                throw Object.assign(new Error('预览内容为空'), { code: 'ARTIFACT_PREVIEW_EMPTY' })
              }
              openHtmlPreview({ title: displayName, badge: kind.badge, html })
            } catch (error) {
              const described = describeError(error)
              hint.textContent = described.message ?? '预览失败，请稍后重试'
              hint.className = 'artifact-hint is-error'
            } finally {
              busy = false
              preview.disabled = false
              download.disabled = false
            }
          },
        },
        [icon('eye', 13), el('span', {}, '预览')],
      )
    : null

  return el('div', { class: 'artifact' }, [
    el('div', { class: 'artifact-card' }, [
      el('span', { class: `artifact-badge is-${kind.tone}`, attrs: { 'aria-hidden': 'true' } }, kind.badge),
      el('div', { class: 'artifact-main' }, [
        el('div', { class: 'artifact-name-row' }, [
          el('div', { class: 'artifact-name', title: displayName }, displayName),
          versionBadge,
        ]),
        el('div', { class: 'artifact-meta' }, `${kind.label} · ${formatBytes(ref?.size)}`),
      ]),
      el('div', { class: 'artifact-actions' }, [preview, download].filter((node) => node !== null)),
    ]),
    lineage,
    hint,
  ])
}
