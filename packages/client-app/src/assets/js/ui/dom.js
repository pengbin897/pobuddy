/**
 * DOM 构造助手：全部走 textContent / setAttribute，禁止 innerHTML。
 * 用户、模型、工具文本一律作为文本节点插入。
 */
export function el(tag, props = {}, children = undefined) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class') node.className = String(value)
    else if (key === 'text') node.textContent = String(value)
    else if (key === 'dataset') {
      for (const [name, item] of Object.entries(value)) {
        if (item !== undefined && item !== null) node.dataset[name] = String(item)
      }
    } else if (key === 'attrs') {
      for (const [name, item] of Object.entries(value)) {
        if (item === undefined || item === null || item === false) continue
        node.setAttribute(name, String(item))
      }
    } else if (key === 'on' && value !== null && typeof value === 'object') {
      for (const [event, handler] of Object.entries(value)) {
        if (typeof handler === 'function') node.addEventListener(event, handler)
      }
    } else if (key === 'value') {
      node.value = String(value)
    } else if (key === 'checked') {
      node.checked = Boolean(value)
    } else if (key === 'disabled') {
      node.disabled = Boolean(value)
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else {
      node[key] = value
    }
  }
  append(node, children)
  return node
}

export function append(parent, children) {
  if (children === undefined || children === null || children === false) return parent
  if (Array.isArray(children)) {
    for (const child of children) append(parent, child)
    return parent
  }
  if (children instanceof Node) {
    parent.append(children)
    return parent
  }
  parent.append(document.createTextNode(String(children)))
  return parent
}

export function clear(node) {
  node.replaceChildren()
  return node
}

export function badge(label, tone = 'neutral') {
  return el('span', { class: `badge badge-${tone}` }, label)
}

export function button(label, onClick, options = {}) {
  return el(
    'button',
    {
      type: 'button',
      class: options.class ?? 'btn',
      disabled: options.disabled === true,
      title: options.title,
      onClick,
      ...(options.attrs === undefined ? {} : { attrs: options.attrs }),
    },
    label,
  )
}

export function statusDot(tone) {
  return el('span', { class: `dot dot-${tone}`, attrs: { 'aria-hidden': 'true' } })
}

export function field(label, control, hint) {
  return el('label', { class: 'field' }, [
    el('span', { class: 'field-label' }, label),
    control,
    hint === undefined ? null : el('span', { class: 'field-hint' }, hint),
  ])
}

export function emptyState(title, detail, action) {
  return el('div', { class: 'empty-state' }, [
    el('p', { class: 'empty-title' }, title),
    detail === undefined ? null : el('p', { class: 'empty-detail' }, detail),
    action ?? null,
  ])
}

export function errorBanner(error, actions = []) {
  const described = error?.described ?? error
  return el('div', { class: 'banner banner-danger', attrs: { role: 'alert' } }, [
    el('div', { class: 'banner-text' }, [
      el('strong', {}, described.title ?? '操作失败'),
      described.message === undefined ? null : el('span', {}, described.message),
      described.detail === undefined || described.detail === null ? null : el('span', { class: 'mono' }, described.detail),
      described.action === undefined ? null : el('span', { class: 'banner-action' }, described.action),
    ]),
    actions.length === 0 ? null : el('div', { class: 'banner-actions' }, actions),
  ])
}

export function infoBanner(text, tone = 'info', actions = []) {
  return el('div', { class: `banner banner-${tone}`, attrs: { role: 'status' } }, [
    el('div', { class: 'banner-text' }, text),
    actions.length === 0 ? null : el('div', { class: 'banner-actions' }, actions),
  ])
}

export function spinner(text = '加载中…') {
  return el('div', { class: 'loading' }, [el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), text])
}

/** 复制文本：优先异步剪贴板，非安全上下文退回隐藏 textarea。返回是否成功。 */
export function copyToClipboard(text) {
  const value = String(text ?? '')
  const clipboard = globalThis.navigator?.clipboard
  if (clipboard?.writeText !== undefined) return clipboard.writeText(value).then(() => true, () => false)
  const area = el('textarea', { class: 'sr-only' })
  area.value = value
  document.body.append(area)
  area.select()
  try {
    return Promise.resolve(document.execCommand('copy'))
  } catch {
    return Promise.resolve(false)
  } finally {
    area.remove()
  }
}
