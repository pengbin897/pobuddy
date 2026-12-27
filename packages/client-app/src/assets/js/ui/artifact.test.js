import { describe, expect, it } from 'vitest'
import { artifactKind, artifactLineageText, artifactVersionLabel, formatBytes } from './artifact.js'

describe('产物卡格式化', () => {
  it('按扩展名与 MIME 识别产物类型', () => {
    expect(artifactKind({ name: '汇报.PPTX', mime: 'application/octet-stream' })).toMatchObject({ tone: 'slide' })
    expect(artifactKind({ name: '通知.docx', mime: '' })).toMatchObject({ tone: 'doc', badge: 'DOCX' })
    expect(artifactKind({ name: '统计表.xlsx' })).toMatchObject({ tone: 'sheet' })
    expect(artifactKind({ name: '说明.pdf' })).toMatchObject({ tone: 'pdf' })
    expect(artifactKind({ name: '现场图', mime: 'image/png' })).toMatchObject({ tone: 'image' })
    expect(artifactKind({ name: '记录', mime: 'text/plain; charset=utf-8' })).toMatchObject({ tone: 'text' })
    expect(artifactKind({ name: 'data.bin', mime: 'application/octet-stream' })).toMatchObject({
      badge: 'BIN',
      tone: 'file',
    })
    expect(artifactKind({ name: '', mime: '' })).toMatchObject({ badge: 'FILE', tone: 'file' })
  })

  it('字节数按 B/KB/MB 归一，异常值不抛错', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(120 * 1024)).toBe('120 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(-1)).toBe('0 B')
  })

  it('改稿产物才显示版本徽标与本地修改说明', () => {
    expect(artifactVersionLabel({ version: 1 })).toBe('')
    expect(artifactVersionLabel({ version: 2, parentId: 'art-1' })).toBe('v2')
    expect(artifactVersionLabel({ version: 'x' })).toBe('')
    expect(artifactLineageText({ version: 1 })).toBe('')
    expect(artifactLineageText({ version: 3, parentId: 'art-2' })).toContain('第 3 版')
    expect(artifactLineageText({ version: 3, parentId: 'art-2' })).toContain('本地修改不包含在内')
  })
})
