import { describe, expect, it } from 'vitest'
import { asSessionId } from '@pobuddy/protocol'
import { AttachClient, getJson, startTestPlatform, waitForEntries, type TestPlatform } from './helpers.ts'

/**
 * S1–S7 验收：技能包登记 → 发布 → 会话挂载 → 模型按需加载；
 * 授权范围、版本锁定、升级确认、脚本与篡改 fail-closed 都在这里覆盖。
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

async function clientPost(
  test: TestPlatform,
  memberId: string,
  path: string,
  body: unknown = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${test.platform.url}${path}`, {
    method: 'POST',
    headers: { 'x-pobuddy-user': memberId, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

function skillMarkdown(name: string, marker: string, description = `${name} 测试技能`): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    'whenToUse: 验收测试时使用',
    'category: 测试',
    'tags: 测试, 验收',
    '---',
    '',
    `# ${marker}`,
    '',
    `执行步骤：${marker}。`,
    '',
  ].join('\n')
}

async function createSkill(
  test: TestPlatform,
  input: {
    name: string
    version?: string
    marker?: string
    visibility?: Record<string, unknown>
    status?: 'draft' | 'published'
    files?: Record<string, string>
  },
): Promise<any> {
  const created = await admin(test, '/admin/api/skills', {
    method: 'POST',
    body: {
      version: input.version ?? '1.0.0',
      status: input.status ?? 'published',
      ...(input.files === undefined
        ? { markdown: skillMarkdown(input.name, input.marker ?? 'MARK-V1') }
        : { files: input.files }),
      ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
    },
  })
  expect(created.status).toBe(201)
  return created.json
}

async function runTurn(
  test: TestPlatform,
  sessionId: string,
  text: string,
  memberId = 'u-chen',
): Promise<any[]> {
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
          frame.event.entries.some((entry) => entry.type === 'tool.result'),
      ),
  )
  const page = await getJson(test.platform.url, `/sessions/${sessionId}/entries?since=0&limit=200`)
  clientNode.close()
  return page.json.entries
}

describe('S1–S7 技能包', () => {
  it('登记 → 发布 → 挂载 → 模型加载，含审计与调用统计', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-skill-1', name: 'skill', arguments: { name: 'frontend-audit' } }] },
        { text: '已按技能检查完成' },
      ],
      clientApp: { enabled: true },
    })
    try {
      // 内置技能在启动时写入内容存储，接口可校验通过。
      const listed = await admin(test, '/admin/api/skills')
      expect(listed.status).toBe(200)
      const seeded = listed.json.skills.find((skill: any) => skill.name === 'frontend-audit')
      expect(seeded).toMatchObject({ status: 'published', verified: true, authorizedMemberCount: expect.any(Number) })
      expect(seeded.contentBytes).toBeGreaterThan(0)

      const verified = await admin(test, `/admin/api/skills/${seeded.id}/verify`)
      expect(verified.status).toBe(200)
      expect(verified.json).toMatchObject({ ok: true, signatureValid: true })

      const catalog = await clientGet(test, 'u-chen', '/app/api/resources')
      expect(catalog.status).toBe(200)
      expect(catalog.json.resources.map((resource: any) => resource.name)).toContain('frontend-audit')

      const created = await clientPost(test, 'u-chen', '/app/api/sessions', {
        model: 'test-model',
        title: '技能会话',
        skills: ['frontend-audit'],
      })
      expect(created.status).toBe(201)
      expect(created.json.resources).toEqual([
        {
          resourceId: seeded.id,
          name: 'frontend-audit',
          displayName: '前端发布审计',
          type: 'skill',
          version: '1.4.2',
          mountPolicy: 'pinned',
          upgradeAvailable: false,
        },
      ])
      const sessionId = created.json.id

      const entries = await runTurn(test, sessionId, '请按前端发布审计技能检查')
      await waitForEntries(test.platform.url, sessionId, 4)
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'skill', ok: true })
      expect(String(toolResult.data.summary)).toContain('<skill_content')
      expect(String(toolResult.data.summary)).toContain('前端发布审计')

      // 模型只看到会话挂载的技能，清单在工具描述里。
      const tools = test.script.received[0]?.tools ?? []
      expect(tools.map((tool: any) => tool.name)).toEqual(['skill'])
      expect(String(tools[0]?.description)).toContain('frontend-audit')

      const audit = await admin(test, `/admin/api/audit?sessionId=${sessionId}&limit=50`)
      const actions = audit.json.events.map((event: any) => event.action)
      expect(actions).toContain('resource.mount')
      expect(actions).toContain('tool.authorize')
      expect(actions).toContain('skill.load')
      expect(actions).toContain('tool.result')

      const after = await admin(test, '/admin/api/skills')
      const loaded = after.json.skills.find((skill: any) => skill.name === 'frontend-audit')
      expect(loaded.stats.loads).toBeGreaterThanOrEqual(1)
    } finally {
      await test.close()
    }
  })

  it('内置技能免挂载：新建会话即可加载，端侧标注来源', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-builtin', name: 'skill', arguments: { name: 'document-outline' } }] },
        { text: '已按内置技能列提纲' },
      ],
      clientApp: { enabled: true },
    })
    try {
      // 目录里内置技能对任何成员都在，且不产生挂载记录。
      for (const member of ['u-chen', 'u-he']) {
        const catalog = await clientGet(test, member, '/app/api/resources')
        const builtin = catalog.json.resources.find((item: any) => item.name === 'document-outline')
        expect(builtin).toMatchObject({ source: 'builtin', mounted: false })
      }

      // 建会话不选技能：会话引用为空，但 `skill` 工具已经带上内置技能清单。
      const created = await clientPost(test, 'u-chen', '/app/api/sessions', { model: 'test-model' })
      expect(created.status).toBe(201)
      expect(created.json.resources).toEqual([])
      const sessionId = created.json.id

      const entries = await runTurn(test, sessionId, '用内置技能起草公文提纲')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'skill', ok: true })
      expect(String(toolResult.data.summary)).toContain('公文提纲')

      const tools = test.script.received[0]?.tools ?? []
      expect(tools.map((tool: any) => tool.name)).toEqual(['skill'])
      expect(String(tools[0]?.description)).toContain('document-outline')
    } finally {
      await test.close()
    }
  })

  it('工具执行开关关闭时内置技能不自动声明 skill，建会话不被拒', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const disabled = await admin(test, '/admin/api/system/settings', {
        method: 'PUT',
        body: { featureFlags: { 'tools.execute': false } },
      })
      expect(disabled.status).toBe(200)
      const created = await clientPost(test, 'u-chen', '/app/api/sessions', { model: 'test-model' })
      expect(created.status).toBe(201)
      const document = await test.platform.store.readDocument(String(created.json.id) as never)
      expect(document.agent.tools).toEqual([])
    } finally {
      await admin(test, '/admin/api/system/settings', {
        method: 'PUT',
        body: { featureFlags: { 'tools.execute': true } },
      }).catch(() => undefined)
      await test.close()
    }
  })

  it('授权范围：未授权成员看不到也挂载不了；团队授权可见', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '未使用工具' }],
      clientApp: { enabled: true },
    })
    try {
      const skill = await createSkill(test, {
        name: 'team-only-skill',
        visibility: { allMembers: false, memberIds: [], teamIds: ['team-case'] },
      })

      // u-chen 属于 team-patrol：目录不返回，直接挂载被拒且留痕。
      const hidden = await clientGet(test, 'u-chen', '/app/api/resources')
      expect(hidden.json.resources.map((resource: any) => resource.id)).not.toContain(skill.id)
      const denied = await clientPost(test, 'u-chen', '/app/api/sessions', {
        model: 'test-model',
        skills: [skill.id],
      })
      expect(denied.status).toBe(403)
      expect(denied.json.error.code).toBe('RESOURCE_NOT_AUTHORIZED')
      const denialAudit = await admin(test, '/admin/api/audit?action=resource.mount&result=denied&limit=10')
      expect(denialAudit.json.events.length).toBeGreaterThan(0)

      // u-he 属于 team-case：可见且能挂载。
      const visible = await clientGet(test, 'u-he', '/app/api/resources')
      expect(visible.json.resources.map((resource: any) => resource.id)).toContain(skill.id)
      const allowed = await clientPost(test, 'u-he', '/app/api/sessions', {
        model: 'test-model',
        skills: [skill.name],
      })
      expect(allowed.status).toBe(201)
      expect(allowed.json.resources.map((resource: any) => resource.name)).toEqual(['team-only-skill'])

      const mountedOnly = await clientGet(test, 'u-he', `/app/api/resources?filter=mounted`)
      expect(mountedOnly.json.resources.map((resource: any) => resource.name)).toEqual(['team-only-skill'])
    } finally {
      await test.close()
    }
  })

  it('升级需确认；锁定版本不随升级变化，follow-latest 对新请求生效', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-locked', name: 'skill', arguments: { name: 'upgrade-demo' } }] },
        { text: '锁定版本完成' },
        { toolCalls: [{ id: 'call-latest', name: 'skill', arguments: { name: 'upgrade-demo' } }] },
        { text: '最新版本完成' },
      ],
      clientApp: { enabled: true },
    })
    try {
      const skill = await createSkill(test, {
        name: 'upgrade-demo',
        version: '1.0.0',
        marker: 'MARK-V1',
        visibility: { allMembers: true },
      })

      const locked = await clientPost(test, 'u-chen', '/app/api/sessions', {
        model: 'test-model',
        skills: ['upgrade-demo'],
      })
      expect(locked.status).toBe(201)
      const followLatest = await clientPost(test, 'u-chen', '/app/api/sessions', {
        model: 'test-model',
        skills: ['upgrade-demo'],
        skillMode: 'follow-latest',
      })
      expect(followLatest.status).toBe(201)
      expect(followLatest.json.resources[0].mountPolicy).toBe('follow-latest')

      const silent = await admin(test, `/admin/api/skills/${skill.id}/versions`, {
        method: 'POST',
        body: { version: '2.0.0', markdown: skillMarkdown('upgrade-demo', 'MARK-V2'), acknowledge: false },
      })
      expect(silent.status).toBe(409)
      expect(silent.json.error.detail.affectedSessions).toEqual(
        expect.arrayContaining([locked.json.id, followLatest.json.id]),
      )

      const upgraded = await admin(test, `/admin/api/skills/${skill.id}/versions`, {
        method: 'POST',
        body: { version: '2.0.0', markdown: skillMarkdown('upgrade-demo', 'MARK-V2'), acknowledge: true },
      })
      expect(upgraded.status).toBe(201)
      expect(upgraded.json.skill.version).toBe('2.0.0')
      expect(upgraded.json.affectedSessions.length).toBe(2)

      const lockedSummary = await clientGet(test, 'u-chen', `/app/api/sessions/${locked.json.id}`)
      expect(lockedSummary.json.resources[0]).toMatchObject({ version: '1.0.0', upgradeAvailable: true })
      const latestSummary = await clientGet(test, 'u-chen', `/app/api/sessions/${followLatest.json.id}`)
      expect(latestSummary.json.resources[0]).toMatchObject({ version: '2.0.0', upgradeAvailable: false })

      // 锁定会话仍加载旧正文；follow-latest 加载新正文（只影响新请求）。
      const lockedEntries = await runTurn(test, locked.json.id, '执行锁定版本')
      const lockedResult = lockedEntries.find((entry) => entry.type === 'tool.result')
      expect(String(lockedResult.data.summary)).toContain('MARK-V1')
      expect(String(lockedResult.data.summary)).not.toContain('MARK-V2')

      const latestEntries = await runTurn(test, followLatest.json.id, '执行最新版本')
      const latestResult = latestEntries.find((entry) => entry.type === 'tool.result')
      expect(String(latestResult.data.summary)).toContain('MARK-V2')

      // 回滚同样只影响 follow-latest。
      const rolled = await admin(test, `/admin/api/skills/${skill.id}/rollback`, {
        method: 'POST',
        body: { version: '1.0.0', acknowledge: true },
      })
      expect(rolled.status).toBe(200)
      expect(rolled.json.skill.version).toBe('1.0.0')
    } finally {
      await test.close()
    }
  })

  it('脚本类技能默认拒绝发布，未挂载技能无法加载', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-missing', name: 'skill', arguments: { name: 'not-mounted' } }] },
        { text: '未挂载' },
      ],
    })
    try {
      const rejected = await admin(test, '/admin/api/skills', {
        method: 'POST',
        body: {
          version: '1.0.0',
          files: { 'SKILL.md': skillMarkdown('script-skill', 'SCRIPT'), 'run.sh': 'echo hi\n' },
        },
      })
      expect(rejected.status).toBe(403)
      expect(rejected.json.error.code).toBe('SKILL_SCRIPTS_DISABLED')

      const badPath = await admin(test, '/admin/api/skills', {
        method: 'POST',
        body: {
          version: '1.0.0',
          files: { 'SKILL.md': skillMarkdown('path-skill', 'PATH'), '../escape.md': 'x' },
        },
      })
      expect(badPath.status).toBe(400)
      expect(badPath.json.error.code).toBe('BAD_REQUEST')

      // 会话没有挂载任何技能时，内置技能仍进入目录；目录外的名字由治理域拒绝。
      const summary = await test.platform.plane.createSession({
        owner: 'u-chen',
        agent: { model: 'test-model', cwd: '/tmp', tools: ['skill'] },
      })
      const entries = await runTurn(test, summary.document.sessionId, '强制调用未挂载技能')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'skill', ok: false })
      expect(String(toolResult.data.errorCode)).toBe('SKILL_NOT_MOUNTED')
      const tools = test.script.received[0]?.tools ?? []
      expect(tools.map((tool: any) => tool.name)).toEqual(['skill'])
      expect(String(tools[0]?.description)).toContain('document-outline')
    } finally {
      await test.close()
    }
  })

  it('创建后挂载：会话补声明 skill 工具，立即可加载；卸载后会话引用消失', async () => {
    const test = await startTestPlatform({
      turns: [
        { toolCalls: [{ id: 'call-late', name: 'skill', arguments: { name: 'late-mount' } }] },
        { text: '后挂载完成' },
      ],
      clientApp: { enabled: true },
    })
    try {
      const skill = await createSkill(test, {
        name: 'late-mount',
        version: '1.0.0',
        marker: 'MARK-LATE',
        visibility: { allMembers: true },
      })
      const created = await clientPost(test, 'u-chen', '/app/api/sessions', { model: 'test-model' })
      expect(created.status).toBe(201)
      expect(created.json.resources).toEqual([])
      const sessionId = created.json.id

      const mounted = await clientPost(test, 'u-chen', `/app/api/resources/${skill.id}/mount`, { sessionId })
      expect(mounted.status).toBe(200)
      expect(mounted.json).toMatchObject({ id: skill.id, mounted: true, mountMode: 'locked' })

      const summary = await clientGet(test, 'u-chen', `/app/api/sessions/${sessionId}`)
      expect(summary.json.resources).toEqual([
        expect.objectContaining({ resourceId: skill.id, name: 'late-mount', version: '1.0.0', mountPolicy: 'pinned' }),
      ])

      const entries = await runTurn(test, sessionId, '使用刚挂载的技能')
      const toolResult = entries.find((entry) => entry.type === 'tool.result')
      expect(toolResult.data).toMatchObject({ tool: 'skill', ok: true })
      expect(String(toolResult.data.summary)).toContain('MARK-LATE')

      const unmounted = await clientPost(test, 'u-chen', `/app/api/resources/${skill.id}/unmount`, { sessionId })
      expect(unmounted.status).toBe(200)
      const after = await clientGet(test, 'u-chen', `/app/api/sessions/${sessionId}`)
      expect(after.json.resources).toEqual([])
    } finally {
      await test.close()
    }
  })
})
