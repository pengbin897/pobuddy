import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown, safeUrl } from './markdown.js'

/** 展平行内节点，便于断言渲染后的文字。 */
function plain(nodes) {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code') out += node.value
    else if (node.type === 'break') out += '\n'
    else if (node.type === 'image') out += node.alt
    else if (node.children !== undefined) out += plain(node.children)
  }
  return out
}

describe('Markdown 块级解析', () => {
  it('标题、段落与分隔线各自成块', () => {
    const blocks = parseMarkdown('# 一级标题\n\n第一段\n第二行\n\n---')
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'paragraph', 'hr'])
    expect(blocks[0].depth).toBe(1)
    expect(plain(blocks[1].inline)).toBe('第一段\n第二行')
  })

  it('Setext 标题只在单行段落时生效，否则是分隔线', () => {
    expect(parseMarkdown('标题\n===')[0]).toMatchObject({ type: 'heading', depth: 1 })
    expect(parseMarkdown('段落一\n段落二\n---').map((block) => block.type)).toEqual(['paragraph', 'hr'])
    expect(parseMarkdown('段落\n\n---').map((block) => block.type)).toEqual(['paragraph', 'hr'])
  })

  it('围栏代码保留语言与原文，未闭合时读到结尾（流式）', () => {
    const blocks = parseMarkdown('```ts\nconst a = 1\n\nconsole.log(a)\n```\n\n~~~\n没有结尾')
    expect(blocks[0]).toMatchObject({ type: 'code', lang: 'ts', value: 'const a = 1\n\nconsole.log(a)' })
    expect(blocks[1]).toMatchObject({ type: 'code', lang: null, value: '没有结尾' })
  })

  it('列表区分有序起始、嵌套层级与松散状态', () => {
    const tight = parseMarkdown('1. 第一\n2. 第二\n   - 嵌套')
    expect(tight).toHaveLength(1)
    expect(tight[0]).toMatchObject({ type: 'list', ordered: true, start: 1, loose: false })
    expect(tight[0].items).toHaveLength(2)
    expect(tight[0].items[1].blocks.map((block) => block.type)).toEqual(['paragraph', 'list'])
    expect(tight[0].items[1].blocks[1].items[0].blocks[0].type).toBe('paragraph')

    const loose = parseMarkdown('- 第一段\n\n  第二段\n- 另一项')
    expect(loose[0].loose).toBe(true)
    expect(loose[0].items[0].blocks.map((block) => block.type)).toEqual(['paragraph', 'paragraph'])
  })

  it('有序列表只有从 1 开始时才打断段落', () => {
    expect(parseMarkdown('步骤\n1. 第一步').map((block) => block.type)).toEqual(['paragraph', 'list'])
    expect(parseMarkdown('年份\n2024. 年').map((block) => block.type)).toEqual(['paragraph'])
  })

  it('引用里的多个段落递归解析', () => {
    const blocks = parseMarkdown('> 第一段\n>\n> 第二段\n\n正文')
    expect(blocks[0].type).toBe('blockquote')
    expect(blocks[0].blocks.map((block) => block.type)).toEqual(['paragraph', 'paragraph'])
    expect(blocks[1].type).toBe('paragraph')
  })

  it('GFM 表格解析对齐与单元格', () => {
    const blocks = parseMarkdown('| 名称 | 数量 |\n| :--- | ---: |\n| 甲 | 12 |\n| 乙 | 3 |')
    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('table')
    expect(blocks[0].align).toEqual(['left', 'right'])
    expect(blocks[0].rows).toHaveLength(2)
    expect(plain(blocks[0].rows[0][0])).toBe('甲')
  })

  it('正文里的竖线不会误判成表格', () => {
    expect(parseMarkdown('a | b')[0].type).toBe('paragraph')
  })
})

describe('Markdown 行内解析', () => {
  it('中文标点后的加粗能正常闭合', () => {
    const nodes = parseInline('**注意：**后续内容')
    expect(nodes[0]).toMatchObject({ type: 'strong' })
    expect(plain(nodes[0].children)).toBe('注意：')
    expect(plain(nodes)).toBe('注意：后续内容')
  })

  it('标识符里的下划线不会被拆成强调', () => {
    expect(plain(parseInline('snake_case_name 保持原样'))).toBe('snake_case_name 保持原样')
  })

  it('强调可嵌套，内层 `**` 不会提前收尾', () => {
    const nodes = parseInline('*斜体 **粗体** 尾部*')
    expect(nodes).toHaveLength(1)
    expect(nodes[0].type).toBe('em')
    expect(plain(nodes)).toBe('斜体 粗体 尾部')
    expect(nodes[0].children.some((child) => child.type === 'strong')).toBe(true)

    const triple = parseInline('***粗斜体***')
    expect(triple[0].type).toBe('strong')
    expect(triple[0].children[0].type).toBe('em')
    expect(plain(triple)).toBe('粗斜体')
  })

  it('行内代码优先于强调，反引号不配对时保持字面量', () => {
    expect(parseInline('`**原样**`')[0]).toMatchObject({ type: 'code', value: '**原样**' })
    expect(plain(parseInline('单个 ` 反引号'))).toBe('单个 ` 反引号')
  })

  it('链接、标题与图片走协议白名单外的地址退化为文本', () => {
    const link = parseInline('[文档](https://example.com/a "标题")')[0]
    expect(link).toMatchObject({ type: 'link', href: 'https://example.com/a', title: '标题' })

    const unsafe = parseInline('[点我](javascript:alert(1))')[0]
    expect(unsafe.href).toBe('javascript:alert(1)')
    expect(safeUrl(unsafe.href)).toBeNull()

    expect(parseInline('![示意图](https://example.com/a.png)')[0]).toMatchObject({
      type: 'image',
      src: 'https://example.com/a.png',
      alt: '示意图',
    })
  })

  it('自动链接与裸 URL 都能识别，并去掉句末标点', () => {
    expect(parseInline('<https://example.com/x>')[0]).toMatchObject({ type: 'link', href: 'https://example.com/x' })
    const bare = parseInline('详见 https://example.com/doc。')[1]
    expect(bare).toMatchObject({ type: 'link', href: 'https://example.com/doc' })
  })

  it('删除线、硬换行与转义', () => {
    expect(parseInline('~~过期~~')[0].type).toBe('del')
    const nodes = parseInline('第一行  \n第二行')
    expect(nodes.some((node) => node.type === 'break')).toBe(true)
    expect(plain(parseInline('\\*不是强调\\*'))).toBe('*不是强调*')
  })
})

describe('地址白名单', () => {
  it('只放行 http / https / mailto', () => {
    expect(safeUrl('https://example.com')).toBe('https://example.com')
    expect(safeUrl('mailto:a@example.com')).toBe('mailto:a@example.com')
    expect(safeUrl('/relative/path')).toBeNull()
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('')).toBeNull()
  })
})
