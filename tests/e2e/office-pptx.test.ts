import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { postJson, startTestPlatform, type TestPlatform } from './helpers.ts'

const OWNER = 'u-chen'
const OFFICE_TOOLS = [
  'office.begin',
  'office.write',
  'office.validate',
  'office.render',
  'office.inspect',
  'office.list',
  'office.revise',
]

interface ToolResult {
  readonly tool: string
  readonly ok: boolean
  readonly summary: string
  readonly errorCode?: string
  readonly artifactRefs?: readonly { id: string; digest: string; size: number; name: string }[]
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function appJson(test: TestPlatform, path: string, member = OWNER): Promise<any> {
  const response = await fetch(`${test.platform.url}${path}`, { headers: { 'x-pobuddy-user': member } })
  return response.json()
}

async function toolResults(test: TestPlatform, sessionId: string, member = OWNER): Promise<ToolResult[]> {
  const page = await appJson(test, `/app/api/sessions/${sessionId}/entries?limit=200`, member)
  const entries = Array.isArray(page.entries) ? page.entries : []
  return entries
    .filter((entry: any) => entry.type === 'tool.result')
    .map((entry: any) => ({
      tool: entry.data.tool,
      ok: entry.data.ok,
      summary: String(entry.data.summary ?? ''),
      ...(entry.data.errorCode === undefined ? {} : { errorCode: entry.data.errorCode }),
      ...(Array.isArray(entry.data.artifactRefs) ? { artifactRefs: entry.data.artifactRefs } : {}),
    }))
}

async function waitForResults(
  test: TestPlatform,
  sessionId: string,
  count: number,
  member = OWNER,
  timeoutMs = 15_000,
): Promise<ToolResult[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const results = await toolResults(test, sessionId, member)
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
  expectedResults: number,
): Promise<ToolResult[]> {
  turns.push(turn, { text: '完成' })
  const submitted = await postJson(test.platform.url, `/sessions/${sessionId}/submit`, { text: '继续' })
  expect([200, 202]).toContain(submitted.status)
  return waitForResults(test, sessionId, expectedResults)
}

const SLIDES = [
  { layout: 'cover', title: '三季度治安态势分析', subtitle: '2026 年第三季度', date: '2026-09-30', presenter: '陈可' },
  { layout: 'section', title: '总体态势', index: 1 },
  {
    layout: 'bullets',
    title: '主要发现',
    bullets: [{ text: '案件量环比下降 3.2%', emphasis: true }, { text: '重点区域巡防覆盖率提升', level: 1 }],
  },
  {
    layout: 'two-column',
    title: '现状与对策',
    left: { heading: '现状', bullets: [{ text: '警情总量回落' }] },
    right: { heading: '对策', bullets: [{ text: '加强重点时段巡防' }] },
  },
  { layout: 'table', title: '月度统计', columns: ['月份', '案件量', '环比'], rows: [['7月', '1,204', '-3.2%'], ['8月', '1,098', '-8.8%']] },
  { layout: 'summary', title: '总结', points: [{ text: '保持态势平稳' }] },
]

describe('O2 PPTX 生成（确定性 + lint + 产物链）', () => {
  it('begin → write → render 生成可下载的 pptx，digest 可复现', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-ticket-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: OWNER,
        model: 'test-model',
        cwd: '/tmp',
        tools: OFFICE_TOOLS,
      })
      expect(created.status).toBe(201)
      const sessionId: string = created.json.sessionId

      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'begin-1', name: 'office.begin', arguments: { kind: 'pptx', title: '三季度治安态势分析' } }],
      }, 1)
      expect(results[0]).toMatchObject({ tool: 'office.begin', ok: true })
      const docId = summaryOf(results[0])?.docId
      expect(docId).toMatch(/^doc-/)

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'write-1', name: 'office.write', arguments: { docId, ops: [{ op: 'set', path: '/slides', value: SLIDES }] } }],
      }, 2)
      expect(results[1]).toMatchObject({ tool: 'office.write', ok: true })
      expect(summaryOf(results[1])).toMatchObject({ docId, revision: 1, summary: { kind: 'pptx', count: 6 } })

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'validate-1', name: 'office.validate', arguments: { docId } }],
      }, 3)
      const validated = summaryOf(results[2])
      expect(results[2]).toMatchObject({ tool: 'office.validate', ok: true })
      expect(validated.ok).toBe(true)
      expect(validated.stats).toMatchObject({ kind: 'pptx', pages: 6, theme: 'gov-blue' })

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'render-1', name: 'office.render', arguments: { docId, fileName: '三季度汇报' } }],
      }, 4)
      expect(results[3]).toMatchObject({ tool: 'office.render', ok: true })
      const rendered = summaryOf(results[3])
      expect(rendered).toMatchObject({ name: '三季度汇报.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
      expect(rendered.artifactId).toMatch(/^art-/)
      expect(rendered.version).toBe(1)
      expect(results[3]?.artifactRefs).toHaveLength(1)

      const loaded = await store.read(rendered.artifactId)
      expect(Buffer.from(loaded.bytes.subarray(0, 2)).toString('utf8')).toBe('PK')
      expect(sha256(loaded.bytes)).toBe(rendered.digest)
      expect(loaded.record.parentId).toBeUndefined()
      expect(loaded.record.meta).toMatchObject({ kind: 'pptx', pages: 6, version: 1, theme: 'gov-blue' })

      // 同 Spec + 同编译器版本 → 同 digest（换一个草稿渲染，不应依赖时间戳）。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          { id: 'begin-2', name: 'office.begin', arguments: { kind: 'pptx', title: '三季度治安态势分析' } },
          {
            id: 'write-2',
            name: 'office.write',
            arguments: { docId: 'PLACEHOLDER', ops: [{ op: 'set', path: '/slides', value: SLIDES }] },
          },
        ],
      }, 6)
      const secondDocId = summaryOf(results[4])?.docId
      expect(secondDocId).toMatch(/^doc-/)
      // write-2 的参数里 docId 是占位符，必然失败；这里只验证失败可区分。
      expect(results[5]?.ok).toBe(false)
      expect(results[5]?.errorCode).toBe('OFFICE_SPEC_INVALID')

      // 用正确的 docId 再写一次，证明重复 render 的 digest 与第一份一致。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'write-3', name: 'office.write', arguments: { docId: secondDocId, ops: [{ op: 'set', path: '/slides', value: SLIDES }] } }],
      }, 7)
      expect(results[6]).toMatchObject({ tool: 'office.write', ok: true })
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'render-2', name: 'office.render', arguments: { docId: secondDocId } }],
      }, 8)
      expect(summaryOf(results[7])?.digest).toBe(rendered.digest)

      const audit = await fetch(`${test.platform.url}/admin/api/audit?sessionId=${sessionId}&limit=100`, {
        headers: { authorization: 'Bearer dev-owner-token' },
      }).then((response) => response.json() as Promise<any>)
      const createEvents = audit.events.filter((event: any) => event.action === 'artifact.create')
      expect(createEvents.length).toBeGreaterThanOrEqual(2)
      expect(createEvents[0].detail).toMatchObject({ kind: 'pptx', pages: 6, compilerVersion: 'office-compiler@1.0.0' })
    } finally {
      await test.close()
    }
  }, 60_000)

  it('非法 Spec 返回结构化 issues 且不产文件', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-ticket-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: OWNER,
        model: 'test-model',
        cwd: '/tmp',
        tools: OFFICE_TOOLS,
      })
      const sessionId: string = created.json.sessionId

      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'begin-bad', name: 'office.begin', arguments: { kind: 'pptx', title: '非法示例' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'write-bad',
            name: 'office.write',
            arguments: {
              docId,
              ops: [{ op: 'set', path: '/slides', value: [{ layout: 'bullets', title: '缺内容', bullets: 'not-an-array' }] }],
            },
          },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'render-bad', name: 'office.render', arguments: { docId } }],
      }, 3)
      expect(results[2]?.ok).toBe(false)
      expect(results[2]?.errorCode).toBe('OFFICE_SPEC_INVALID')
      expect(results[2]?.summary).toContain('/slides/0/bullets')

      const page = await appJson(test, `/app/api/sessions/${sessionId}/entries?limit=200`)
      const artifacts = (page.entries as any[]).flatMap((entry) => entry.data?.artifactRefs ?? [])
      expect(artifacts).toHaveLength(0)
      await expect(store.listBySession(sessionId)).resolves.toHaveLength(0)

      const failed = await fetch(`${test.platform.url}/admin/api/audit?sessionId=${sessionId}&limit=100`, {
        headers: { authorization: 'Bearer dev-owner-token' },
      }).then((response) => response.json() as Promise<any>)
      const failure = failed.events.find((event: any) => event.action === 'office.render.failed')
      expect(failure).toMatchObject({ result: 'failure' })
      expect(failure.detail).toMatchObject({ kind: 'pptx', code: 'OFFICE_SPEC_INVALID' })
    } finally {
      await test.close()
    }
  }, 60_000)

  it('主题白名单外直接拒绝', async () => {
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      office: { enabled: true, themeWhitelist: ['gov-blue'] },
      turns: turns as never,
    })
    try {
      const created = await postJson(test.platform.url, '/sessions', {
        owner: OWNER,
        model: 'test-model',
        cwd: '/tmp',
        tools: OFFICE_TOOLS,
      })
      const sessionId: string = created.json.sessionId
      const results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'begin-theme', name: 'office.begin', arguments: { kind: 'pptx', title: '主题', theme: 'dark' } }],
      }, 1)
      expect(results[0]?.ok).toBe(false)
      expect(results[0]?.summary).toContain('whitelist')
    } finally {
      await test.close()
    }
  }, 30_000)
})
