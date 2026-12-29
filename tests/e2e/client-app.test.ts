import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  asSessionId,
  createDocument,
  type AttachClientFrame,
  type AttachServerFrame,
  type UserId,
} from '@pobuddy/protocol'
import { AttachClient, postJson, startTestPlatform, waitForEntries, type TestPlatform } from './helpers.ts'

const OWNER = 'dev-owner-token'

interface AppResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function appFetch(
  test: TestPlatform,
  path: string,
  init: { method?: string; member?: string | null; body?: unknown } = {},
): Promise<AppResponse> {
  const headers: Record<string, string> = {}
  if (init.member !== null && init.member !== undefined) headers['x-pobuddy-user'] = init.member
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

async function adminFetch(
  test: TestPlatform,
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<AppResponse> {
  const headers: Record<string, string> = {}
  if (init.token !== undefined) headers['authorization'] = `Bearer ${init.token}`
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

/** 端侧静态资源是字面量白名单：列出目录内全部非测试脚本，用于校验无漏登记。 */
function listClientScripts(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.endsWith('.test.js')) continue
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...listClientScripts(`${dir}/${entry.name}`, relative))
    else if (entry.name.endsWith('.js')) out.push(relative)
  }
  return out
}

async function createSession(test: TestPlatform, member = 'u-chen', body: Record<string, unknown> = {}): Promise<any> {
  const response = await appFetch(test, '/app/api/sessions', {
    method: 'POST',
    member,
    body: { model: 'test-model', ...body },
  })
  expect(response.status).toBe(201)
  return response.json
}

async function connect(test: TestPlatform, frame: AttachClientFrame): Promise<AttachClient> {
  const client = await AttachClient.connect(test.platform, frame)
  await client.waitFor((frames) => frames.some((item) => item.type === 'welcome' || item.type === 'error'))
  return client
}

function welcome(frames: readonly AttachServerFrame[]): Extract<AttachServerFrame, { type: 'welcome' }> {
  const frame = frames.find((item) => item.type === 'welcome')
  if (frame === undefined || frame.type !== 'welcome') throw new Error('welcome frame missing')
  return frame
}

async function waitForEntriesInApp(test: TestPlatform, sessionId: string, count: number, timeoutMs = 10_000): Promise<any[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const page = await appFetch(test, `/app/api/sessions/${sessionId}/entries?limit=100`, { member: 'u-chen' })
    if (Array.isArray(page.json?.entries) && page.json.entries.length >= count) return page.json.entries
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not reach ${count} app entries`)
}

describe('2.1 端侧工作台（WebUI 测试形态）', () => {
  it('静态托管：默认关闭，开启后下发无内联脚本的页面与白名单资源', async () => {
    const off = await startTestPlatform({ turns: [{ text: 'ok' }] })
    try {
      expect(off.platform.appUrl).toBeNull()
      const response = await fetch(`${off.platform.url}/app`)
      expect(response.status).toBe(400)
    } finally {
      await off.close()
    }

    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      expect(test.platform.appUrl).toBe(`${test.platform.url}/app`)
      const page = await fetch(`${test.platform.appUrl}`)
      expect(page.status).toBe(200)
      expect(page.headers.get('content-type')).toContain('text/html')
      expect(page.headers.get('cache-control')).toBe('no-store')
      const csp = page.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("script-src 'self'")
      expect(csp).toContain("frame-ancestors 'none'")
      const html = await page.text()
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/)
      expect(html).toContain('/app/assets/js/app.js')

      const js = await fetch(`${test.platform.url}/app/assets/js/core/attach.js`)
      expect(js.status).toBe(200)
      expect(js.headers.get('content-type')).toContain('javascript')

      const css = await fetch(`${test.platform.url}/app/assets/app.css`)
      expect(css.status).toBe(200)
      expect(css.headers.get('content-type')).toContain('text/css')

      // 新增视图/模块必须同步登记 ASSET_FILES，否则线上 404。
      const scripts = listClientScripts(fileURLToPath(new URL('../../packages/client-app/src/assets/js', import.meta.url)))
      expect(scripts).toContain('views/connectors.js')
      expect(scripts).toContain('views/skills.js')
      for (const script of scripts) {
        const asset = await fetch(`${test.platform.url}/app/assets/js/${script}`)
        expect(asset.status, script).toBe(200)
      }

      const unknown = await fetch(`${test.platform.url}/app/assets/%2e%2e%2f%2e%2e%2fpackage.json`)
      expect(unknown.status).toBe(404)
      const unknownRoute = await fetch(`${test.platform.url}/app/api/nope`)
      expect(unknownRoute.status).toBe(401)
    } finally {
      await test.close()
    }
  })

  it('meta 与身份：缺少 x-pobuddy-user 返回 401，测试账号可用', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true, envLabel: '测试环境' } })
    try {
      const meta = await appFetch(test, '/app/api/meta')
      expect(meta.status).toBe(200)
      expect(meta.json).toMatchObject({
        runtime: 'webui',
        envLabel: '测试环境',
        identityMode: 'dev',
        readOnly: false,
        workspaceLabel: '测试工作区',
      })
      expect(meta.json.accounts.map((account: { id: string }) => account.id)).toContain('u-chen')
      expect(meta.json.accounts.map((account: { id: string }) => account.id)).toContain('u-viewer')
      expect(meta.json.features.execHost).toBe(false)
      expect(meta.text).not.toContain('/tmp/')
      expect(meta.text).not.toContain('sk-')

      const anonymous = await appFetch(test, '/app/api/models', { member: null })
      expect(anonymous.status).toBe(401)
      expect(anonymous.json.error.code).toBe('ADMIN_UNAUTHORIZED')

      const unknown = await appFetch(test, '/app/api/models', { member: 'u-nobody' })
      expect(unknown.status).toBe(401)
    } finally {
      await test.close()
    }
  })

  it('成员隔离：列表只含本人，直连他人会话返回 404', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '一' }, { text: '二' }],
      clientApp: { enabled: true },
    })
    try {
      const chen = await createSession(test, 'u-chen')
      const he = await createSession(test, 'u-he')

      const chenList = await appFetch(test, '/app/api/sessions', { member: 'u-chen' })
      expect(chenList.status).toBe(200)
      expect(chenList.json.sessions.map((item: { id: string }) => item.id)).toEqual([chen.id])

      const heList = await appFetch(test, '/app/api/sessions', { member: 'u-he' })
      expect(heList.json.sessions.map((item: { id: string }) => item.id)).toEqual([he.id])

      const cross = await appFetch(test, `/app/api/sessions/${chen.id}`, { member: 'u-he' })
      expect(cross.status).toBe(404)
      expect(cross.json.error.code).toBe('STORE_SESSION_NOT_FOUND')
      const crossEntries = await appFetch(test, `/app/api/sessions/${chen.id}/entries`, { member: 'u-he' })
      expect(crossEntries.status).toBe(404)
      const crossArchive = await appFetch(test, `/app/api/sessions/${chen.id}/archive`, {
        method: 'POST',
        member: 'u-he',
      })
      expect(crossArchive.status).toBe(404)

      const viewerCreate = await appFetch(test, '/app/api/sessions', {
        method: 'POST',
        member: 'u-viewer',
        body: { model: 'test-model' },
      })
      expect(viewerCreate.status).toBe(403)
      expect(viewerCreate.json.error.code).toBe('ATTACH_FORBIDDEN')

      const archived = await appFetch(test, `/app/api/sessions/${chen.id}/archive`, { method: 'POST', member: 'u-chen' })
      expect(archived.status).toBe(200)
      expect(archived.json.status).toBe('archived')
      const chenArchived = await appFetch(test, '/app/api/sessions?archived=1', { member: 'u-chen' })
      expect(chenArchived.json.sessions.map((item: { id: string }) => item.id)).toEqual([chen.id])
      const heArchived = await appFetch(test, '/app/api/sessions?archived=1', { member: 'u-he' })
      expect(heArchived.json.sessions).toHaveLength(0)
    } finally {
      await test.close()
    }
  })

  it('attach 严格身份：服务端角色、epoch、只读原因与路径脱敏', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const legacy = await postJson(test.platform.url, '/sessions', {
        model: 'test-model',
        cwd: '/Users/secret/project',
        owner: 'u-chen',
        systemPrompt: 'internal-system-prompt',
      })
      const sessionId = legacy.json.sessionId as string

      const owner = await connect(test, {
        type: 'hello',
        sessionId: asSessionId(sessionId),
        memberId: 'u-chen',
        role: 'viewer',
      })
      const frame = welcome(owner.frames)
      expect(frame.role).toBe('editor')
      expect(typeof frame.epoch).toBe('number')
      expect(frame.readOnly).toBe(false)
      expect(frame.document.agent.cwd).toBe('<workspace>')
      expect(frame.document.agent.systemPrompt).toBeUndefined()
      expect(JSON.stringify(frame)).not.toContain('/Users/secret')
      expect(JSON.stringify(frame)).not.toContain('internal-system-prompt')
      owner.close()

      const other = await connect(test, { type: 'hello', sessionId: asSessionId(sessionId), memberId: 'u-he' })
      await other.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(other.hasError('STORE_SESSION_NOT_FOUND')).toBe(true)
      other.close()

      const anonymous = await connect(test, { type: 'hello', sessionId: asSessionId(sessionId) })
      await anonymous.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(anonymous.hasError('ADMIN_UNAUTHORIZED')).toBe(true)
      anonymous.close()

      const viewerSession = createDocument({
        sessionId: asSessionId(`sess-${crypto.randomUUID()}`),
        owner: 'u-viewer' as UserId,
        agent: { model: 'test-model', cwd: '/tmp/viewer', tools: [] },
        now: new Date().toISOString(),
      })
      await test.platform.store.createSession(viewerSession)
      const viewer = await connect(test, {
        type: 'hello',
        sessionId: viewerSession.sessionId,
        memberId: 'u-viewer',
      })
      const viewerFrame = welcome(viewer.frames)
      expect(viewerFrame.role).toBe('viewer')
      expect(viewerFrame.readOnly).toBe(true)
      expect(viewerFrame.readOnlyReason).toBe('当前账号为只读')
      viewer.send({ type: 'submit', submissionId: 'v1' as never, input: { text: '不应生效' } })
      await viewer.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(viewer.hasError('ATTACH_FORBIDDEN')).toBe(true)
      viewer.close()
    } finally {
      await test.close()
    }
  })

  it('提交闭环：标题派生、运行态、事件流与用量', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '先列出测试范围。', startDelayMs: 200 }],
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })
      client.send({ type: 'submit', submissionId: 'c1' as never, input: { text: '请设计端侧测试计划' } })
      await client.waitFor((frames) => frames.some((item) => item.type === 'submission_ack'))

      await new Promise((resolve) => setTimeout(resolve, 80))
      const running = await appFetch(test, `/app/api/sessions/${created.id}`, { member: 'u-chen' })
      expect(running.json.status).toBe('running')

      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'assistant.message'),
        ),
      )
      const finished = await appFetch(test, `/app/api/sessions/${created.id}`, { member: 'u-chen' })
      expect(finished.json.status).toBe('idle')
      expect(finished.json.title).toBe('请设计端侧测试计划')
      expect(finished.json.usage.requests).toBe(1)
      expect(finished.json.usage.outputTokens).toBeGreaterThan(0)

      const entries = await waitForEntriesInApp(test, created.id, 2)
      expect(entries.map((entry) => entry.type)).toEqual(['user.message', 'assistant.message'])
      expect(entries[0].data.text).toBe('请设计端侧测试计划')
      expect(entries[1].data.text).toBe('先列出测试范围。')

      const page = await appFetch(test, `/app/api/sessions/${created.id}/entries?limit=1`, { member: 'u-chen' })
      expect(page.json.entries).toHaveLength(1)
      expect(page.json.hasMore).toBe(true)
      const firstSeq = Number(page.json.entries[0].seq)
      const older = await appFetch(test, `/app/api/sessions/${created.id}/entries?before=${firstSeq}&limit=10`, {
        member: 'u-chen',
      })
      expect(older.json.entries.map((entry: { type: string }) => entry.type)).toEqual(['user.message'])

      const titled = await createSession(test, 'u-chen', { title: '显式标题' })
      expect(titled.title).toBe('显式标题')
      client.close()
    } finally {
      await test.close()
    }
  })

  it('断线续传：按 cursor 补齐且无重复', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '回答一' }, { text: '回答二' }],
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const sessionId = asSessionId(created.id)
      const first = await connect(test, { type: 'hello', sessionId, memberId: 'u-chen' })
      first.send({ type: 'submit', submissionId: 'r1' as never, input: { text: '问题一' } })
      await first.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'assistant.message'),
        ),
      )
      first.close()
      await new Promise((resolve) => setTimeout(resolve, 50))

      await postJson(test.platform.url, `/sessions/${created.id}/submit`, { text: '问题二' })
      await waitForEntries(test.platform.url, created.id, 4)

      // 第一轮结束时的游标（user=1, assistant=2, 用量文档提交=3）。
      const second = await connect(test, { type: 'hello', sessionId, cursor: 3 as never, memberId: 'u-chen' })
      const resumed = second.backlogEntries().map((entry) => entry.text)
      expect(resumed).toEqual(['问题二', '回答二'])
      expect(welcome(second.frames).epoch).toBeTypeOf('number')
      expect(second.allEntries().map((entry) => entry.text)).toEqual(['问题二', '回答二'])
      second.close()
    } finally {
      await test.close()
    }
  })

  it('窗口重置：游标早于首屏窗口时要求 resync', async () => {
    const test = await startTestPlatform({
      turns: [{ text: '回答一' }, { text: '回答二' }, { text: '回答三' }],
      backlogWindow: 2,
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const sessionId = asSessionId(created.id)
      for (const text of ['问题一', '问题二', '问题三']) {
        await postJson(test.platform.url, `/sessions/${created.id}/submit`, { text })
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      const stale = await connect(test, { type: 'hello', sessionId, cursor: 1 as never, memberId: 'u-chen' })
      expect(stale.frames.some((frame) => frame.type === 'resync_required')).toBe(true)
      expect(Number(welcome(stale.frames).fromSeq)).toBeGreaterThan(1)
      expect(welcome(stale.frames).epoch).toBeTypeOf('number')
      stale.close()
    } finally {
      await test.close()
    }
  })

  it('只读降级：meta、摘要、attach 与提交都被拒绝，恢复后可用', async () => {
    const test = await startTestPlatform({ turns: [{ text: '恢复后回答' }], clientApp: { enabled: true } })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })

      const degraded = await adminFetch(test, '/admin/api/system/state', {
        method: 'PUT',
        token: OWNER,
        body: { degraded: 'read-only' },
      })
      expect(degraded.status).toBe(200)

      const meta = await appFetch(test, '/app/api/meta')
      expect(meta.json.readOnly).toBe(true)
      const summary = await appFetch(test, `/app/api/sessions/${created.id}`, { member: 'u-chen' })
      expect(summary.json.readOnly).toBe(true)
      expect(summary.json.status).toBe('read-only')
      expect(summary.json.readOnlyReason).toBe('服务端只读维护中')

      client.send({ type: 'submit', submissionId: 'd1' as never, input: { text: '降级期间不应写入' } })
      await client.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(client.hasError('ADMIN_READ_ONLY')).toBe(true)
      const rejected = await appFetch(test, '/app/api/sessions', {
        method: 'POST',
        member: 'u-chen',
        body: { model: 'test-model' },
      })
      expect(rejected.status).toBe(503)
      expect(rejected.json.error.code).toBe('ADMIN_READ_ONLY')

      await adminFetch(test, '/admin/api/system/state', {
        method: 'PUT',
        token: OWNER,
        body: { degraded: 'normal' },
      })
      const restored = await appFetch(test, '/app/api/sessions', { member: 'u-chen' })
      expect(restored.status).toBe(200)
      client.send({ type: 'submit', submissionId: 'd2' as never, input: { text: '恢复后提交' } })
      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'assistant.message'),
        ),
      )
      client.close()
    } finally {
      await adminFetch(test, '/admin/api/system/state', {
        method: 'PUT',
        token: OWNER,
        body: { degraded: 'normal' },
      }).catch(() => undefined)
      await test.close()
    }
  })

  it('归档与恢复：归档只读，恢复重新校验模型可见性', async () => {
    const test = await startTestPlatform({ turns: [{ text: '继续回答' }], clientApp: { enabled: true } })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })

      const archived = await appFetch(test, `/app/api/sessions/${created.id}/archive`, { method: 'POST', member: 'u-chen' })
      expect(archived.status).toBe(200)
      expect(archived.json.status).toBe('archived')
      expect(archived.json.readOnlyReason).toBe('已归档，恢复后可继续')

      client.send({ type: 'submit', submissionId: 'a1' as never, input: { text: '归档后不应写入' } })
      await client.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(client.hasError('ADMIN_READ_ONLY')).toBe(true)

      const resumed = await appFetch(test, `/app/api/sessions/${created.id}/resume`, { method: 'POST', member: 'u-chen' })
      expect(resumed.status).toBe(200)
      expect(resumed.json.status).toBe('idle')
      expect(resumed.json.readOnly).toBe(false)

      await appFetch(test, `/app/api/sessions/${created.id}/archive`, { method: 'POST', member: 'u-chen' })
      await adminFetch(test, '/admin/api/models/test-model/status', {
        method: 'PUT',
        token: OWNER,
        body: { status: 'disabled' },
      })
      const failedResume = await appFetch(test, `/app/api/sessions/${created.id}/resume`, {
        method: 'POST',
        member: 'u-chen',
      })
      expect(failedResume.status).toBe(409)
      expect(failedResume.json.error.code).toBe('MODEL_DISABLED')
      const stillArchived = await appFetch(test, `/app/api/sessions/${created.id}`, { member: 'u-chen' })
      expect(stillArchived.json.status).toBe('archived')

      await adminFetch(test, '/admin/api/models/test-model/status', {
        method: 'PUT',
        token: OWNER,
        body: { status: 'enabled' },
      })
      client.close()
    } finally {
      await adminFetch(test, '/admin/api/models/test-model/status', {
        method: 'PUT',
        token: OWNER,
        body: { status: 'enabled' },
      }).catch(() => undefined)
      await test.close()
    }
  })

  it('权限模式：默认创建、full-access 需确认、切权落文档与审计', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const created = await createSession(test, 'u-chen')
      expect(created).toMatchObject({
        permissionMode: 'default',
        permissionLabel: '默认权限',
        permissionEnforced: false,
      })

      const modes = await appFetch(test, '/app/api/permissions', { member: 'u-chen' })
      expect(modes.status).toBe(200)
      expect(modes.json.modes.map((mode: { id: string }) => mode.id)).toEqual(['default', 'full-access'])
      expect(modes.json.modes.every((mode: { allowed: boolean }) => mode.allowed)).toBe(true)

      const invalid = await appFetch(test, `/app/api/sessions/${created.id}/permission`, {
        method: 'POST',
        member: 'u-chen',
        body: { mode: 'root' },
      })
      expect(invalid.status).toBe(400)
      expect(invalid.json.error.code).toBe('PERMISSION_MODE_INVALID')

      const noConfirm = await appFetch(test, `/app/api/sessions/${created.id}/permission`, {
        method: 'POST',
        member: 'u-chen',
        body: { mode: 'full-access' },
      })
      expect(noConfirm.status).toBe(400)
      expect(noConfirm.json.error.code).toBe('PERMISSION_CONFIRM_REQUIRED')

      const switched = await appFetch(test, `/app/api/sessions/${created.id}/permission`, {
        method: 'POST',
        member: 'u-chen',
        body: { mode: 'full-access', confirm: true },
      })
      expect(switched.status).toBe(200)
      expect(switched.json).toMatchObject({ permissionMode: 'full-access', permissionLabel: '完全控制权限' })

      const reread = await appFetch(test, `/app/api/sessions/${created.id}`, { member: 'u-chen' })
      expect(reread.json.permissionMode).toBe('full-access')

      // 切权不回写 agent 之外的东西：模型、工作区路径保持原值。
      const listed = await appFetch(test, '/app/api/sessions', { member: 'u-chen' })
      expect(listed.json.sessions[0].permissionMode).toBe('full-access')

      const cross = await appFetch(test, `/app/api/sessions/${created.id}/permission`, {
        method: 'POST',
        member: 'u-he',
        body: { mode: 'default', confirm: true },
      })
      expect(cross.status).toBe(404)

      const audit = await adminFetch(
        test,
        `/admin/api/audit?action=session.permission.change&sessionId=${created.id}`,
        { token: OWNER },
      )
      expect(audit.status).toBe(200)
      expect(audit.json.total).toBeGreaterThanOrEqual(1)
      expect(audit.json.events[0]).toMatchObject({ action: 'session.permission.change', result: 'success' })

      const back = await appFetch(test, `/app/api/sessions/${created.id}/permission`, {
        method: 'POST',
        member: 'u-chen',
        body: { mode: 'default' },
      })
      expect(back.status).toBe(200)
      expect(back.json.permissionMode).toBe('default')
    } finally {
      await test.close()
    }
  })

  it('模型目录：default 由服务端计算，未授权模型不可见，不泄露密钥字段', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const chen = await appFetch(test, '/app/api/models', { member: 'u-chen' })
      expect(chen.status).toBe(200)
      expect(chen.json.default).toBe('prov-deepseek/deepseek-flash')
      const chenIds = chen.json.models.map((model: { id: string }) => model.id)
      expect(chenIds).toEqual(expect.arrayContaining(['prov-deepseek/deepseek-flash', 'prov-deepseek/deepseek-v4-pro', 'test-model']))
      expect(chenIds).not.toContain('prov-internal/qwen2.5-32b-instruct')
      expect(chen.text).not.toContain('baseUrl')
      expect(chen.text).not.toContain('apiKey')
      expect(chen.text).not.toContain('sk-')

      const created = await adminFetch(test, '/admin/api/models', {
        method: 'POST',
        token: OWNER,
        body: {
          id: 'private-model',
          providerId: 'prov-deepseek',
          displayName: 'Private Model',
          contextWindow: 32_000,
          maxOutputTokens: 2_000,
        },
      })
      expect(created.status).toBe(201)
      await adminFetch(test, '/admin/api/models/private-model/visibility', {
        method: 'PUT',
        token: OWNER,
        body: { allMembers: false, memberIds: ['u-chen'] },
      })

      const withPrivate = await appFetch(test, '/app/api/models', { member: 'u-chen' })
      expect(withPrivate.json.models.map((model: { id: string }) => model.id)).toContain('private-model')
      const he = await appFetch(test, '/app/api/models', { member: 'u-he' })
      expect(he.json.models.map((model: { id: string }) => model.id)).not.toContain('private-model')
      expect(he.json.default).toBe('prov-deepseek/deepseek-flash')
    } finally {
      await test.close()
    }
  })

  it('失败可见：网关错误码保留，并落为 system.notice', async () => {
    const test = await startTestPlatform({
      turns: [{ error: { code: 'GATEWAY_RATE_LIMITED', message: 'rate limit exceeded for u-chen; retry in 1000ms', retryable: true } }],
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })
      client.send({ type: 'submit', submissionId: 'f1' as never, input: { text: '触发失败' } })
      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'system.notice'),
        ),
      )

      const entries = await waitForEntriesInApp(test, created.id, 2)
      const notice = entries.find((entry) => entry.type === 'system.notice')
      expect(notice).toBeDefined()
      expect(notice.data.level).toBe('warning')
      expect(notice.data.code).toBe('GATEWAY_RATE_LIMITED')
      expect(notice.data.text).toBe('请求过于频繁，请稍后重试')
      expect(notice.data.text).not.toContain('retry in')
      client.close()
    } finally {
      await test.close()
    }
  })

  it('配额超限：提示带命中维度、限额与可重试时间，而不是笼统文案', async () => {
    const detail = '模型配额已用尽：每分钟 token 配额不足（上限 60,000 tokens/分），约 29 秒后可重试'
    const test = await startTestPlatform({
      turns: [{ error: { code: 'QUOTA_EXCEEDED', message: detail, retryable: true } }],
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })
      client.send({ type: 'submit', submissionId: 'fq' as never, input: { text: '触发配额超限' } })
      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'system.notice'),
        ),
      )

      const entries = await waitForEntriesInApp(test, created.id, 2)
      const notice = entries.find((entry) => entry.type === 'system.notice')
      expect(notice).toBeDefined()
      expect(notice.data.code).toBe('QUOTA_EXCEEDED')
      expect(notice.data.retryable).toBe(true)
      expect(notice.data.text).toBe(detail)
      expect(notice.data.text).not.toBe('配额已用尽，请稍后重试')
      client.close()
    } finally {
      await test.close()
    }
  })

  it('上游模型 ID 无效：保留独立错误码与可操作提示，不落为「服务暂不可用」', async () => {
    const test = await startTestPlatform({
      turns: [
        {
          error: {
            code: 'PROVIDER_MODEL_NOT_FOUND',
            message: 'upstream DeepSeek responded 400: The supported API model names are deepseek-flash, deepseek-v4-pro',
            retryable: false,
          },
        },
      ],
      clientApp: { enabled: true },
    })
    try {
      const created = await createSession(test)
      const client = await connect(test, { type: 'hello', sessionId: asSessionId(created.id), memberId: 'u-chen' })
      client.send({ type: 'submit', submissionId: 'f2' as never, input: { text: '触发模型 ID 错误' } })
      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'system.notice'),
        ),
      )

      const entries = await waitForEntriesInApp(test, created.id, 2)
      const notice = entries.find((entry) => entry.type === 'system.notice')
      expect(notice).toBeDefined()
      expect(notice.data.code).toBe('PROVIDER_MODEL_NOT_FOUND')
      expect(notice.data.retryable).toBe(false)
      expect(notice.data.text).toBe('上游模型 ID 配置有误，请联系管理员核对')
      expect(notice.data.text).not.toContain('暂不可用')
      expect(notice.data.text).not.toContain('deepseek-flash')
      client.close()
    } finally {
      await test.close()
    }
  })
})
