import { el } from './dom.js'
import { icon } from './icons.js'
import { overlayHost } from './menu.js'

/**
 * 文档预览模态：把服务端返回的自包含 HTML 放进无权限 iframe。
 *
 * 预览是产物内容的只读渲染，iframe 使用 `sandbox=""`（无脚本、无同源），
 * 服务端同时下发 CSP；端侧不注入任何 HTML 字符串，只给 iframe.srcdoc 赋值。
 */
export function openHtmlPreview(options) {
  const title = String(options.title ?? '文档预览')
  const badge = String(options.badge ?? '预览')
  const closeButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn preview-close',
      title: '关闭预览',
      attrs: { 'aria-label': '关闭预览' },
      onClick: () => close(),
    },
    icon('x', 15),
  )
  const frame = el('iframe', {
    class: 'preview-frame',
    attrs: {
      sandbox: '',
      referrerpolicy: 'no-referrer',
      title,
    },
  })
  // 用 DOM 属性而不是字符串拼接：预览 HTML 不进入应用文档树。
  frame.srcdoc = String(options.html ?? '')
  const dialog = el(
    'div',
    { class: 'preview-modal', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title } },
    [
      el('div', { class: 'preview-modal-head' }, [
        el('div', { class: 'preview-modal-title' }, [
          el('span', { class: 'preview-modal-badge' }, badge),
          el('strong', { title }, title),
        ]),
        closeButton,
      ]),
      el('div', { class: 'preview-modal-body' }, [frame]),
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
  window.addEventListener('keydown', onKeyDown, true)
  overlayHost().append(mask)
  closeButton.focus()

  function close() {
    window.removeEventListener('keydown', onKeyDown, true)
    mask.remove()
  }

  return { element: mask, close }
}
