import { describeError } from '../core/errors.js'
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

/**
 * 单行输入对话框（新建/重命名工作区）。
 *
 * `onSubmit` 抛错时把归一化后的原因显示在对话框内，不清空输入、不关闭，
 * 用户修正后可再次提交；成功才关闭并把焦点交回触发者。
 */
export function promptText(options) {
  const input = el('input', {
    type: 'text',
    class: 'input prompt-input',
    value: options.value ?? '',
    placeholder: options.placeholder ?? '',
    attrs: {
      'aria-label': options.label ?? options.title,
      maxlength: String(options.maxLength ?? 40),
      autocomplete: 'off',
    },
    onInput: () => hideError(),
  })
  const hint =
    options.hint === undefined ? null : el('p', { class: 'confirm-message prompt-hint' }, options.hint)
  const error = el('p', { class: 'prompt-error is-hidden', attrs: { role: 'alert' } })
  const cancelButton = el('button', { type: 'button', class: 'btn btn-quiet', onClick: () => close() }, '取消')
  const confirmButton = el('button', { type: 'submit', class: 'btn btn-primary' }, options.confirmText ?? '确定')
  const form = el(
    'form',
    {
      class: 'confirm-modal prompt-modal',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
      onSubmit: (event) => {
        event.preventDefault()
        void run()
      },
    },
    [
      el('h2', { class: 'confirm-title' }, options.title),
      options.message === undefined ? null : el('p', { class: 'confirm-message' }, options.message),
      el('div', { class: 'prompt-field' }, [input]),
      hint,
      error,
      el('div', { class: 'confirm-actions' }, [cancelButton, confirmButton]),
    ],
  )
  const mask = el('div', { class: 'modal-mask' }, [form])
  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })
  const onKeyDown = (event) => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    close()
  }
  window.addEventListener('keydown', onKeyDown, true)
  const trigger = document.activeElement
  getLayer().append(mask)
  input.focus()
  input.select()
  let busy = false

  function hideError() {
    error.textContent = ''
    error.classList.add('is-hidden')
  }

  function showError(message) {
    error.textContent = message
    error.classList.remove('is-hidden')
    input.focus()
  }

  async function run() {
    if (busy) return
    const value = input.value.trim()
    if (value.length === 0) {
      showError('请输入名称')
      return
    }
    busy = true
    confirmButton.disabled = true
    try {
      await options.onSubmit?.(value)
      close()
    } catch (failure) {
      showError(describeError(failure).message ?? '操作失败，请重试')
    } finally {
      busy = false
      confirmButton.disabled = false
    }
  }

  function close() {
    window.removeEventListener('keydown', onKeyDown, true)
    mask.remove()
    trigger?.focus?.()
  }

  return { element: mask, close, input }
}

