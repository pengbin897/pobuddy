/**
 * Markdown 预览渲染：把 core/markdown.js 的语法树构造成 DOM。
 *
 * 全部走 ui/dom.js 的 el()/文本节点，不拼 HTML 字符串（CSP 只允许同源脚本样式，
 * 端侧也约定不出现 innerHTML）。流式输出按块复用节点：块源不变就沿用上一帧的
 * 节点，只有变化中的尾块会重建，既保持“不重建整条消息流”，也避免每帧全量重排。
 */
import { parseMarkdown, safeUrl } from '../core/markdown.js'
import { copyToClipboard, el } from './dom.js'
import { icon } from './icons.js'

/**
 * 创建一个 Markdown 视图。
 * @param {{ className?: string }} [options] - `className` 是根节点类名，默认 `markdown`。
 * @returns {{ element: HTMLElement, update: (source: string, settings?: { caret?: boolean }) => void }}
 */
export function createMarkdownView(options = {}) {
  const root = el('div', { class: options.className ?? 'markdown' })
  /** 上一帧的块缓存：{ raw, node }。 */
  let cache = []
  let caret = null

  function update(source, settings = {}) {
    const blocks = parseMarkdown(source)
    const nodes = []
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]
      const previous = cache[index]
      nodes.push(previous !== undefined && previous.raw === block.raw ? previous.node : renderBlock(block))
    }
    cache = blocks.map((block, index) => ({ raw: block.raw, node: nodes[index] }))
    caret = settings.caret === true ? (caret ?? el('span', { class: 'stream-caret', attrs: { 'aria-hidden': 'true' } })) : null
    reconcile(nodes, caret)
  }

  function reconcile(nodes, caretNode) {
    // caret 不算块：先摘下来，按块对齐后再挂到末尾。
    if (caretNode !== null && caretNode.parentNode === root) root.removeChild(caretNode)
    let position = 0
    for (const node of nodes) {
      if (root.childNodes[position] !== node) root.insertBefore(node, root.childNodes[position] ?? null)
      position += 1
    }
    while (root.childNodes.length > nodes.length) root.removeChild(root.lastChild)
    if (caretNode !== null) root.append(caretNode)
  }

  return { element: root, update }
}

// ── 块级渲染 ─────────────────────────────────────────────────────────

function renderBlock(block) {
  switch (block.type) {
    case 'heading':
      return el(`h${Math.min(6, Math.max(1, block.depth))}`, { class: 'md-heading' }, renderInline(block.inline))
    case 'paragraph':
      return el('p', { class: 'md-p' }, renderInline(block.inline))
    case 'code':
      return renderCode(block)
    case 'hr':
      return el('hr', { class: 'md-hr' })
    case 'blockquote':
      return el('blockquote', { class: 'md-quote' }, block.blocks.map((child) => renderBlock(child)))
    case 'list':
      return renderList(block)
    case 'table':
      return renderTable(block)
    default:
      return el('p', { class: 'md-p' })
  }
}

function renderCode(block) {
  const copy = el(
    'button',
    {
      type: 'button',
      class: 'md-code-copy',
      title: '复制代码',
      attrs: { 'aria-label': '复制代码' },
      onClick: () => {
        void copyToClipboard(block.value).then((ok) => {
          if (!ok) return
          copy.replaceChildren(icon('check', 13))
          setTimeout(() => copy.replaceChildren(icon('copy', 13)), 1400)
        })
      },
    },
    icon('copy', 13),
  )
  return el('div', { class: 'md-code' }, [
    el('div', { class: 'md-code-head' }, [el('span', { class: 'md-code-lang' }, block.lang ?? '代码'), copy]),
    el('pre', { class: 'md-pre' }, [el('code', { class: 'md-code-body' }, block.value)]),
  ])
}

function renderList(block) {
  const props = { class: 'md-list' }
  if (block.ordered && block.start !== 1) props.start = block.start
  const items = block.items.map((item) => {
    const children = []
    for (const child of item.blocks) {
      // 紧凑列表不包 <p>，与 Markdown 的显示习惯一致。
      if (!block.loose && child.type === 'paragraph') children.push(...renderInline(child.inline))
      else children.push(renderBlock(child))
    }
    return el('li', { class: 'md-li' }, children)
  })
  return el(block.ordered ? 'ol' : 'ul', props, items)
}

function renderTable(block) {
  const cell = (tag, inline, align) => {
    const props = { class: 'md-cell' }
    if (align !== null && align !== undefined) props.class = `md-cell md-cell-${align}`
    return el(tag, props, renderInline(inline))
  }
  const head = el('thead', {}, [el('tr', {}, block.header.map((inline, index) => cell('th', inline, block.align[index])))])
  const body = el(
    'tbody',
    {},
    block.rows.map((row) => el('tr', {}, row.map((inline, index) => cell('td', inline, block.align[index])))),
  )
  return el('div', { class: 'md-table-wrap' }, [el('table', { class: 'md-table' }, [head, body])])
}

// ── 行内渲染 ─────────────────────────────────────────────────────────

function renderInline(nodes) {
  const out = []
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out.push(node.value)
        break
      case 'code':
        out.push(el('code', { class: 'md-inline-code' }, node.value))
        break
      case 'strong':
        out.push(el('strong', {}, renderInline(node.children)))
        break
      case 'em':
        out.push(el('em', {}, renderInline(node.children)))
        break
      case 'del':
        out.push(el('del', {}, renderInline(node.children)))
        break
      case 'break':
        out.push(el('br'))
        break
      case 'link':
        out.push(renderLink(node))
        break
      case 'image':
        out.push(renderImage(node))
        break
      default:
        break
    }
  }
  return out
}

function renderLink(node) {
  const children = renderInline(node.children)
  const href = safeUrl(node.href)
  // 不安全或相对的地址不渲染成链接，只留标签文字。
  if (href === null) return el('span', { class: 'md-link-plain' }, children)
  const attrs = { href, target: '_blank', rel: 'noopener noreferrer' }
  if (typeof node.title === 'string' && node.title !== '') attrs.title = node.title
  return el('a', { class: 'md-link', attrs }, children)
}

function renderImage(node) {
  // CSP 的 img-src 只放行同源与 data:，远程图片会破图，统一退化成可点击的外部链接。
  const label = node.alt === '' ? node.src : node.alt
  const href = safeUrl(node.src)
  if (href === null) return el('span', { class: 'md-link-plain' }, label)
  return el('a', { class: 'md-link md-image', attrs: { href, target: '_blank', rel: 'noopener noreferrer' } }, label)
}
