import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { describe, expect, it } from 'vitest'
import { PobuddyError, asSessionId, asCallId, type JsonObject } from '@pobuddy/protocol'
import {
  ORG_SKILL_RANK,
  SkillToolExecHost,
  createSkillRuntime,
  type KernelSkillDocument,
  type KernelSkillPort,
  type KernelSkillSummary,
} from './skills.ts'

const SESSION = asSessionId('sess-skill-1')

function summary(name: string, extra: Partial<KernelSkillSummary> = {}): KernelSkillSummary {
  return {
    resourceId: `res-${name}`,
    name,
    description: `${name} 描述`,
    whenToUse: '测试时使用',
    version: '1.0.0',
    checksum: 'a'.repeat(64),
    ...extra,
  }
}

function documentOf(entry: KernelSkillSummary, body = '# 正文\n\n按步骤执行。'): KernelSkillDocument {
  return { ...entry, body, files: [{ path: 'SKILL.md', size: body.length }] }
}

function portOf(entries: readonly KernelSkillSummary[]): KernelSkillPort {
  return {
    catalog: async () => entries,
    load: async ({ name }) => {
      const entry = entries.find((item) => item.name === name)
      if (entry === undefined) throw new PobuddyError('SKILL_NOT_MOUNTED', `技能 ${name} 未挂载`)
      return documentOf(entry)
    },
  }
}

describe('内核技能运行时（S2）', () => {
  it('经 dsh-skill 注册表合并目录并按名加载', async () => {
    const ctx = new Context()
    await (ctx as unknown as { plugin(plugin: unknown, config?: unknown): Promise<unknown> }).plugin(SkillRegistry)
    const runtime = createSkillRuntime({
      ctx,
      port: portOf([summary('demo-skill'), summary('other-skill', { version: '2.0.0' })]),
      sessionId: SESSION,
    })
    try {
      const list = await runtime.list()
      expect(list.map((item) => item.name)).toEqual(['demo-skill', 'other-skill'])
      expect(list[0]).toMatchObject({ description: 'demo-skill 描述', provider: 'pobuddy-governance' })

      const loaded = await runtime.get('demo-skill')
      expect(loaded?.content).toContain('按步骤执行')
      expect(loaded?.metadata).toMatchObject({ version: '1.0.0' })

      // 非法名与未挂载名都按“没有这个技能”处理，不抛注册表内部错误。
      expect(await runtime.get('Bad Name')).toBeUndefined()
      await runtime.dispose()
      expect(await runtime.list()).toEqual([])
    } finally {
      await (ctx as unknown as { fiber?: { dispose(): unknown } }).fiber?.dispose()
    }
  })

  it('组织技能优先级低于内置包，高于用户目录', () => {
    expect(ORG_SKILL_RANK).toBeGreaterThan(0)
    expect(ORG_SKILL_RANK).toBeLessThan(600)
  })
})

describe('skill 工具执行端（S2/S7）', () => {
  const call = (name: unknown): { callId: ReturnType<typeof asCallId>; tool: string; args: JsonObject; sessionId: typeof SESSION; cwd: string } => ({
    callId: asCallId('call-1'),
    tool: 'skill',
    args: { name } as JsonObject,
    sessionId: SESSION,
    cwd: '/tmp',
  })

  it('加载成功时返回 <skill_content>，不执行包内文件', async () => {
    const host = new SkillToolExecHost({ port: portOf([summary('demo-skill')]) })
    const result = await host.invoke(call('demo-skill'), new AbortController().signal)
    expect(result.ok).toBe(true)
    const output = result.output as Record<string, unknown>
    expect(output['version']).toBe('1.0.0')
    expect(String(output['content'])).toContain('<skill_content name="demo-skill"')
    expect(String(output['content'])).toContain('按步骤执行')
    expect(Object.keys(output)).not.toContain('files')
  })

  it('未挂载保留结构化错误码，非法名与取消同样 fail-closed', async () => {
    const host = new SkillToolExecHost({ port: portOf([]) })
    const missing = await host.invoke(call('not-mounted'), new AbortController().signal)
    expect(missing).toMatchObject({ ok: false, error: { code: 'SKILL_NOT_MOUNTED' } })

    const invalid = await host.invoke(call('Bad Name'), new AbortController().signal)
    expect(invalid).toMatchObject({ ok: false, error: { code: 'SKILL_NOT_FOUND' } })

    const controller = new AbortController()
    controller.abort()
    const aborted = await host.invoke(call('demo-skill'), controller.signal)
    expect(aborted).toMatchObject({ ok: false, error: { code: 'EXEC_CANCELLED' } })

    const wrongTool = await host.invoke({ ...call('demo-skill'), tool: 'other' }, new AbortController().signal)
    expect(wrongTool).toMatchObject({ ok: false, error: { code: 'EXEC_UNAVAILABLE' } })
  })
})
