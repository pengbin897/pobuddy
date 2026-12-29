import { describeError } from '../core/errors.js'
import { artifactKind, formatBytes } from './artifact.js'
import { el } from './dom.js'
import { icon } from './icons.js'
import { overlayHost } from './menu.js'

/**
 * 附件 UI（设计 §6.6）。
 *
 * - 草稿 rail：图片 64px 缩略图、其他文件横向卡片；上传进度、失败重试、移除。
 * - 历史卡片：文件名 + 类型 + 大小 + 提取状态；点击预览。
 * - 预览：图片用 object URL + lightbox；文本/Office/压缩包展示提取文本。
 *
 * 端侧只拿得到 `uploadId` 与元数据，不接触存储路径；内容按需向控制面换取。
 */

const KIND_TONE = {
  text: 'text',
  image: 'image',
  office: 'doc',
  archive: 'sheet',
  unsupported: 'file',
}

const PREVIEW_PAGE = 20_000

/** 提取状态文案：与设计里的「已提取 8.4k 字符 / 仅保存 / 提取失败」一致。 */
export function extractLabel(extract) {
  if (extract === null || extract === undefined) return ''
  if (extract.status === 'ready') {
    const chars = Number(extract.chars ?? 0)
    const size = chars >= 10_000 ? `${Math.round(chars / 1000)}k` : `${chars}`
    return `已提取 ${size} 字符${extract.truncated === true ? '（已截断）' : ''}`
  }
  if (extract.status === 'skipped') return '仅保存'
  if (extract.status === 'failed') return '提取失败'
  return ''
}

export function uploadStatusLabel(item) {
  if (item.state === 'uploading') return item.progress > 0 ? `上传中 ${item.progress}%` : '上传中…'
  if (item.state === 'failed') return item.error?.message ?? '上传失败'
  return extractLabel(item.extract) || '已上传'
}

/**
 * 草稿 rail：订阅控制器变化重建条目，图片 object URL 只在条目存活期间保留。
 * 返回的 `render` 供外部（组合输入区的门禁刷新）复用。
 */
export function createAttachmentRail(controller) {
  const element = el('div', { class: 'attach-rail is-hidden', attrs: { role: 'list', 'aria-label': '待发送附件' } })
  const urls = new Map()

  function thumbUrl(item) {
    const cached = urls.get(item.localId)
    if (cached !== undefined) return cached
    if (item.kind !== 'image' || typeof URL?.createObjectURL !== 'function') return null
    const url = URL.createObjectURL(item.file)
    urls.set(item.localId, url)
    return url
  }

  function render() {
    const items = controller === null ? [] : controller.snapshot()
    const alive = new Set(items.map((item) => item.localId))
    for (const [key, url] of urls) {
      if (alive.has(key)) continue
      URL.revokeObjectURL(url)
      urls.delete(key)
    }
    element.classList.toggle('is-hidden', items.length === 0)
    element.replaceChildren(...items.map(renderItem))
  }

  function renderItem(item) {
    const status = uploadStatusLabel(item)
    const tone = KIND_TONE[item.kind] ?? 'file'
    const uploading = item.state === 'uploading'
    const failed = item.state === 'failed'
    const classes = [
      'attach-item',
      item.kind === 'image' ? 'is-image' : 'is-file',
      uploading ? 'is-uploading' : null,
      failed ? 'is-failed' : null,
    ]
      .filter((value) => value !== null)
      .join(' ')

    const media =
      item.kind === 'image'
        ? imageMedia(item, thumbUrl(item))
        : [
            el('span', { class: `attach-badge is-${tone}`, attrs: { 'aria-hidden': 'true' } }, badgeText(item)),
            el('span', { class: 'attach-main' }, [
              el('span', { class: 'attach-name', title: item.name }, item.name),
              el('span', { class: 'attach-meta' }, `${formatBytes(item.size)} · ${status}`),
              progressBar(item),
            ]),
          ]

    const actions = el('span', { class: 'attach-actions' }, [
      failed && item.retryable !== false
        ? el(
            'button',
            {
              type: 'button',
              class: 'attach-action',
              title: '重试上传',
              attrs: { 'aria-label': `重试上传 ${item.name}` },
              onClick: (event) => {
                event.stopPropagation()
                controller?.retry(item.localId)
                render()
              },
            },
            icon('refresh', 13),
          )
        : null,
      el(
        'button',
        {
          type: 'button',
          class: 'attach-action',
          title: '移除附件',
          attrs: { 'aria-label': `移除附件 ${item.name}` },
          onClick: (event) => {
            event.stopPropagation()
            controller?.remove(item.localId)
            render()
          },
        },
        icon('x', 13),
      ),
    ])

    return el(
      'div',
      {
        class: classes,
        attrs: { role: 'listitem', tabindex: '0' },
        title: `${item.name} · ${status}`,
      },
      [media, actions],
    )
  }

  function imageMedia(item, url) {
    const children = []
    if (url !== null) {
      children.push(el('img', { class: 'attach-thumb-img', src: url, alt: '', loading: 'lazy' }))
    } else {
      children.push(el('span', { class: 'attach-thumb-fallback' }, icon('paperclip', 16)))
    }
    if (item.state === 'uploading') children.push(el('span', { class: 'attach-thumb-spinner', attrs: { 'aria-hidden': 'true' } }))
    if (item.state === 'failed') children.push(el('span', { class: 'attach-thumb-error' }, icon('alert', 14)))
    return el('span', { class: 'attach-thumb', title: `${item.name} · ${uploadStatusLabel(item)}` }, children)
  }

  function progressBar(item) {
    if (item.state !== 'uploading') return null
    const bar = el('span', { class: 'attach-progress', attrs: { 'aria-hidden': 'true' } })
    const fill = el('span', { class: 'attach-progress-fill' })
    fill.style.width = item.progress > 0 ? `${item.progress}%` : '30%'
    bar.append(fill)
    bar.classList.toggle('is-indeterminate', item.progress <= 0)
    return bar
  }

  render()
  return {
    element,
    render,
    destroy() {
      for (const url of urls.values()) URL.revokeObjectURL(url)
      urls.clear()
      element.remove()
    },
  }
}

function badgeText(item) {
  const name = String(item.name ?? '')
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (item.kind === 'office' && ext.length > 0) return ext.slice(0, 4).toUpperCase()
  if (item.kind === 'archive') return 'ZIP'
  return ext.length > 0 ? ext.slice(0, 4).toUpperCase() : 'FILE'
}

/**
 * 整页拖拽：进入时显示全屏提示，松手把文件交给调用方（首页/对话页共用）。
 * 输入区内部的拖拽由组合输入区自己处理，这里通过 `.composer` 就近让路。
 */
export function createDropZone(target, options = {}) {
  const overlay = el('div', { class: 'drop-overlay is-hidden', attrs: { 'aria-hidden': 'true' } }, [
    el('div', { class: 'drop-card' }, [
      icon('paperclip', 22),
      el('strong', {}, options.title ?? '松开以上传附件'),
      el('span', { class: 'drop-hint' }, options.hint ?? '文本、图片、Word / Excel / PPT、ZIP；单条最多 10 个'),
    ]),
  ])
  document.body.append(overlay)
  let depth = 0

  function enabled() {
    return typeof options.enabled === 'function' ? options.enabled() !== false : true
  }

  function insideComposer(event) {
    const target = event.target
    return target instanceof Element && target.closest('.composer') !== null
  }

  function hasFiles(event) {
    return event.dataTransfer?.types?.includes?.('Files') === true
  }

  function show() {
    overlay.classList.remove('is-hidden')
  }

  function hide() {
    depth = 0
    overlay.classList.add('is-hidden')
  }

  function onDragEnter(event) {
    if (!enabled() || insideComposer(event) || !hasFiles(event)) return
    event.preventDefault()
    depth += 1
    show()
  }

  function onDragOver(event) {
    if (insideComposer(event) || !hasFiles(event)) return
    // 即使不可上传也吞掉 dragover/drop，避免浏览器直接打开文件、丢掉当前会话。
    event.preventDefault()
    if (!enabled()) return
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave() {
    depth = Math.max(0, depth - 1)
    if (depth === 0) hide()
  }

  function onDrop(event) {
    if (insideComposer(event)) return
    event.preventDefault()
    hide()
    if (!enabled()) return
    const files = event.dataTransfer?.files
    if (files !== undefined && files !== null && files.length > 0) options.onFiles?.(files)
  }

  target.addEventListener('dragenter', onDragEnter)
  target.addEventListener('dragover', onDragOver)
  target.addEventListener('dragleave', onDragLeave)
  target.addEventListener('drop', onDrop)

  return {
    element: overlay,
    hide,
    destroy() {
      hide()
      overlay.remove()
      target.removeEventListener('dragenter', onDragEnter)
      target.removeEventListener('dragover', onDragOver)
      target.removeEventListener('dragleave', onDragLeave)
      target.removeEventListener('drop', onDrop)
    },
  }
}

/**
 * 历史消息里的附件卡片：与产物卡同构，但数据来自 `user.message.attachments`。
 * 点击卡片预览；下载按钮单独存在，避免误触下载。
 */
export function createUserAttachmentCard(ref, options) {
  const name = String(ref?.name ?? '附件')
  const kind = artifactKind(ref)
  const tone = KIND_TONE[ref?.kind] ?? kind.tone ?? 'file'
  const extract = ref?.extract ?? null
  const status = extractLabel(extract)
  const meta = [kind.label, formatBytes(ref?.bytes), status].filter((item) => item.length > 0).join(' · ')

  const previewable =
    typeof options.api?.uploadContentBlob === 'function' &&
    (ref?.kind === 'image' || (extract !== null && extract.status !== 'skipped'))
  const open = () => openAttachmentPreview({ ref, sessionId: options.sessionId, api: options.api })

  const main = el(
    previewable ? 'button' : 'div',
    {
      type: previewable ? 'button' : undefined,
      class: 'attach-card-main',
      title: previewable ? `预览 ${name}` : name,
      ...(previewable ? { onClick: open } : {}),
    },
    [
      el('span', { class: `attach-badge is-${tone}`, attrs: { 'aria-hidden': 'true' } }, kind.badge),
      el('span', { class: 'attach-card-text' }, [
        el('span', { class: 'attach-name', title: name }, name),
        el('span', { class: 'attach-meta' }, meta),
      ]),
    ],
  )

  return el('div', { class: 'attach-card' }, [
    main,
    el(
      'button',
      {
        type: 'button',
        class: 'attach-action',
        title: `下载 ${name}`,
        attrs: { 'aria-label': `下载 ${name}` },
        onClick: () => void downloadAttachment({ ref, sessionId: options.sessionId, api: options.api }),
      },
      icon('download', 13),
    ),
  ])
}

async function downloadAttachment({ ref, sessionId, api }) {
  try {
    const blob = await api.uploadContentBlob(sessionId, ref.id)
    const url = URL.createObjectURL(blob)
    const anchor = el('a', { href: url, download: String(ref.name ?? 'attachment'), attrs: { hidden: 'hidden' } })
    document.body.append(anchor)
    try {
      anchor.click()
    } finally {
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    }
  } catch {
    // 下载失败不改变会话状态：用户可以重试或让服务端重新生成。
  }
}

/**
 * 预览弹层：图片走 lightbox，其余展示服务端提取文本。
 * 失败时只给错误与下载，不展示半截内容。
 */
export function openAttachmentPreview(options) {
  const ref = options.ref ?? {}
  const name = String(ref.name ?? '附件')
  const kind = artifactKind(ref)
  const extract = ref.extract ?? null
  const body = el('div', { class: 'attach-preview-body' })
  const closeButton = el(
    'button',
    { type: 'button', class: 'icon-btn preview-close', title: '关闭预览', attrs: { 'aria-label': '关闭预览' }, onClick: () => close() },
    icon('x', 15),
  )
  const downloadButton = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-quiet btn-sm',
      onClick: () => void downloadAttachment({ ref, sessionId: options.sessionId, api: options.api }),
    },
    [icon('download', 13), el('span', {}, '下载原文件')],
  )
  const dialog = el(
    'div',
    { class: 'preview-modal attach-preview', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': `${name} 预览` } },
    [
      el('div', { class: 'preview-modal-head' }, [
        el('div', { class: 'preview-modal-title' }, [
          el('span', { class: 'preview-modal-badge' }, kind.badge),
          el('strong', { title: name }, name),
        ]),
        el('div', { class: 'attach-preview-actions' }, [downloadButton, closeButton]),
      ]),
      body,
    ],
  )
  const mask = el('div', { class: 'modal-mask preview-mask' }, [dialog])
  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })
  const onKeyDown = (event) => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    close()
  }
  let objectUrl = null
  window.addEventListener('keydown', onKeyDown, true)
  overlayHost().append(mask)
  closeButton.focus()

  if (ref.kind === 'image') {
    void showImage()
  } else if (extract !== null && extract.status === 'failed') {
    showError(extract.error?.code ?? 'UPLOAD_EXTRACT_FAILED', extract.error?.message ?? '附件解析失败')
  } else if (extract === null || extract.status === 'skipped') {
    showError('UPLOAD_PREVIEW_UNAVAILABLE', '该附件仅保存原文件，暂不支持在线预览')
  } else {
    void showText()
  }

  async function showImage() {
    body.append(el('div', { class: 'attach-preview-loading' }, [el('span', { class: 'spinner' }), el('span', {}, '正在读取图片…')]))
    try {
      const blob = await options.api.uploadContentBlob(options.sessionId, ref.id)
      if (!mask.isConnected) return
      objectUrl = URL.createObjectURL(blob)
      body.replaceChildren(el('img', { class: 'attach-lightbox-img', src: objectUrl, alt: name }))
    } catch (error) {
      if (!mask.isConnected) return
      const described = describeError(error)
      showError(described.code, described.message ?? '图片读取失败')
    }
  }

  async function showText() {
    const loading = el('div', { class: 'attach-preview-loading' }, [
      el('span', { class: 'spinner' }),
      el('span', {}, '正在读取提取文本…'),
    ])
    body.replaceChildren(loading)
    try {
      const text = await options.api.uploadExtractText(options.sessionId, ref.id)
      if (!mask.isConnected) return
      renderText(String(text ?? ''))
    } catch (error) {
      if (!mask.isConnected) return
      const described = describeError(error)
      showError(described.code, described.message ?? '提取文本读取失败')
    }
  }

  function renderText(text) {
    const pre = el('pre', { class: 'attach-preview-text' }, text.slice(0, PREVIEW_PAGE))
    body.replaceChildren(
      el('div', { class: 'attach-preview-meta' }, `${extractLabel(extract)} · ${formatBytes(ref.bytes)}`),
      pre,
    )
    if (text.length <= PREVIEW_PAGE) return
    let offset = PREVIEW_PAGE
    const more = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-quiet btn-sm attach-preview-more',
        onClick: () => {
          const next = text.slice(offset, offset + PREVIEW_PAGE)
          pre.append(document.createTextNode(next))
          offset += PREVIEW_PAGE
          if (offset >= text.length) more.remove()
        },
      },
      '加载更多',
    )
    body.append(more)
  }

  function showError(code, message) {
    body.replaceChildren(
      el('div', { class: 'attach-preview-error' }, [
        icon('alert', 16),
        el('div', { class: 'attach-preview-error-text' }, [
          el('strong', {}, '无法预览'),
          el('span', {}, message),
          el('span', { class: 'mono' }, code),
        ]),
      ]),
    )
  }

  function close() {
    window.removeEventListener('keydown', onKeyDown, true)
    if (objectUrl !== null) {
      URL.revokeObjectURL(objectUrl)
      objectUrl = null
    }
    mask.remove()
  }

  return { element: mask, close }
}
