import { describe, expect, it } from 'vitest'
import { asSessionId } from '@pobuddy/protocol'
import { AttachClient, getJson, startTestPlatform, waitForEntries, type TestPlatform } from './helpers.ts'

/**
 * E1–E8 验收：专家目录（我的/广场）、授权过滤、会话绑定与版本锁定、
 * 绑定技能真实可用、发布/下架、草稿生成不落库与越权。
 */
const OWNER = 'dev-owner-token'

async function admin(
  test: TestPlatform,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { authorization: `Bearer ${OWNER}` }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function clientGet(
  test: TestPlatform,
  memberId: string,
  path: string,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${test.platform.url}${path}`, { headers: { 'x-pobuddy-user': memberId } })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function clientWrite(
  test: TestPlatform,
  memberId: string,
  path: string,
  method: 'POST' | 'PATCH',
  body: unknown = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${test.platform.url}${path}`, {
    method,
    headers: { 'x-pobuddy-user': memberId, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function runTurn(test: TestPlatform, sessionId: string, text: string, memberId = 'u-chen'): Promise<any[]> {
  const clientNode = await AttachClient.connect(test.platform, {
    type: 'hello',
    sessionId: asSessionId(sessionId),
    role: 'editor',
    memberId,
  })
  await clientNode.waitFor((frames) => frames.some((frame) => frame.type === 'welcome'))
  clientNode.send({ type: 'submit', submissionId: `sub-${Date.now()}` as never, input: { text } })
  await clientNode.waitFor(
    (frames) =>
      frames.some(
        (frame) =>
          frame.type === 'event' &&
          frame.event.kind === 'entries' &&
          frame.event.entries.some((entry) => entry.type === 'assistant.message'),
      ),
  )
  const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=200`)
  clientNode.close()
  return page.json.entries
}

describe('E1–E8 专家 / 自定义 Agent', () => {
  it('目录：广场只返回已发布且授权的专家；我的含草稿；未授权按不存在；分页可用', async () => {
    const test = await startTestPlatform({ turns: [{ text: '未使用' }], clientApp: { enabled: true } })
    try {
      const plaza = await clientGet(test, 'u-chen', '/app/api/experts')
      expect(plaza.status).toBe(200)
      const ids = plaza.json.experts.map((item: any) => item.id)
      expect(ids).toEqual(expect.arrayContaining(['exp-seed-zhian', 'exp-seed-anjian']))
      expect(ids).not.toContain('exp-seed-gongwen')
      expect(plaza.json.total).toBe(2)
      expect(plaza.json.categories).toEqual(expect.arrayContaining(['治安管理', '案件办理']))
      const zhian = plaza.json.experts.find((item: any) => item.id === 'exp-seed-zhian')
      expect(zhian).toMatchObject({ status: 'published', publishedVersion: '1.0.0', canUse: true, mine: false })
      expect(zhian.skills).toEqual([])
      expect(zhian.knowledge.map((item: any) => item.id)).toEqual(['res-kb-handbook'])
      expect(zhian.greeting.length).toBeGreaterThan(0)

      // 非全员专家：不在授权名单的成员既看不到、也拿不到详情（不泄露存在性）。
      const outsider = await clientGet(test, 'u-he', '/app/api/experts')
      expect(outsider.json.experts.map((item: any) => item.id)).toEqual(['exp-seed-zhian'])
      const hidden = await clientGet(test, 'u-he', '/app/api/experts/exp-seed-anjian')
      expect(hidden.status).toBe(404)
      expect(hidden.json.error.code).toBe('EXPERT_NOT_FOUND')

      // 我的专家：包含本人所有状态的专家，按更新时间倒序，可分页。
      const mine = await clientGet(test, 'u-owner', '/app/api/experts?filter=mine')
      expect(mine.json.experts.map((item: any) => item.id).sort()).toEqual([
        'exp-seed-anjian',
        'exp-seed-gongwen',
        'exp-seed-zhian',
      ])
      expect(mine.json.experts.every((item: any) => item.mine)).toBe(true)
      const firstPage = await clientGet(test, 'u-owner', '/app/api/experts?filter=mine&limit=2')
      expect(firstPage.json.experts).toHaveLength(2)
      expect(typeof firstPage.json.nextCursor).toBe('string')
      const secondPage = await clientGet(
        test,
        'u-owner',
        `/app/api/experts?filter=mine&limit=2&cursor=${encodeURIComponent(firstPage.json.nextCursor)}`,
      )
      expect(secondPage.json.experts).toHaveLength(1)
      expect(secondPage.json.nextCursor).toBeNull()

      // 领域与关键词过滤走服务端。
      const byCategory = await clientGet(test, 'u-chen', '/app/api/experts?category=案件办理')
      expect(byCategory.json.experts.map((item: any) => item.id)).toEqual(['exp-seed-anjian'])
      const byQuery = await clientGet(test, 'u-chen', '/app/api/experts?q=治安')
      expect(byQuery.json.experts.map((item: any) => item.id)).toEqual(['exp-seed-zhian'])
    } finally {
      await test.close()
    }
  })

  it('绑定：无需显式模型即可建会话；发布新版本只影响新会话；下架与越权 fail-closed', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '已按新版本口径回复' }],
      clientApp: { enabled: true },
    })
    try {
      const first = await clientWrite(test, 'u-chen', '/app/api/sessions', 'POST', {
        expertId: 'exp-seed-anjian',
      })
      expect(first.status).toBe(201)
      expect(first.json.expert).toMatchObject({
        id: 'exp-seed-anjian',
        name: 'case-handling',
        displayName: '案件办理助手',
        version: '1.0.0',
      })
      expect(first.json.modelId).toBe('prov-deepseek/deepseek-flash')
      expect(first.json.title).toBe('案件办理助手')

      // 发布新版本：配置冻结为 v1.1.0。
      const published = await admin(test, '/admin/api/experts/exp-seed-anjian/publish', {
        method: 'POST',
        body: {
          version: '1.1.0',
          message: '收紧定性口径',
          config: {
            modelId: 'prov-deepseek/deepseek-flash',
            systemPrompt: 'MARK-EXPERT-V2 你是案件办理辅助专家，只做流程提示。',
            reasoningEffort: null,
            greeting: '新版本问候',
            starters: ['列出待办'],
          },
        },
      })
      expect(published.status).toBe(200)
      expect(published.json).toMatchObject({ status: 'published', version: '1.1.0', publishedVersion: '1.1.0' })
      expect(published.json.versions).toHaveLength(2)

      const second = await clientWrite(test, 'u-chen', '/app/api/sessions', 'POST', {
        expertId: 'exp-seed-anjian',
      })
      expect(second.status).toBe(201)
      expect(second.json.expert.version).toBe('1.1.0')

      // 旧会话仍锁定 v1.0.0，且重新打开摘要不随发布漂移。
      const reopened = await clientGet(test, 'u-chen', `/app/api/sessions/${first.json.id}`)
      expect(reopened.json.expert.version).toBe('1.0.0')

      // 新一轮请求携带新版本系统提示，且绑定资源正常展示。
      await runTurn(test, second.json.id, '请梳理材料')
      await waitForEntries(test.platform.url, second.json.id, 2)
      const systemText = (test.script.received[0]?.messages ?? [])
        .filter((message: any) => message.role === 'system')
        .map((message: any) => String(message.content))
        .join('\n')
      expect(systemText).toContain('MARK-EXPERT-V2')
      expect(systemText).not.toContain('MARK-EXPERT-V1')
      expect(second.json.resources.map((item: any) => item.name)).toEqual([])

      // 使用统计与审计：expert.bind 每次创建一条，sessionCount 累加。
      const listed = await admin(test, '/admin/api/experts')
      const anjian = listed.json.experts.find((item: any) => item.id === 'exp-seed-anjian')
      expect(anjian).toMatchObject({ sessionCount: 2, uniqueMemberCount: 1, ownerName: '林知远' })
      const bindAudit = await admin(test, '/admin/api/audit?action=expert.bind&limit=10')
      expect(bindAudit.json.events.length).toBeGreaterThanOrEqual(2)
      expect(bindAudit.json.events[0].detail.version).toBeDefined()

      // 越权成员：403 且留 denied 审计。
      const denied = await clientWrite(test, 'u-he', '/app/api/sessions', 'POST', {
        expertId: 'exp-seed-anjian',
      })
      expect(denied.status).toBe(403)
      expect(denied.json.error.code).toBe('EXPERT_NOT_AUTHORIZED')
      const deniedAudit = await admin(test, '/admin/api/audit?action=expert.use&result=denied&limit=10')
      expect(deniedAudit.json.events.some((event: any) => event.result === 'denied')).toBe(true)

      // 下架后新会话不可选；已绑定会话继续存在。
      const offline = await admin(test, '/admin/api/experts/exp-seed-anjian/offline', { method: 'POST' })
      expect(offline.json.status).toBe('offline')
      const blocked = await clientWrite(test, 'u-chen', '/app/api/sessions', 'POST', {
        expertId: 'exp-seed-anjian',
      })
      expect(blocked.status).toBe(409)
      expect(blocked.json.error.code).toBe('EXPERT_OFFLINE')
      const stillThere = await clientGet(test, 'u-chen', `/app/api/sessions/${first.json.id}`)
      expect(stillThere.status).toBe(200)
      expect(stillThere.json.expert.version).toBe('1.0.0')
      const plazaAfter = await clientGet(test, 'u-chen', '/app/api/experts')
      expect(plazaAfter.json.experts.map((item: any) => item.id)).not.toContain('exp-seed-anjian')
    } finally {
      await test.close()
    }
  })

  it('绑定技能与系统提示在会话内真实生效；工具集只含绑定项', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-expert-skill', name: 'skill', arguments: { name: 'document-outline' } }] },
        { text: '已按提纲结构起草' },
      ],
      clientApp: { enabled: true },
    })
    try {
      const created = await clientWrite(test, 'u-owner', '/app/api/sessions', 'POST', {
        expertId: 'exp-seed-gongwen',
      })
      expect(created.status).toBe(201)
      expect(created.json.expert.version).toBe('1.0.0')
      expect(created.json.resources).toEqual([
        expect.objectContaining({ resourceId: 'res-skill-doc-outline', name: 'document-outline', type: 'skill' }),
      ])

      const entries = await runTurn(test, created.json.id, '起草一份通知', 'u-owner')
      await waitForEntries(test.platform.url, created.json.id, 4)
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'skill', ok: true })
      expect(String(toolResult.data.summary)).toContain('公文提纲')

      // 专家只声明了技能：工具集 = 技能加载工具，不额外暴露目录。
      expect(test.script.received[0]?.tools?.map((tool: any) => tool.name)).toEqual(['skill'])
      expect(String(test.script.received[0]?.tools?.[0]?.description)).toContain('document-outline')
      const systemText = (test.script.received[0]?.messages ?? [])
        .filter((message: any) => message.role === 'system')
        .map((message: any) => String(message.content))
        .join('\n')
      expect(systemText).toContain('公文起草专家')
    } finally {
      await test.close()
    }
  })

  it('对话生成草稿只回显不落库；保存后仅本人可改、发布前不进广场；删除只允许未发布草稿', async () => {
    const draftPayload = {
      name: 'draft-helper',
      displayName: '研判草稿助手',
      description: '根据描述生成的专家草稿',
      whenToUse: '需要快速生成研判草稿时使用',
      category: '治安管理',
      tags: ['草稿', '研判'],
      systemPrompt: '你是研判草稿助手，按「结论 → 依据 → 建议」输出。',
      starters: ['研判以下情况：', '梳理依据：'],
      greeting: '我是研判草稿助手。',
    }
    const test = await startTestPlatform({
      turns: [{ text: `\`\`\`json\n${JSON.stringify(draftPayload)}\n\`\`\`` }],
      clientApp: { enabled: true },
    })
    try {
      const before = await admin(test, '/admin/api/experts')
      const draft = await clientWrite(test, 'u-chen', '/app/api/experts/draft', 'POST', {
        description: '帮我做一个研判草稿专家，先结论再依据',
      })
      expect(draft.status).toBe(200)
      expect(draft.json.draft).toMatchObject({
        name: 'draft-helper',
        displayName: '研判草稿助手',
        category: '治安管理',
        modelId: 'prov-deepseek/deepseek-flash',
      })
      expect(draft.json.draft.systemPrompt).toContain('研判草稿助手')
      expect(draft.json.note).toContain('尚未保存')
      const afterDraft = await admin(test, '/admin/api/experts')
      expect(afterDraft.json.stats.total).toBe(before.json.stats.total)

      // 显式保存为草稿（不自动发布）。
      const saved = await clientWrite(test, 'u-chen', '/app/api/experts', 'POST', {
        ...draftPayload,
        modelId: 'prov-deepseek/deepseek-flash',
      })
      expect(saved.status).toBe(201)
      expect(saved.json).toMatchObject({ status: 'draft', mine: true, canEdit: true, canUse: false })
      const mine = await clientGet(test, 'u-chen', '/app/api/experts?filter=mine')
      expect(mine.json.experts.map((item: any) => item.id)).toContain(saved.json.id)
      const plaza = await clientGet(test, 'u-chen', '/app/api/experts')
      expect(plaza.json.experts.map((item: any) => item.id)).not.toContain(saved.json.id)

      // 仅本人可改；草稿可改配置。
      const other = await clientWrite(test, 'u-he', `/app/api/experts/${saved.json.id}`, 'PATCH', {
        displayName: '改名',
      })
      expect(other.status).toBe(403)
      expect(other.json.error.code).toBe('EXPERT_NOT_AUTHORIZED')
      const patched = await clientWrite(test, 'u-chen', `/app/api/experts/${saved.json.id}`, 'PATCH', {
        displayName: '研判草稿助手（修订）',
      })
      expect(patched.status).toBe(200)
      expect(patched.json.displayName).toBe('研判草稿助手（修订）')

      // 管理员发布后，其他成员仍看不到（默认不授权）；本人因归属可见。
      const published = await admin(test, `/admin/api/experts/${saved.json.id}/publish`, {
        method: 'POST',
        body: { version: '1.0.0', message: '首次发布' },
      })
      expect(published.status).toBe(200)
      const plazaStill = await clientGet(test, 'u-he', '/app/api/experts')
      expect(plazaStill.json.experts.map((item: any) => item.id)).not.toContain(saved.json.id)
      const granted = await admin(test, `/admin/api/experts/${saved.json.id}/visibility`, {
        method: 'PUT',
        body: { allMembers: false, memberIds: ['u-chen'], teamIds: [] },
      })
      expect(granted.status).toBe(200)
      const plazaGranted = await clientGet(test, 'u-chen', '/app/api/experts')
      expect(plazaGranted.json.experts.map((item: any) => item.id)).toContain(saved.json.id)
      const visibleForHe = await clientGet(test, 'u-he', '/app/api/experts')
      expect(visibleForHe.json.experts.map((item: any) => item.id)).not.toContain(saved.json.id)

      // 已发布专家不允许删除；未发布草稿可以删除。
      const refused = await admin(test, `/admin/api/experts/${saved.json.id}`, { method: 'DELETE' })
      expect(refused.status).toBe(409)
      expect(refused.json.error.code).toBe('ADMIN_CONFLICT')
      const disposable = await admin(test, '/admin/api/experts', {
        method: 'POST',
        body: {
          displayName: '临时草稿',
          config: { modelId: 'prov-deepseek/deepseek-flash', systemPrompt: '临时' },
        },
      })
      expect(disposable.status).toBe(201)
      const deleted = await admin(test, `/admin/api/experts/${disposable.json.id}`, { method: 'DELETE' })
      expect(deleted.status).toBe(200)
      expect(deleted.json.deleted).toBe(true)
      const audit = await admin(test, '/admin/api/audit?limit=100')
      const actions = audit.json.events.map((event: any) => event.action)
      expect(actions).toEqual(
        expect.arrayContaining(['expert.create', 'expert.publish', 'expert.visibility', 'expert.delete']),
      )
    } finally {
      await test.close()
    }
  })
})
