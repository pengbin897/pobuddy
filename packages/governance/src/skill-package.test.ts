import { describe, expect, it } from 'vitest'
import {
  MemorySkillContentStore,
  canonicalSkillBundle,
  skillChecksum,
  signSkillChecksum,
  verifySkillSignature,
} from './skill-content.ts'
import {
  SkillPackageError,
  extractSkillBody,
  parseFrontmatter,
  parseSkillPackage,
  singleFileBundle,
} from './skill-package.ts'

const SKILL = `---
name: demo-skill
description: 演示技能
whenToUse: 只在测试时使用
category: 测试
tags: 测试, 演示
---

# 演示

按步骤执行。
`

describe('技能包：frontmatter 与正文', () => {
  it('解析 YAML 头并剥离出正文', () => {
    const front = parseFrontmatter(SKILL)
    expect(front.attributes['name']).toBe('demo-skill')
    expect(front.attributes['description']).toBe('演示技能')
    expect(front.body.trim()).toBe('# 演示\n\n按步骤执行。')

    const parsed = parseSkillPackage({ markdown: SKILL })
    expect(parsed).toMatchObject({
      name: 'demo-skill',
      description: '演示技能',
      whenToUse: '只在测试时使用',
      category: '测试',
      scripts: false,
    })
    expect(parsed.tags).toEqual(['测试', '演示'])
    expect(parsed.files[0]).toMatchObject({ path: 'SKILL.md' })
    expect(extractSkillBody(parsed.bundle)).toBe('# 演示\n\n按步骤执行。')
  })

  it('缺少 frontmatter / 名称非法 / 描述为空都拒绝', () => {
    expect(() => parseSkillPackage({ markdown: '# 无头' })).toThrow(SkillPackageError)
    expect(() => parseSkillPackage({ markdown: '---\nname: Bad Name\ndescription: x\n---\n' })).toThrow(
      /kebab-case/,
    )
    expect(() => parseSkillPackage({ markdown: '---\nname: ok-name\n---\n' })).toThrow(/description/)
  })
})

describe('技能包：校验和与签名', () => {
  it('同一内容在不同换行/键顺序下得到同一校验和', () => {
    const left: ReturnType<typeof singleFileBundle> = {
      entry: 'SKILL.md',
      files: { 'SKILL.md': 'a\r\nb\r\n', 'b.md': 'x' },
    }
    const right = { entry: 'SKILL.md', files: { 'b.md': 'x', 'SKILL.md': 'a\nb\n' } }
    expect(canonicalSkillBundle(left).files['SKILL.md']).toBe('a\nb\n')
    expect(skillChecksum(left)).toBe(skillChecksum(right))
  })

  it('签名能检出内容替换', () => {
    const checksum = skillChecksum(singleFileBundle('body'))
    const signature = signSkillChecksum(checksum, 'key-1')
    expect(verifySkillSignature(checksum, signature, 'key-1')).toBe(true)
    expect(verifySkillSignature(checksum, signature, 'key-2')).toBe(false)
    expect(verifySkillSignature(skillChecksum(singleFileBundle('tampered')), signature, 'key-1')).toBe(false)
  })

  it('内容寻址存储按引用读写并检测被替换的 blob', async () => {
    const store = new MemorySkillContentStore()
    const bundle = singleFileBundle('hello')
    const stored = await store.put(bundle)
    const read = await store.read(stored.ref)
    expect(read?.files['SKILL.md']).toBe('hello')
    expect(await store.list()).toEqual([stored.ref])

    // 直接替换同一引用下的内容：重算校验和必须不一致。
    const blobs = (store as unknown as { blobs: Map<string, unknown> }).blobs
    blobs.set(stored.ref, { entry: 'SKILL.md', files: { 'SKILL.md': 'evil' } })
    expect(skillChecksum((await store.read(stored.ref)) ?? bundle)).not.toBe(stored.ref)
  })
})

describe('技能包：路径与体积边界', () => {
  it('拒绝目录穿越、绝对路径与二进制内容', () => {
    const entry = { 'SKILL.md': SKILL }
    expect(() => parseSkillPackage({ files: { ...entry, '../evil.md': 'x' } })).toThrow(/路径/)
    expect(() => parseSkillPackage({ files: { ...entry, '/etc/passwd': 'x' } })).toThrow(/路径/)
    expect(() => parseSkillPackage({ files: { ...entry, 'bin.dat': 'a\u0000b' } })).toThrow(/纯文本/)
  })

  it('拒绝可执行脚本（S7 fail-closed）', () => {
    expect(() =>
      parseSkillPackage({ files: { 'SKILL.md': SKILL, 'run.sh': 'echo hi' } }),
    ).toThrow(/脚本/)
    // 显式开闸只影响校验，不代表有执行沙箱。
    const allowed = parseSkillPackage(
      { files: { 'SKILL.md': SKILL, 'run.sh': 'echo hi' } },
      { allowScripts: true },
    )
    expect(allowed.scripts).toBe(true)
  })

  it('文件数与总量超限被拒', () => {
    const files: Record<string, string> = { 'SKILL.md': SKILL }
    for (let index = 0; index < 70; index += 1) files[`f-${index}.md`] = 'x'
    expect(() => parseSkillPackage({ files })).toThrow(/文件数/)

    const big: Record<string, string> = { 'SKILL.md': SKILL, 'big.md': 'x'.repeat(300 * 1024) }
    expect(() => parseSkillPackage({ files: big })).toThrow(/总大小/)
  })
})
