import { describe, expect, it } from 'vitest'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { createArtifactDemoTool } from '@pobuddy/control-plane'
import { postJson, startTestPlatform, type TestPlatform } from './helpers.ts'

const OWNER_TOKEN = 'dev-owner-token'
const TEXT = '端侧产物链自检\n第二行内容\n'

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
  init: { method?: string; body?: unknown } = {},
): Promise<AppResponse> {
  const headers: Record<string, string> = { authorization: `Bearer ${OWNER_TOKEN}` }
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

async function waitForToolResult(test: TestPlatform, sessionId: string, member: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const page = await appFetch(test, `/app/api/sessions/${sessionId}/entries?limit=100`, { member })
    const entry = Array.isArray(page.json?.entries)
      ? page.json.entries.find((item: any) => item.type === 'tool.result')
      : undefined
    if (entry !== undefined) return entry
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not produce tool.result within ${timeoutMs}ms`)
}

/**
 * O1 产物链验收：工具产出 → `tool.result.artifactRefs` → 端侧投影 → 票据下载
 * → 审计；权限只随会话 owner，跨成员一律 404。
 */
describe('O1 产物链（Artifact Store + 下载票据）', () => {
  it('工具产物以引用落库，票据下载字节一致且下载可审计', async () => {
    const store = new MemoryArtifactStore()
    const test = await startTestPlatform({
      clientApp: { enabled: true, envLabel: '测试环境' },
      artifacts: { store, ticketKey: 'e2e-artifact-ticket-key' },
      tools: [createArtifactDemoTool({ store })],
      turns: [
        {
          toolCalls: [
            { id: 'call-art', name: 'platform.artifact.demo', arguments: { text: TEXT, fileName: '周报.txt' } },
          ],
        },
        { text: '产物已生成' },
      ],
    })
    try {
      const registered = await adminFetch(test, '/admin/api/capabilities', {
        method: 'POST',
        body: { name: 'platform.artifact.demo', trustLevel: 'trusted' },
      })
      // 默认种子已登记该能力；显式登记用于未升级的台账，冲突不算失败。
      expect([200, 409]).toContain(registered.status)

      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'u-chen',
        model: 'test-model',
        cwd: '/tmp',
        tools: ['platform.artifact.demo'],
      })
      expect(created.status).toBe(201)
      const sessionId: string = created.json.sessionId

      const meta = await appFetch(test, '/app/api/meta')
      expect(meta.json.features.artifacts).toBe(true)

      await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '生成一份周报' })
      const toolResult = await waitForToolResult(test, sessionId, 'u-chen')
      expect(toolResult.data).toMatchObject({ tool: 'platform.artifact.demo', ok: true })

      const refs = toolResult.data.artifactRefs
      expect(Array.isArray(refs)).toBe(true)
      expect(refs).toHaveLength(1)
      const ref = refs[0]
      expect(ref).toMatchObject({
        name: '周报.txt',
        mime: 'text/plain; charset=utf-8',
        size: Buffer.byteLength(TEXT, 'utf8'),
      })
      expect(ref.id).toMatch(/^art-/)
      expect(ref.digest).toMatch(/^[0-9a-f]{64}$/)

      // 元数据：只回展示字段，不回存储路径。
      const detail = await appFetch(test, `/app/api/artifacts/${ref.id}`, { member: 'u-chen' })
      expect(detail.status).toBe(200)
      expect(detail.json.artifact).toMatchObject({ id: ref.id, sessionId, name: '周报.txt', status: 'available' })
      expect(JSON.stringify(detail.json)).not.toContain('/objects/')

      // 跨成员：元数据、票据、会话身份下载都按不存在处理。
      expect((await appFetch(test, `/app/api/artifacts/${ref.id}`, { member: 'u-he' })).status).toBe(404)
      expect(
        (await appFetch(test, `/app/api/artifacts/${ref.id}/ticket`, { method: 'POST', member: 'u-he' })).status,
      ).toBe(404)
      expect((await appFetch(test, `/app/api/artifacts/${ref.id}/content`, { member: 'u-he' })).status).toBe(404)

      const ticket = await appFetch(test, `/app/api/artifacts/${ref.id}/ticket`, { method: 'POST', member: 'u-chen' })
      expect(ticket.status).toBe(200)
      expect(ticket.json.url).toContain(`/app/api/artifacts/${ref.id}/content?ticket=`)
      expect(Date.parse(ticket.json.expiresAt)).toBeGreaterThan(Date.now())

      // 票据就是下载凭证：不再要求 x-pobuddy-user（浏览器 <a download> 也带不了头）。
      const download = await fetch(`${test.platform.url}${ticket.json.url}`)
      expect(download.status).toBe(200)
      expect(download.headers.get('content-type')).toContain('text/plain')
      expect(download.headers.get('cache-control')).toBe('no-store')
      expect(download.headers.get('x-content-type-options')).toBe('nosniff')
      expect(download.headers.get('content-disposition')).toContain("filename*=UTF-8''%E5%91%A8%E6%8A%A5.txt")
      expect(await download.text()).toBe(TEXT)

      // 会话身份也可直接下载（脚本/接口场景），不需要先换票据。
      const direct = await appFetch(test, `/app/api/artifacts/${ref.id}/content`, { member: 'u-chen' })
      expect(direct.status).toBe(200)
      expect(direct.text).toBe(TEXT)

      // 票据绑定产物：换一个 artifactId 复用同一 token 必须失败。
      const swapped = await fetch(
        `${test.platform.url}/app/api/artifacts/art-other/content?ticket=${encodeURIComponent(ticket.json.token)}`,
      )
      expect(swapped.status).toBe(400)

      const audit = await adminFetch(test, `/admin/api/audit?sessionId=${sessionId}&limit=100`)
      expect(audit.status).toBe(200)
      const downloads = audit.json.events.filter((event: any) => event.action === 'artifact.download')
      expect(downloads.length).toBeGreaterThanOrEqual(2)
      expect(downloads[0].detail).toMatchObject({ bytes: Buffer.byteLength(TEXT, 'utf8'), sessionId })

      // O4：管理台产物页读取 Store stats()，而不是只看治理台账。
      const adminArtifacts = await adminFetch(test, '/admin/api/artifacts')
      expect(adminArtifacts.status).toBe(200)
      expect(adminArtifacts.json.store).toMatchObject({
        count: 1,
        available: 1,
        expired: 0,
        deleted: 0,
        bytes: Buffer.byteLength(TEXT, 'utf8'),
      })
      expect(adminArtifacts.json.storeArtifacts[0]).toMatchObject({
        id: ref.id,
        sessionId,
        name: '周报.txt',
        status: 'available',
      })

      // 删除后票据与下载同步失效。
      await store.remove(ref.id)
      expect(
        (await appFetch(test, `/app/api/artifacts/${ref.id}/ticket`, { method: 'POST', member: 'u-chen' })).status,
      ).toBe(404)
      expect((await fetch(`${test.platform.url}${ticket.json.url}`)).status).toBe(404)
    } finally {
      await test.close()
    }
  })

  it('过期产物拒绝签发票据与下载，错误码可区分', async () => {
    const store = new MemoryArtifactStore()
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-artifact-ticket-key' },
      turns: [{ text: 'ok' }],
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: 'u-chen',
        model: 'test-model',
        cwd: '/tmp',
        tools: [],
      })
      expect(created.status).toBe(201)
      const sessionId: string = created.json.sessionId
      const expired = await store.put({
        sessionId,
        name: 'old.txt',
        mime: 'text/plain',
        bytes: Buffer.from('old', 'utf8'),
        ttlMs: -1000,
      })

      const ticket = await appFetch(test, `/app/api/artifacts/${expired.id}/ticket`, {
        method: 'POST',
        member: 'u-chen',
      })
      expect(ticket.status).toBe(410)
      expect(ticket.json.error.code).toBe('ARTIFACT_EXPIRED')

      const content = await appFetch(test, `/app/api/artifacts/${expired.id}/content`, { member: 'u-chen' })
      expect(content.status).toBe(410)
      expect(content.json.error.code).toBe('ARTIFACT_EXPIRED')

      const missing = await appFetch(test, '/app/api/artifacts/art-missing', { member: 'u-chen' })
      expect(missing.status).toBe(404)
      expect(missing.json.error.code).toBe('ARTIFACT_NOT_FOUND')

      // O4：Store 实况可见，执行清理时同步回收对象（台账与 Store 同一动作）。
      const before = await adminFetch(test, '/admin/api/artifacts')
      expect(before.json.store).toMatchObject({ count: 1, available: 0, expired: 1, deleted: 0 })
      expect(before.json.storeArtifacts[0]).toMatchObject({ id: expired.id, status: 'expired' })

      const cleaned = await adminFetch(test, '/admin/api/artifacts/cleanup', {
        method: 'POST',
        body: { kind: 'artifacts', dryRun: false },
      })
      expect(cleaned.status).toBe(200)
      expect(cleaned.json).toMatchObject({ storeRemoved: 1, storeFreedBytes: 3 })

      const after = await adminFetch(test, '/admin/api/artifacts')
      expect(after.json.store).toMatchObject({ count: 1, available: 0, expired: 0, deleted: 1 })
      expect(after.json.storeArtifacts[0]).toMatchObject({ id: expired.id, status: 'deleted' })
    } finally {
      await test.close()
    }
  })
})
