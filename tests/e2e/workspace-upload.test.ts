import { asSessionId } from '@pobuddy/protocol'
import { describe, expect, it } from 'vitest'
import { AttachClient, startTestPlatform, type TestPlatform } from './helpers.ts'

/**
 * 工作区与附件（设计 §4.4 / §6.3 / §6.6）的端到端约束：
 * 归属隔离、路径不下发、去重、提取、提交装配与跨会话拒绝。
 */

interface AppResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function appFetch(
  test: TestPlatform,
  path: string,
  init: { method?: string; member?: string; body?: unknown; headers?: Record<string, string>; raw?: Uint8Array } = {},
): Promise<AppResponse> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.member !== undefined) headers['x-pobuddy-user'] = init.member
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(init.raw === undefined ? {} : { body: init.raw }),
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

async function createSession(test: TestPlatform, body: Record<string, unknown> = {}): Promise<any> {
  const response = await appFetch(test, '/app/api/sessions', {
    method: 'POST',
    member: 'u-chen',
    body: { model: 'test-model', ...body },
  })
  expect(response.status).toBe(201)
  return response.json
}

async function uploadBytes(
  test: TestPlatform,
  sessionId: string,
  name: string,
  bytes: Uint8Array,
  declared = 'application/octet-stream',
): Promise<AppResponse> {
  return appFetch(
    test,
    `/app/api/sessions/${sessionId}/uploads?name=${encodeURIComponent(name)}&declaredType=${encodeURIComponent(declared)}`,
    { method: 'POST', member: 'u-chen', headers: { 'content-type': 'application/octet-stream' }, raw: bytes },
  )
}

async function connect(test: TestPlatform, sessionId: string): Promise<AttachClient> {
  const client = await AttachClient.connect(test.platform, {
    type: 'hello',
    sessionId: asSessionId(sessionId),
    memberId: 'u-chen',
  })
  await client.waitFor((frames) => frames.some((item) => item.type === 'welcome' || item.type === 'error'))
  return client
}

describe('2.2 工作区与附件（端侧）', () => {
  it('工作区：创建、归属隔离、改名、软删除与投影', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const created = await appFetch(test, '/app/api/workspaces', {
        method: 'POST',
        member: 'u-chen',
        body: { name: '专项行动' },
      })
      expect(created.status).toBe(201)
      expect(created.json).toMatchObject({ name: '专项行动', kind: 'custom', status: 'ok', sessionCount: 0 })
      // 响应不下发工作区绝对路径（§4.8）。
      expect(JSON.stringify(created.json)).not.toMatch(/"(path|scopePath)"/)

      const otherList = await appFetch(test, '/app/api/workspaces', { member: 'u-he' })
      expect(otherList.status).toBe(200)
      expect(otherList.json.workspaces.map((item: any) => item.id)).not.toContain(created.json.id)

      const forbidden = await appFetch(test, `/app/api/workspaces/${created.json.id}`, {
        method: 'PATCH',
        member: 'u-he',
        body: { name: '劫持' },
      })
      expect(forbidden.status).toBe(404)
      expect(forbidden.json.error.code).toBe('WORKSPACE_NOT_FOUND')

      const invalid = await appFetch(test, `/app/api/workspaces/${created.json.id}`, {
        method: 'PATCH',
        member: 'u-chen',
        body: { name: '   ' },
      })
      expect(invalid.status).toBe(400)
      expect(invalid.json.error.code).toBe('WORKSPACE_NAME_INVALID')

      const session = await createSession(test, { workspaceId: created.json.id })
      expect(session.workspaceId).toBe(created.json.id)
      expect(session.workspaceName).toBe('专项行动')
      expect(session.workspaceMissing).toBe(false)

      const renamed = await appFetch(test, `/app/api/workspaces/${created.json.id}`, {
        method: 'PATCH',
        member: 'u-chen',
        body: { name: '专项行动 2' },
      })
      expect(renamed.status).toBe(200)
      expect(renamed.json.name).toBe('专项行动 2')
      expect(renamed.json.sessionCount).toBe(1)

      const removed = await appFetch(test, `/app/api/workspaces/${created.json.id}`, {
        method: 'DELETE',
        member: 'u-chen',
      })
      expect(removed.status).toBe(200)

      // 会话仍可打开，但投影为未分组（§4.5）。
      const after = await appFetch(test, `/app/api/sessions/${session.id}`, { member: 'u-chen' })
      expect(after.status).toBe(200)
      expect(after.json.workspaceId).toBeNull()
      expect(after.json.workspaceMissing).toBe(true)

      const rejected = await appFetch(test, '/app/api/sessions', {
        method: 'POST',
        member: 'u-chen',
        body: { model: 'test-model', workspaceId: created.json.id },
      })
      expect(rejected.status).toBe(409)
      expect(rejected.json.error.code).toBe('WORKSPACE_DELETED')

      const list = await appFetch(test, '/app/api/workspaces', { member: 'u-chen' })
      expect(list.json.workspaces.map((item: any) => item.id)).not.toContain(created.json.id)
    } finally {
      await test.close()
    }
  })

  it('附件：上传去重、提取、提交装配与跨会话拒绝', async () => {
    const test = await startTestPlatform({ turns: [{ text: '已读取附件。' }], clientApp: { enabled: true } })
    try {
      const session = await createSession(test)
      const content = Buffer.from('第一段：测试范围\n第二段：验收标准', 'utf8')
      const first = await uploadBytes(test, session.id, '测试说明.txt', content, 'text/plain')
      expect(first.status).toBe(201)
      expect(first.json.upload).toMatchObject({ kind: 'text', name: '测试说明.txt', state: 'staged' })
      expect(first.json.upload.extract.status).toBe('ready')
      expect(first.json.upload.extract.chars).toBeGreaterThan(0)
      expect(first.json.upload.deduplicated).toBe(false)

      // 同会话相同字节只存一份（设计 §6.2）。
      const duplicate = await uploadBytes(test, session.id, '副本.txt', content, 'text/plain')
      expect(duplicate.status).toBe(201)
      expect(duplicate.json.upload.id).toBe(first.json.upload.id)
      expect(duplicate.json.upload.deduplicated).toBe(true)

      const list = await appFetch(test, `/app/api/sessions/${session.id}/uploads`, { member: 'u-chen' })
      expect(list.json.uploads).toHaveLength(1)

      const raw = await appFetch(test, `/app/api/sessions/${session.id}/uploads/${first.json.upload.id}/content`, {
        member: 'u-chen',
      })
      expect(raw.status).toBe(200)
      expect(raw.text).toBe(content.toString('utf8'))
      expect(raw.headers.get('content-disposition')).toContain('attachment')

      const extract = await appFetch(test, `/app/api/sessions/${session.id}/uploads/${first.json.upload.id}/extract`, {
        member: 'u-chen',
      })
      expect(extract.status).toBe(200)
      expect(extract.text).toContain('测试范围')
      expect(extract.headers.get('content-type')).toContain('text/plain')

      const client = await connect(test, session.id)
      client.send({
        type: 'submit',
        submissionId: 'u1' as never,
        input: { text: '按附件里的范围执行', uploadIds: [first.json.upload.id] },
      })
      await client.waitFor((frames) => frames.some((item) => item.type === 'submission_ack'))
      await client.waitFor((frames) =>
        frames.some(
          (item) =>
            item.type === 'event' &&
            item.event.kind === 'entries' &&
            item.event.entries.some((entry) => entry.type === 'assistant.message'),
        ),
      )
      client.close()

      const page = await appFetch(test, `/app/api/sessions/${session.id}/entries?limit=10`, { member: 'u-chen' })
      const userEntry = page.json.entries.find((entry: any) => entry.type === 'user.message')
      // transcript 保留用户原文；附件引用与提取文本单独存放（设计 §6.5）。
      expect(userEntry.data.text).toBe('按附件里的范围执行')
      expect(userEntry.data.attachments).toHaveLength(1)
      expect(userEntry.data.attachments[0]).toMatchObject({ name: '测试说明.txt', kind: 'text' })
      expect(userEntry.data.context).toContain('第一段')
      expect(userEntry.data.text).not.toContain('pobuddy:attachments')

      // 绑定后不能按 staged 删除。
      const boundDelete = await appFetch(
        test,
        `/app/api/sessions/${session.id}/uploads/${first.json.upload.id}`,
        { method: 'DELETE', member: 'u-chen' },
      )
      expect(boundDelete.status).toBe(400)
      expect(boundDelete.json.error.code).toBe('BAD_REQUEST')

      // 跨会话引用：同一 uploadId 换一个会话提交必须被拒绝（§6.7）。
      const other = await createSession(test)
      const foreignRead = await appFetch(
        test,
        `/app/api/sessions/${other.id}/uploads/${first.json.upload.id}/extract`,
        { member: 'u-chen' },
      )
      expect(foreignRead.status).toBe(404)
      expect(foreignRead.json.error.code).toBe('UPLOAD_NOT_FOUND')

      const otherClient = await connect(test, other.id)
      otherClient.send({
        type: 'submit',
        submissionId: 'u2' as never,
        input: { text: '越权引用', uploadIds: [first.json.upload.id] },
      })
      await otherClient.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(otherClient.hasError('UPLOAD_NOT_FOUND')).toBe(true)
      otherClient.close()

      // 未提交的 staged 附件可以删除，并同对象回收（无其他引用时）。
      const staged = await uploadBytes(test, other.id, '临时.txt', Buffer.from('temp', 'utf8'), 'text/plain')
      expect(staged.status).toBe(201)
      const deleted = await appFetch(
        test,
        `/app/api/sessions/${other.id}/uploads/${staged.json.upload.id}`,
        { method: 'DELETE', member: 'u-chen' },
      )
      expect(deleted.status).toBe(200)
      const afterDelete = await appFetch(test, `/app/api/sessions/${other.id}/uploads`, { member: 'u-chen' })
      expect(afterDelete.json.uploads).toHaveLength(0)
    } finally {
      await test.close()
    }
  })

  it('附件：类型伪装与空文件按服务端检测结果拒绝', async () => {
    const test = await startTestPlatform({ turns: [{ text: 'ok' }], clientApp: { enabled: true } })
    try {
      const session = await createSession(test)

      const empty = await uploadBytes(test, session.id, 'empty.txt', Buffer.alloc(0), 'text/plain')
      expect(empty.status).toBe(400)
      expect(empty.json.error.code).toBe('UPLOAD_EMPTY')

      // NUL 开头的二进制伪装成 .txt：无法识别为文本，直接拒绝。
      const binary = await uploadBytes(test, session.id, 'fake.txt', Buffer.from([0x00, 0x01, 0x02, 0x03]), 'text/plain')
      expect(binary.status).toBe(400)
      expect(binary.json.error.code).toBe('UPLOAD_UNSUPPORTED_TYPE')

      // 无 NUL 但不是合法 UTF-8：按文本处理，提取阶段标 failed（可重传/移除）。
      const broken = await uploadBytes(test, session.id, 'broken.txt', Buffer.from([0xc3, 0x28]), 'text/plain')
      expect(broken.status).toBe(201)
      expect(broken.json.upload.extract).toMatchObject({ status: 'failed' })
      expect(broken.json.upload.extract.error.code).toBe('UPLOAD_DECODE_FAILED')

      // PDF 明确不支持：不"先上传再失败"。
      const pdf = await uploadBytes(test, session.id, 'doc.pdf', Buffer.from('%PDF-1.7\n...'), 'application/pdf')
      expect(pdf.status).toBe(400)
      expect(pdf.json.error.code).toBe('UPLOAD_UNSUPPORTED_TYPE')

      // 只有提取失败的那条落了记录，其余不产生 staged 垃圾。
      const list = await appFetch(test, `/app/api/sessions/${session.id}/uploads`, { member: 'u-chen' })
      expect(list.json.uploads.map((item: any) => item.name)).toEqual(['broken.txt'])

      // 提取失败的附件不允许提交（设计 §6.5）。
      const client = await connect(test, session.id)
      client.send({
        type: 'submit',
        submissionId: 'f1' as never,
        input: { text: '引用失败附件', uploadIds: [broken.json.upload.id] },
      })
      await client.waitFor((frames) => frames.some((item) => item.type === 'error'))
      expect(client.hasError('UPLOAD_EXTRACT_FAILED')).toBe(true)
      client.close()
    } finally {
      await test.close()
    }
  })
})
