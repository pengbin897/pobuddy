import { el } from './dom.js'

let layer = null
let current = null

function getLayer() {
  if (layer !== null && layer.isConnected) return layer
  layer = document.getElementById('layer')
  if (layer === null) {
    layer = el('div', { id: 'layer' })
    document.body.append(layer)
  }
  return layer
}

/**
 * 关闭当前弹层；模态与菜单共用同一个挂载点。
 */
export function closePopover() {
  if (current === null) return
  const node = current
  current = null
  node.remove()
}

/** 弹层挂载点：与菜单、模态共用，避免多个浮层抢 z-index。 */
export function overlayHost() {
  return getLayer()
}

/**
 * 以锚点打开浮层：默认右对齐（end），空间不足时向上翻转。
 * 关闭途径：再次调用、点击外部、Escape、窗口尺寸变化。
 */
export function openPopover(anchor, content, options = {}) {
  closePopover()
  const node = el('div', { class: `popover${options.class === undefined ? '' : ` ${options.class}`}`, attrs: { role: options.role ?? 'menu' } }, content)
  getLayer().append(node)

  const rect = anchor.getBoundingClientRect()
  const width = node.offsetWidth
  const height = node.offsetHeight
  const margin = 8
  const align = options.align ?? 'end'
  let left = align === 'start' ? rect.left : rect.right - width
  left = Math.min(Math.max(margin, left), window.innerWidth - width - margin)
  let top = rect.bottom + 6
  if (top + height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - height - 6)
  }
  node.style.left = `${Math.round(left)}px`
  node.style.top = `${Math.round(top)}px`

  const onPointerDown = (event) => {
    if (node.contains(event.target) || anchor.contains(event.target)) return
    close()
  }
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
      anchor.focus?.()
    }
  }
  const onReflow = () => close()

  function close() {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('resize', onReflow)
    if (current === node) current = null
    node.remove()
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('resize', onReflow)
  current = node

  return { element: node, close }
}

/** 菜单项：图标 + 文本 + 可选尾部内容。 */
export function menuItem(label, onClick, options = {}) {
  return el(
    'button',
    {
      type: 'button',
      class: `menu-item${options.active === true ? ' is-active' : ''}${options.danger === true ? ' is-danger' : ''}`,
      disabled: options.disabled === true,
      title: options.title,
      attrs: { role: 'menuitem' },
      onClick,
    },
    [
      options.icon ?? null,
      el('span', { class: 'menu-text' }, label),
      options.hint === undefined ? null : el('span', { class: 'menu-hint' }, options.hint),
      options.checked === true ? el('span', { class: 'menu-check' }, '✓') : null,
      options.trailing ?? null,
    ],
  )
}

export function menuLabel(text) {
  return el('div', { class: 'menu-label' }, text)
}

export function menuDivider() {
  return el('div', { class: 'menu-divider' })
}

/**
 * 二次确认对话框：替代 window.confirm，避免原生弹窗在桌面壳里被拦截或打断节奏。
 * 确认后执行 onConfirm；Escape、点遮罩或取消都只关闭。
 */
export function confirmAction(options) {
  const cancelButton = el(
    'button',
    { type: 'button', class: 'btn btn-quiet', onClick: () => close() },
    options.cancelText ?? '取消',
  )
  const confirmButton = el(
    'button',
    {
      type: 'button',
      class: `btn ${options.danger === true ? 'btn-danger' : 'btn-primary'}`,
      onClick: () => {
        close()
        options.onConfirm?.()
      },
    },
    options.confirmText ?? '确认',
  )
  const dialog = el(
    'div',
    { class: 'confirm-modal', attrs: { role: 'alertdialog', 'aria-modal': 'true', 'aria-label': options.title } },
    [
      el('h2', { class: 'confirm-title' }, options.title),
      options.message === undefined ? null : el('p', { class: 'confirm-message' }, options.message),
      el('div', { class: 'confirm-actions' }, [cancelButton, confirmButton]),
    ],
  )
  const mask = el('div', { class: 'modal-mask' }, [dialog])
  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
    }
  }
  // 捕获阶段挂在 window：先于设置模态与菜单的 document 级 Esc 处理，避免一次 Esc 关掉两层。
  window.addEventListener('keydown', onKeyDown, true)
  getLayer().append(mask)
  cancelButton.focus()

  function close() {
    window.removeEventListener('keydown', onKeyDown, true)
    mask.remove()
  }

  return { element: mask, close }
}

