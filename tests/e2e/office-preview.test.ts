import { describe, expect, it } from 'vitest'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { postJson, startTestPlatform, type TestPlatform } from './helpers.ts'

const OWNER = 'u-chen'
const OTHER = 'u-he'

const SLIDES = [
  { layout: 'cover', title: '对话页生成与预览', subtitle: '端侧产物链' },
  { layout: 'bullets', title: '主要结论', bullets: [{ text: '模型直接调用 office 工具' }, { text: '产物卡可预览', level: 1 }] },
]

interface ToolResult {
  readonly tool: string
  readonly ok: boolean
  readonly summary: string
  readonly errorCode?: string
  readonly artifactRefs?: readonly { id: string; name: string; mime: string; size: number }[]
}

async function appFetch(
  test: TestPlatform,
  path: string,
  member: string | null,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const headers: Record<string, string> = {}
  if (member !== null) headers['x-pobuddy-user'] = member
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

async function toolResults(test: TestPlatform, sessionId: string): Promise<ToolResult[]> {
  const page = await appFetch(test, `/app/api/sessions/${sessionId}/entries?limit=200`, OWNER)
  const entries = Array.isArray(page.json?.entries) ? page.json.entries : []
  return entries
    .filter((entry: any) => entry.type === 'tool.result')
    .map((entry: any) => ({
      tool: String(entry.data.tool ?? ''),
      ok: entry.data.ok === true,
      summary: String(entry.data.summary ?? ''),
      ...(entry.data.errorCode === undefined ? {} : { errorCode: String(entry.data.errorCode) }),
      ...(Array.isArray(entry.data.artifactRefs) ? { artifactRefs: entry.data.artifactRefs } : {}),
    }))
}

async function waitForResults(test: TestPlatform, sessionId: string, count: number, timeoutMs = 15_000): Promise<ToolResult[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const results = await toolResults(test, sessionId)
    if (results.length >= count) return results
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`session ${sessionId} did not produce ${count} tool results in ${timeoutMs}ms`)
}

function summaryOf(result: ToolResult | undefined): any {
  if (result === undefined) return undefined
  try {
    return JSON.parse(result.summary)
  } catch {
    return undefined
  }
}

async function submitTurn(
  test: TestPlatform,
  sessionId: string,
  turns: unknown[],
  turn: { toolCalls: readonly { id: string; name: string; arguments: Record<string, unknown> }[] },
  expected: number,
): Promise<ToolResult[]> {
  turns.push(turn, { text: '完成' })
  const submitted = await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '继续' })
  expect([200, 202]).toContain(submitted.status)
  return waitForResults(test, sessionId, expected)
}

/**
 * O4b 对话页闭环：端侧建会话只传 model，也要自动获得 office.*；
 * 生成的产物可通过 owner 预览（无脚本 HTML），跨成员一律 404。
 */
describe('O4b 对话页 Office 生成与预览', () => {
  it('自动声明 office 工具，产物预览只对 owner 开放', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-preview-ticket-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const meta = await appFetch(test, '/app/api/meta', null)
      expect(meta.status).toBe(200)
      expect(meta.json?.features?.officePreview).toBe(true)

      const created = await appFetch(test, '/app/api/sessions', OWNER, { method: 'POST', body: { model: 'test-model' } })
      expect(created.status).toBe(201)
      const sessionId = String(created.json?.id ?? '')
      expect(sessionId).toMatch(/^sess-/)
      const document = await test.platform.store.readDocument(sessionId as never)
      expect(document.agent.tools).toEqual(
        expect.arrayContaining([
          'office.begin',
          'office.write',
          'office.validate',
          'office.render',
          'office.inspect',
          'office.list',
          'office.revise',
        ]),
      )
      expect(document.agent.systemPrompt).toContain('office.begin')
      expect(document.agent.systemPrompt).toContain('python-docx')

      let results = await submitTurn(
        test,
        sessionId,
        turns,
        { toolCalls: [{ id: 'begin-1', name: 'office.begin', arguments: { kind: 'pptx', title: '对话页生成与预览' } }] },
        1,
      )
      expect(results[0]).toMatchObject({ tool: 'office.begin', ok: true })
      const docId = summaryOf(results[0])?.docId
      expect(docId).toMatch(/^doc-/)

      results = await submitTurn(
        test,
        sessionId,
        turns,
        { toolCalls: [{ id: 'write-1', name: 'office.write', arguments: { docId, ops: [{ op: 'set', path: '/slides', value: SLIDES }] } }] },
        2,
      )
      expect(results[1]).toMatchObject({ tool: 'office.write', ok: true })

      results = await submitTurn(
        test,
        sessionId,
        turns,
        { toolCalls: [{ id: 'render-1', name: 'office.render', arguments: { docId, fileName: '对话页预览' } }] },
        3,
      )
      expect(results[2]).toMatchObject({ tool: 'office.render', ok: true })
      const artifactId = String(summaryOf(results[2])?.artifactId ?? '')
      expect(artifactId).toMatch(/^art-/)
      expect(results[2]?.artifactRefs?.[0]?.id).toBe(artifactId)

      const preview = await appFetch(test, `/app/api/artifacts/${artifactId}/preview`, OWNER)
      expect(preview.status).toBe(200)
      expect(preview.headers.get('content-type')).toContain('text/html')
      expect(preview.headers.get('content-security-policy')).toContain("default-src 'none'")
      expect(preview.text).toContain('对话页生成与预览')
      expect(preview.text).toContain('主要结论')
      expect(preview.text).toContain('class="slide')
      expect(preview.text).not.toContain('<script')

      expect((await appFetch(test, `/app/api/artifacts/${artifactId}/preview`, OTHER)).status).toBe(404)
      expect((await appFetch(test, `/app/api/artifacts/${artifactId}/preview`, null)).status).toBe(401)
      expect((await appFetch(test, '/app/api/artifacts/art-missing/preview', OWNER)).status).toBe(404)
    } finally {
      await test.close()
    }
  }, 60_000)

  it('office 未启用时不自动声明工具，聊天按纯文本处理', async () => {
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store: new MemoryArtifactStore(), ticketKey: 'e2e-office-preview-off' },
      turns: turns as never,
    })
    try {
      const meta = await appFetch(test, '/app/api/meta', null)
      expect(meta.json?.features?.officePreview).toBe(false)
      const created = await appFetch(test, '/app/api/sessions', OWNER, { method: 'POST', body: { model: 'test-model' } })
      expect(created.status).toBe(201)
      const document = await test.platform.store.readDocument(String(created.json?.id) as never)
      // 内置技能会声明 `skill`，但 office.* 不应因 Office 未启用而出现。
      expect(document.agent.tools.filter((tool) => tool.startsWith('office.'))).toEqual([])
      expect(document.agent.systemPrompt ?? '').not.toContain('office.begin')
    } finally {
      await test.close()
    }
  }, 30_000)
})
