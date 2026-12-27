import { describe, expect, it } from 'vitest'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { startTestPlatform } from './helpers.ts'
import { createOfficeSession, submitTurn, summaryOf, unzipEntry } from './office-helpers.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

async function adminDlp(test: { platform: { url: string } }, name: string, pattern: string): Promise<void> {
  const response = await fetch(`${test.platform.url}/admin/api/policies/dlp`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({ name, scope: 'tool-output', pattern, action: 'block', severity: 'high' }),
  })
  expect([200, 201]).toContain(response.status)
}

describe('O3b DOCX/XLSX、chart/image 与 DLP', () => {
  it('DOCX 6 种块生成，标题跳级被 lint 拒绝', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-docs-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const sessionId = await createOfficeSession(test)
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'docx-begin', name: 'office.begin', arguments: { kind: 'docx', title: '通知' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'docx-write',
            name: 'office.write',
            arguments: {
              docId,
              ops: [
                {
                  op: 'set',
                  path: '/blocks',
                  value: [
                    { type: 'heading', level: 1, text: '一、总体态势' },
                    { type: 'paragraph', text: '正文内容', align: 'justify' },
                    { type: 'bullets', items: [{ text: '要点一' }, { text: '要点二', level: 1 }] },
                    { type: 'table', columns: ['维度', '本期'], rows: [['案件量', '1,204']] },
                    { type: 'pagebreak' },
                    { type: 'quote', text: '引用内容' },
                  ],
                },
              ],
            },
          },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'docx-render', name: 'office.render', arguments: { docId, fileName: '通知' } }],
      }, 3)
      const rendered = summaryOf(results[2])
      expect(results[2]).toMatchObject({ tool: 'office.render', ok: true })
      expect(rendered).toMatchObject({
        name: '通知.docx',
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        pages: 2,
      })
      const loaded = await store.read(rendered.artifactId)
      const documentXml = unzipEntry(loaded.bytes, 'word/document.xml').toString('utf8')
      expect(documentXml).toContain('一、总体态势')
      expect(documentXml).toContain('w:numId w:val="1"')
      expect(documentXml).toContain('w:tbl')
      expect(documentXml).toContain('w:br w:type="page"')
      expect(unzipEntry(loaded.bytes, 'word/numbering.xml').toString('utf8')).toContain('w:numFmt w:val="decimal"')

      // 标题 1 → 3 跳级：validate 返回 HEADING_ORDER，不产文件。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'docx-begin-bad', name: 'office.begin', arguments: { kind: 'docx', title: '跳级' } }],
      }, 4)
      const badDocId = summaryOf(results[3])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'docx-write-bad',
            name: 'office.write',
            arguments: {
              docId: badDocId,
              ops: [{ op: 'set', path: '/blocks', value: [{ type: 'heading', level: 3, text: '跳级标题' }] }],
            },
          },
        ],
      }, 5)
      expect(results[4]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'docx-validate-bad', name: 'office.validate', arguments: { docId: badDocId } }],
      }, 6)
      const validation = summaryOf(results[5])
      expect(results[5]?.ok).toBe(true)
      expect(validation.ok).toBe(false)
      expect(validation.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'HEADING_ORDER', severity: 'error' })]),
      )
    } finally {
      await test.close()
    }
  }, 60_000)

  it('XLSX 多表/冻结表头生成，公式单元格被拒绝', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-docs-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const sessionId = await createOfficeSession(test)
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'xlsx-begin', name: 'office.begin', arguments: { kind: 'xlsx', title: '月度统计' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'xlsx-write',
            name: 'office.write',
            arguments: {
              docId,
              ops: [
                {
                  op: 'set',
                  path: '/sheets',
                  value: [
                    {
                      name: '月度统计',
                      freezeHeader: true,
                      columns: [
                        { header: '月份', type: 'text', width: 12 },
                        { header: '案件量', type: 'number' },
                      ],
                      rows: [
                        ['7月', 120],
                        ['8月', 98],
                      ],
                    },
                    {
                      name: '明细',
                      columns: [{ header: '备注', type: 'text' }],
                      rows: [['无']],
                    },
                  ],
                },
              ],
            },
          },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'xlsx-render', name: 'office.render', arguments: { docId } }],
      }, 3)
      const rendered = summaryOf(results[2])
      expect(rendered).toMatchObject({ mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pages: 2 })
      const loaded = await store.read(rendered.artifactId)
      const workbook = unzipEntry(loaded.bytes, 'xl/workbook.xml').toString('utf8')
      expect(workbook).toContain('name="月度统计"')
      expect(workbook).toContain('name="明细"')
      const sheet1 = unzipEntry(loaded.bytes, 'xl/worksheets/sheet1.xml').toString('utf8')
      expect(sheet1).toContain('state="frozen"')
      expect(sheet1).toContain('t="inlineStr"')
      expect(sheet1).toContain('<v>120</v>')

      // 公式注入：直接拒绝，不产文件。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'xlsx-begin-bad', name: 'office.begin', arguments: { kind: 'xlsx', title: '公式' } }],
      }, 4)
      const badDocId = summaryOf(results[3])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'xlsx-write-bad',
            name: 'office.write',
            arguments: {
              docId: badDocId,
              ops: [
                {
                  op: 'set',
                  path: '/sheets',
                  value: [
                    {
                      name: '公式',
                      columns: [{ header: '值', type: 'text' }],
                      rows: [['=SUM(A1:A2)']],
                    },
                  ],
                },
              ],
            },
          },
        ],
      }, 5)
      expect(results[4]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'xlsx-render-bad', name: 'office.render', arguments: { docId: badDocId } }],
      }, 6)
      expect(results[5]?.ok).toBe(false)
      expect(results[5]?.errorCode).toBe('OFFICE_SPEC_INVALID')
      expect(results[5]?.summary).toContain('FORMULA_NOT_ALLOWED')
      const remaining = (await store.listBySession(sessionId)).filter((record) => record.mime.includes('spreadsheetml'))
      expect(remaining).toHaveLength(1)
    } finally {
      await test.close()
    }
  }, 60_000)

  it('PPTX chart 与同会话图片可编译，跨会话图片被拒', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-docs-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const sessionId = await createOfficeSession(test)
      const image = await store.put({
        sessionId,
        name: 'pixel.png',
        mime: 'image/png',
        bytes: PNG,
      })
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'chart-begin', name: 'office.begin', arguments: { kind: 'pptx', title: '图表与图片' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'chart-write',
            name: 'office.write',
            arguments: {
              docId,
              ops: [
                {
                  op: 'set',
                  path: '/slides',
                  value: [
                    { layout: 'cover', title: '图表与图片' },
                    {
                      layout: 'chart',
                      title: '月度趋势',
                      chart: {
                        type: 'bar',
                        categories: ['7月', '8月'],
                        series: [{ name: '案件量', values: [120, 98] }],
                      },
                    },
                    { layout: 'image', title: '现场图', image: { blobId: image.id, alt: '现场照片' } },
                  ],
                },
              ],
            },
          },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'chart-render', name: 'office.render', arguments: { docId } }],
      }, 3)
      const rendered = summaryOf(results[2])
      expect(results[2]?.ok).toBe(true)
      const loaded = await store.read(rendered.artifactId)
      const chart = unzipEntry(loaded.bytes, 'ppt/charts/chart2.xml').toString('utf8')
      expect(chart).toContain('<c:barChart>')
      expect(chart).toContain('<c:v>120</c:v>')
      expect(chart).not.toContain('externalData')
      expect(unzipEntry(loaded.bytes, 'ppt/media/image3.png').equals(PNG)).toBe(true)
      expect(unzipEntry(loaded.bytes, 'ppt/slides/_rels/slide3.xml.rels').toString('utf8')).toContain('../media/image3.png')

      // 跨会话图片：产物存在但归属其他会话，按不可用拒绝。
      const otherSession = await createOfficeSession(test, 'u-he')
      const foreign = await store.put({
        sessionId: otherSession,
        name: 'foreign.png',
        mime: 'image/png',
        bytes: PNG,
      })
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'chart-begin-foreign', name: 'office.begin', arguments: { kind: 'pptx', title: '越权图片' } }],
      }, 4)
      const foreignDocId = summaryOf(results[3])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'chart-write-foreign',
            name: 'office.write',
            arguments: {
              docId: foreignDocId,
              ops: [
                {
                  op: 'set',
                  path: '/slides',
                  value: [{ layout: 'image', title: '越权', image: { blobId: foreign.id } }],
                },
              ],
            },
          },
        ],
      }, 5)
      expect(results[4]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'chart-render-foreign', name: 'office.render', arguments: { docId: foreignDocId } }],
      }, 6)
      expect(results[5]?.ok).toBe(false)
      expect(results[5]?.errorCode).toBe('OFFICE_SPEC_INVALID')
      expect(results[5]?.summary).toContain('not available in this session')
    } finally {
      await test.close()
    }
  }, 60_000)

  it('DLP 命中的文档不编译、不产文件并留审计', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-docs-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      await adminDlp(test, '阻断机密', '机密')
      const sessionId = await createOfficeSession(test)
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'dlp-begin', name: 'office.begin', arguments: { kind: 'docx', title: '机密材料' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'dlp-write',
            name: 'office.write',
            arguments: { docId, ops: [{ op: 'set', path: '/blocks', value: [{ type: 'paragraph', text: '机密内容' }] }] },
          },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'dlp-render', name: 'office.render', arguments: { docId } }],
      }, 3)
      expect(results[2]?.ok).toBe(false)
      expect(results[2]?.errorCode).toBe('OFFICE_DISABLED')
      await expect(store.listBySession(sessionId)).resolves.toHaveLength(0)
      const audit = await fetch(`${test.platform.url}/admin/api/audit?sessionId=${sessionId}&limit=100`, {
        headers: { authorization: 'Bearer dev-owner-token' },
      }).then((response) => response.json() as Promise<any>)
      const failure = audit.events.find((event: any) => event.action === 'office.render.failed')
      expect(failure?.detail?.code).toBe('OFFICE_DISABLED')
    } finally {
      await test.close()
    }
  }, 60_000)
})
