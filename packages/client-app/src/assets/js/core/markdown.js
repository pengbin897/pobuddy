/**
 * Markdown 解析（GFM 子集）：纯函数，不碰 DOM，可在 node 里单测。
 *
 * 端侧资源是 CSP 限定同源的裸 ES 模块，没有打包器也禁止 innerHTML，
 * 因此这里只产出语法树，由 ui/markdown.js 用 DOM 构造器渲染。
 *
 * 语义对齐 deepseek-harness 的 markdown 渲染包（可移植的部分）：
 * - 原始 HTML 不进入 DOM，按字面文本展示；
 * - 链接只放行 http / https / mailto，其余协议与相对地址退化为文本；
 * - 星号强调按“闭合标记前不是空白”即判定可闭合。CommonMark 还要求标点后
 *   紧跟空白或标点，中文正文里几乎不成立（`**注意：**后续`），所以单独放宽。
 */

const BLANK = /^[ \t]*$/
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const THEMATIC = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
const QUOTE = /^ {0,3}>[ \t]?/
const LIST_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/
const ESCAPABLE = '\\`*_{}[]()#+-.!|~<>"\'$%&,/:;=?@^'
const WORD = /[\p{L}\p{N}_]/u
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/**
 * 解析整段 Markdown。
 * @param {string} source - Markdown 原文。
 * @returns {Array<object>} 块级节点数组，块上的 `raw` 是它的源片段，供增量渲染比对。
 */
export function parseMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let pending = []
  let index = 0

  const flush = () => {
    if (pending.length === 0) return
    const raw = pending.join('\n')
    blocks.push({ type: 'paragraph', inline: parseInline(raw), raw })
    pending = []
  }

  while (index < lines.length) {
    const line = lines[index]

    if (BLANK.test(line)) {
      flush()
      index += 1
      continue
    }

    // Setext 标题只在段落恰好一行时成立：`---` 否则是分隔线。
    if (pending.length === 1) {
      const setext = SETEXT.exec(line)
      if (setext !== null) {
        blocks.push({
          type: 'heading',
          depth: setext[1][0] === '=' ? 1 : 2,
          inline: parseInline(pending[0].trim()),
          raw: `${pending[0]}\n${line}`,
        })
        pending = []
        index += 1
        continue
      }
    }

    const fence = FENCE.exec(line)
    if (fence !== null && !(fence[2][0] === '`' && fence[3].includes('`'))) {
      flush()
      index = readFence(lines, index, fence, blocks)
      continue
    }

    const heading = ATX.exec(line)
    if (heading !== null) {
      flush()
      blocks.push({ type: 'heading', depth: heading[1].length, inline: parseInline(stripClosingHashes(heading[2] ?? '')), raw: line })
      index += 1
      continue
    }

    if (THEMATIC.test(line)) {
      flush()
      blocks.push({ type: 'hr', raw: line })
      index += 1
      continue
    }

    if (QUOTE.test(line)) {
      flush()
      index = readBlockquote(lines, index, blocks)
      continue
    }

    const item = LIST_ITEM.exec(line)
    // 有序列表只有在从 1 开始时才能打断段落，否则 `2024. 年` 这类正文会被当成列表。
    if (item !== null && (pending.length === 0 || !/^\d/.test(item[2]) || Number(/^\d+/.exec(item[2])[0]) === 1)) {
      flush()
      index = readList(lines, index, blocks)
      continue
    }

    const align = tableAlign(lines, index)
    if (align !== null) {
      flush()
      index = readTable(lines, index, align, blocks)
      continue
    }

    pending.push(line)
    index += 1
  }
  flush()
  return blocks
}

/**
 * 解析行内 Markdown。
 * @param {string} source - 单段行内文本（可含软换行）。
 * @returns {Array<object>} 行内节点数组。
 */
export function parseInline(source) {
  const text = String(source ?? '')
  const nodes = []
  let buffer = ''
  let index = 0

  const flush = () => {
    if (buffer === '') return
    nodes.push({ type: 'text', value: buffer })
    buffer = ''
  }

  while (index < text.length) {
    const char = text[index]

    if (char === '\\') {
      const next = text[index + 1]
      if (next === '\n') {
        flush()
        nodes.push({ type: 'break' })
        index += 2
        continue
      }
      if (next !== undefined && ESCAPABLE.includes(next)) {
        buffer += next
        index += 2
        continue
      }
      buffer += char
      index += 1
      continue
    }

    if (char === '`') {
      const run = runLength(text, index, '`')
      const close = findRunClose(text, index + run, '`', run)
      if (close === -1) {
        buffer += text.slice(index, index + run)
        index += run
        continue
      }
      let value = text.slice(index + run, close).replace(/\n/g, ' ')
      if (value.length > 1 && value.startsWith(' ') && value.endsWith(' ') && value.trim() !== '') {
        value = value.slice(1, -1)
      }
      flush()
      nodes.push({ type: 'code', value })
      index = close + run
      continue
    }

    if (char === '\n') {
      if (/ {2,}$/.test(buffer)) {
        // 行尾两个空格：硬换行。
        buffer = buffer.replace(/[ \t]+$/, '')
        flush()
        nodes.push({ type: 'break' })
      } else {
        // 软换行保留为文本里的换行，交给 CSS 折叠成空格。
        buffer += '\n'
      }
      index += 1
      continue
    }

    if (char === '~' && text[index + 1] === '~') {
      const close = text.indexOf('~~', index + 2)
      if (close > index + 2 && !/\s/.test(text[close - 1])) {
        flush()
        nodes.push({ type: 'del', children: parseInline(text.slice(index + 2, close)) })
        index = close + 2
        continue
      }
      buffer += '~~'
      index += 2
      continue
    }

    // `***粗斜体***`：整段标记都是同一个长度，按 strong(em) 嵌套还原。
    if (char === '*' && runLength(text, index, char) >= 3) {
      const run = runLength(text, index, char)
      const close = findRunClose(text, index + run, char, run)
      if (close !== -1) {
        flush()
        nodes.push({ type: 'strong', children: [{ type: 'em', children: parseInline(text.slice(index + run, close)) }] })
        index = close + run
        continue
      }
      buffer += char.repeat(run)
      index += run
      continue
    }

    if (char === '*' || char === '_') {
      const run = runLength(text, index, char)
      const strong = run >= 2
      const marker = char.repeat(strong ? 2 : 1)
      const openEnd = index + marker.length
      const openable =
        openEnd < text.length && !/\s/.test(text[openEnd]) && (char !== '_' || !WORD.test(text[index - 1] ?? ''))
      if (openable) {
        const close = findEmphasisClose(text, openEnd, char, marker.length)
        if (close !== -1) {
          flush()
          nodes.push({ type: strong ? 'strong' : 'em', children: parseInline(text.slice(openEnd, close)) })
          index = close + marker.length
          continue
        }
      }
      buffer += marker
      index += marker.length
      continue
    }

    if (char === '[' || (char === '!' && text[index + 1] === '[')) {
      const image = char === '!'
      const label = findClosingBracket(text, image ? index + 1 : index)
      if (label !== -1 && text[label + 1] === '(') {
        const destination = readDestination(text, label + 1)
        if (destination !== null) {
          const labelSource = text.slice((image ? index + 1 : index) + 1, label)
          flush()
          if (image) {
            nodes.push({ type: 'image', src: destination.url, alt: plainText(parseInline(labelSource)), title: destination.title })
          } else {
            nodes.push({ type: 'link', href: destination.url, title: destination.title, children: parseInline(labelSource) })
          }
          index = destination.end
          continue
        }
      }
      buffer += char
      index += 1
      continue
    }

    if (char === '<') {
      const match = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(index))
      if (match !== null) {
        flush()
        nodes.push({ type: 'link', href: match[1], title: null, children: [{ type: 'text', value: match[1] }] })
        index += match[0].length
        continue
      }
    }

    if ((char === 'h' || char === 'H') && (index === 0 || !WORD.test(text[index - 1])) && /^https?:\/\//i.test(text.slice(index))) {
      const match = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(index))
      if (match !== null) {
        const url = match[0].replace(/[.,;:!?)\]}>"'。，；：！？、）】》」』]+$/, '')
        if (url.length > 'https://'.length) {
          flush()
          nodes.push({ type: 'link', href: url, title: null, children: [{ type: 'text', value: url }] })
          index += url.length
          continue
        }
      }
    }

    buffer += char
    index += 1
  }
  flush()
  return nodes
}

/**
 * 协议白名单：只认绝对的 http / https / mailto。
 * @param {string} value - 作者写入的地址。
 * @returns {string | null} 可渲染的地址；不合法时返回 null，由调用方退化为文本。
 */
export function safeUrl(value) {
  const url = String(value ?? '').trim()
  if (url === '') return null
  try {
    return SAFE_PROTOCOLS.has(new URL(url).protocol) ? url : null
  } catch {
    return null
  }
}

// ── 块级读取 ─────────────────────────────────────────────────────────

function readFence(lines, start, opening, blocks) {
  const marker = opening[2][0]
  const length = opening[2].length
  const closing = new RegExp(`^ {0,3}${marker === '`' ? '`' : '~'}{${length},}[ \\t]*$`)
  const indent = opening[1].length
  const content = []
  let index = start + 1
  while (index < lines.length && !closing.test(lines[index])) {
    content.push(lines[index].slice(Math.min(indent, leadingSpaces(lines[index]))))
    index += 1
  }
  const end = index < lines.length ? index + 1 : index
  blocks.push({
    type: 'code',
    lang: codeLanguage(opening[3].trim()),
    value: content.join('\n'),
    raw: lines.slice(start, end).join('\n'),
  })
  return end
}

function readBlockquote(lines, start, blocks) {
  const inner = []
  let index = start
  while (index < lines.length) {
    const line = lines[index]
    const marker = QUOTE.exec(line)
    if (marker !== null) {
      inner.push(line.slice(marker[0].length))
      index += 1
      continue
    }
    if (BLANK.test(line) || inner.length === 0 || startsBlock(line)) break
    // 惰性续行：引用里的段落在下一行没写 '>' 时仍属引用。
    inner.push(line)
    index += 1
  }
  blocks.push({ type: 'blockquote', blocks: parseMarkdown(inner.join('\n')), raw: lines.slice(start, index).join('\n') })
  return index
}

function readList(lines, start, blocks) {
  const first = LIST_ITEM.exec(lines[start])
  const ordered = /^\d/.test(first[2])
  const items = []
  let loose = false
  let index = start

  while (index < lines.length) {
    const match = LIST_ITEM.exec(lines[index])
    if (match === null || /^\d/.test(match[2]) !== ordered) break
    const indent = match[1].length
    const contentIndent = indent + match[2].length + Math.min(match[3].length, 4)
    const body = [match[4]]
    let cursor = index + 1
    let sawBlank = false

    while (cursor < lines.length) {
      const line = lines[cursor]
      if (BLANK.test(line)) {
        body.push('')
        sawBlank = true
        cursor += 1
        continue
      }
      const lineIndent = leadingSpaces(line)
      const next = LIST_ITEM.exec(line)
      // 条目之间的空行让整个列表变松散；条目内部空行由下面的源片段判断。
      if (next !== null && lineIndent <= indent) {
        if (sawBlank) loose = true
        break
      }
      // 列表之后的新块（表格、标题、正文等）：空行不导致松散，条目本身才是判据。
      if (lineIndent <= indent && startsBlock(line)) break
      if (lineIndent <= indent && sawBlank) break
      sawBlank = false
      if (lineIndent >= contentIndent) body.push(line.slice(contentIndent))
      else if (lineIndent > indent) body.push(line.slice(lineIndent))
      else body.push(line.replace(/^ {0,3}/, ''))
      cursor += 1
    }

    while (body.length > 0 && body[body.length - 1] === '') body.pop()
    const source = body.join('\n')
    // 松散列表：条目内部出现空行（段落之间），渲染时保留 <p> 间距。
    if (/\n[ \t]*\n/.test(source.trim())) loose = true
    items.push({ blocks: parseMarkdown(source) })
    index = cursor
  }

  blocks.push({
    type: 'list',
    ordered,
    start: ordered ? Number(/^\d+/.exec(first[2])[0]) : 1,
    loose,
    items,
    raw: lines.slice(start, index).join('\n'),
  })
  return index
}

function readTable(lines, start, align, blocks) {
  const header = splitRow(lines[start]).map((cell) => parseInline(cell))
  const rows = []
  let index = start + 2
  while (index < lines.length) {
    const line = lines[index]
    if (BLANK.test(line) || !line.includes('|')) break
    const cells = splitRow(line)
    const row = []
    for (let column = 0; column < align.length; column += 1) row.push(parseInline(cells[column] ?? ''))
    rows.push(row)
    index += 1
  }
  blocks.push({ type: 'table', align, header, rows, raw: lines.slice(start, index).join('\n') })
  return index
}

// ── 块级识别 ─────────────────────────────────────────────────────────

function startsBlock(line) {
  return FENCE.test(line) || ATX.test(line) || THEMATIC.test(line) || QUOTE.test(line) || LIST_ITEM.test(line)
}

function stripClosingHashes(content) {
  return content.replace(/[ \t]+#+[ \t]*$/, '').trim()
}

function codeLanguage(info) {
  const match = /^[\w+#.-]+/.exec(info)
  return match === null ? null : match[0]
}

function tableAlign(lines, index) {
  const header = lines[index]
  const delimiter = lines[index + 1]
  if (header === undefined || delimiter === undefined) return null
  if (!header.includes('|')) return null
  if (!/^ {0,3}\|?[ \t:|-]*-[ \t:|-]*\|?[ \t]*$/.test(delimiter)) return null
  const headerCells = splitRow(header)
  const cells = splitRow(delimiter)
  if (cells.length !== headerCells.length) return null
  const align = []
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null
    align.push(cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null)
  }
  return align
}

function splitRow(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells = []
  let buffer = ''
  let code = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '|') {
      buffer += '|'
      index += 1
      continue
    }
    if (char === '`') code += 1
    if (char === '|' && code % 2 === 0) {
      cells.push(buffer.trim())
      buffer = ''
      continue
    }
    buffer += char
  }
  cells.push(buffer.trim())
  return cells
}

// ── 行内助手 ─────────────────────────────────────────────────────────

function findClosingBracket(text, start) {
  let depth = 0
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '`') {
      const run = runLength(text, index, '`')
      const close = findRunClose(text, index + run, '`', run)
      index = (close === -1 ? index + run : close + run) - 1
      continue
    }
    if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function readDestination(text, open) {
  let index = open + 1
  while (index < text.length && /[ \t\n]/.test(text[index])) index += 1

  let url
  if (text[index] === '<') {
    const close = text.indexOf('>', index)
    if (close === -1) return null
    url = text.slice(index + 1, close)
    index = close + 1
  } else {
    const start = index
    let depth = 0
    while (index < text.length) {
      const char = text[index]
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '(') depth += 1
      else if (char === ')') {
        if (depth === 0) break
        depth -= 1
      } else if (/[ \t\n]/.test(char)) break
      index += 1
    }
    url = text.slice(start, index)
  }

  while (index < text.length && /[ \t\n]/.test(text[index])) index += 1
  let title = null
  const quote = text[index]
  if (quote === '"' || quote === "'" || quote === '(') {
    const close = text.indexOf(quote === '(' ? ')' : quote, index + 1)
    if (close === -1) return null
    title = text.slice(index + 1, close)
    index = close + 1
    while (index < text.length && /[ \t\n]/.test(text[index])) index += 1
  }
  if (text[index] !== ')') return null
  return { url: url.replace(/\\([!-/:-@[-`{-~])/g, '$1'), title, end: index + 1 }
}

/**
 * 找强调闭合标记：标记前不是空白即可闭合（中文标点后紧跟正文也能闭合）。
 * 闭合标记必须是独立的一段，不能被更长的一串 `**` 吞掉，否则 `*斜体 **粗** 尾*`
 * 会在内层 `**` 处提前收尾；下划线额外要求闭合后不是字母数字，避免拆开 `snake_case`。
 */
function findEmphasisClose(text, from, char, length) {
  const marker = char.repeat(length)
  let index = from
  while (index < text.length) {
    const at = text.indexOf(marker, index)
    if (at === -1) return -1
    const before = text[at - 1]
    const after = text[at + length]
    const standalone = at > from && before !== undefined && !/\s/.test(before) && before !== char && after !== char
    const wordSafe = char !== '_' || after === undefined || !WORD.test(after)
    if (standalone && wordSafe) return at
    index = at + length
  }
  return -1
}

function runLength(text, start, char) {
  let index = start
  while (text[index] === char) index += 1
  return index - start
}

function findRunClose(text, from, char, length) {
  const marker = char.repeat(length)
  let index = from
  while (index < text.length) {
    const at = text.indexOf(marker, index)
    if (at === -1) return -1
    if (text[at + length] !== char) return at
    index = at + length
  }
  return -1
}

function plainText(nodes) {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code') out += node.value
    else if (node.type === 'break') out += '\n'
    else if (node.children !== undefined) out += plainText(node.children)
  }
  return out
}

function leadingSpaces(line) {
  let count = 0
  while (line[count] === ' ') count += 1
  return count
}
