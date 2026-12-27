import { describe, expect, it } from 'vitest'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { startTestPlatform } from './helpers.ts'
import {
  createOfficeSession,
  OFFICE_OWNER,
  sha256,
  submitTurn,
  summaryOf,
  unzipEntry,
} from './office-helpers.ts'

const SLIDES = [
  { layout: 'cover', title: '初稿标题', subtitle: '第一版' },
  { layout: 'bullets', title: '总体态势', bullets: [{ text: '案件量环比下降 3.2%' }] },
  { layout: 'summary', title: '下一步', points: [{ text: '保持态势平稳' }] },
]

describe('O3a 跨轮改稿链（Spec 持久化 + inspect/list/revise）', () => {
  it('改稿生成新版本：parentId 正确、未修改页字节不变、旧产物仍可下载', async () => {
    const store = new MemoryArtifactStore()
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      artifacts: { store, ticketKey: 'e2e-office-revise-key' },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const sessionId = await createOfficeSession(test)
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'begin-1', name: 'office.begin', arguments: { kind: 'pptx', title: '初稿' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'write-1', name: 'office.write', arguments: { docId, ops: [{ op: 'set', path: '/slides', value: SLIDES }] } }],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'render-1', name: 'office.render', arguments: { docId, fileName: '初稿' } }],
      }, 3)
      const first = summaryOf(results[2])
      expect(first?.version).toBe(1)
      const firstBytes = (await store.read(first.artifactId)).bytes
      const firstSlide1 = unzipEntry(firstBytes, 'ppt/slides/slide1.xml')
      const firstSlide2 = unzipEntry(firstBytes, 'ppt/slides/slide2.xml')

      // 第 2 轮：先 list 找产物，再 inspect 看大纲，再 revise 改第 2 页并追加一页。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          { id: 'list-1', name: 'office.list', arguments: { limit: 5 } },
          { id: 'inspect-1', name: 'office.inspect', arguments: { artifactId: first.artifactId } },
          {
            id: 'revise-1',
            name: 'office.revise',
            arguments: {
              artifactId: first.artifactId,
              fileName: '初稿-修订',
              ops: [
                { op: 'set', path: '/slides/1/title', value: '总体态势（修订）' },
                { op: 'append', path: '/slides', value: { layout: 'summary', title: '新增页', points: [{ text: '补充说明' }] } },
              ],
            },
          },
        ],
      }, 6)
      const list = summaryOf(results[3])
      expect(list.artifacts[0]).toMatchObject({ artifactId: first.artifactId, kind: 'pptx', version: 1, parentId: null })
      const outline = summaryOf(results[4])
      expect(outline).toMatchObject({ artifactId: first.artifactId, kind: 'pptx', version: 1, theme: 'gov-blue' })
      expect(outline.outline.map((item: any) => item.path)).toEqual(['/slides/0', '/slides/1', '/slides/2'])
      expect(JSON.stringify(outline)).not.toContain('案件量环比下降')

      const revised = summaryOf(results[5])
      expect(results[5]).toMatchObject({ ok: true })
      expect(revised).toMatchObject({ name: '初稿-修订.pptx', version: 2 })
      expect(revised.artifactId).not.toBe(first.artifactId)
      expect(results[5]?.artifactRefs).toHaveLength(1)

      const revisedRecord = await store.get(revised.artifactId)
      expect(revisedRecord?.parentId).toBe(first.artifactId)
      expect(revisedRecord?.meta).toMatchObject({ version: 2, kind: 'pptx' })
      const revisedLoad = await store.read(revised.artifactId)
      expect(sha256(revisedLoad.bytes)).toBe(revised.digest)
      const revisedSlide1 = unzipEntry(revisedLoad.bytes, 'ppt/slides/slide1.xml')
      const revisedSlide2 = unzipEntry(revisedLoad.bytes, 'ppt/slides/slide2.xml')
      const revisedSlide3 = unzipEntry(revisedLoad.bytes, 'ppt/slides/slide3.xml')
      const revisedSlide4 = unzipEntry(revisedLoad.bytes, 'ppt/slides/slide4.xml')
      expect(revisedSlide1.equals(firstSlide1)).toBe(true)
      expect(revisedSlide2.equals(firstSlide2)).toBe(false)
      expect(Buffer.from(revisedSlide2).toString('utf8')).toContain('总体态势（修订）')
      expect(Buffer.from(revisedSlide3).toString('utf8')).toContain('下一步')
      expect(Buffer.from(revisedSlide4).toString('utf8')).toContain('新增页')

      // 旧产物仍可下载。
      const oldLoad = await store.read(first.artifactId)
      expect(oldLoad.record.status).toBe('available')
      expect(sha256(oldLoad.bytes)).toBe(first.digest)

      // 第 3 轮：inspect 新产物，确认版本与页数。
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'inspect-2', name: 'office.inspect', arguments: { artifactId: revised.artifactId } }],
      }, 7)
      const revisedOutline = summaryOf(results[6])
      expect(revisedOutline).toMatchObject({ version: 2, kind: 'pptx' })
      expect(revisedOutline.outline).toHaveLength(4)
      expect(revisedOutline.outline[1].title).toBe('总体态势（修订）')

      // 跨会话改稿：按不存在处理，不泄露产物归属。
      const otherSession = await createOfficeSession(test, 'u-he')
      results = await submitTurn(test, otherSession, turns, {
        toolCalls: [
          {
            id: 'revise-cross',
            name: 'office.revise',
            arguments: { artifactId: first.artifactId, ops: [{ op: 'set', path: '/slides/1/title', value: '越权' }] },
          },
        ],
      }, 1, 'u-he')
      expect(results[0]?.ok).toBe(false)
      expect(results[0]?.errorCode).toBe('ARTIFACT_NOT_FOUND')

      const audit = await fetch(`${test.platform.url}/admin/api/audit?sessionId=${sessionId}&limit=100`, {
        headers: { authorization: 'Bearer dev-owner-token' },
      }).then((response) => response.json() as Promise<any>)
      const reviseEvent = audit.events.find((event: any) => event.action === 'office.revise')
      expect(reviseEvent).toMatchObject({ result: 'success' })
      expect(reviseEvent.detail).toMatchObject({ parentId: first.artifactId, ops: 2 })
      const createEvents = audit.events.filter((event: any) => event.action === 'artifact.create')
      expect(createEvents.length).toBeGreaterThanOrEqual(2)
    } finally {
      await test.close()
    }
  }, 90_000)

  it('改稿 kind 不可变、path 不存在时带 path 失败', async () => {
    const turns: unknown[] = []
    const test = await startTestPlatform({
      clientApp: { enabled: true },
      office: { enabled: true },
      turns: turns as never,
    })
    try {
      const sessionId = await createOfficeSession(test)
      let results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'begin-kind', name: 'office.begin', arguments: { kind: 'docx', title: '通知' } }],
      }, 1)
      const docId = summaryOf(results[0])?.docId
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          { id: 'write-kind', name: 'office.write', arguments: { docId, ops: [{ op: 'set', path: '/blocks', value: [{ type: 'paragraph', text: '正文' }] }] } },
        ],
      }, 2)
      expect(results[1]?.ok).toBe(true)
      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [{ id: 'render-kind', name: 'office.render', arguments: { docId } }],
      }, 3)
      const artifactId = summaryOf(results[2])?.artifactId

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'revise-kind',
            name: 'office.revise',
            arguments: { artifactId, ops: [{ op: 'set', path: '/kind', value: 'pptx' }] },
          },
        ],
      }, 4)
      expect(results[3]?.ok).toBe(false)
      expect(results[3]?.errorCode).toBe('OFFICE_SPEC_INVALID')
      expect(results[3]?.summary).toContain('immutable')

      results = await submitTurn(test, sessionId, turns, {
        toolCalls: [
          {
            id: 'revise-path',
            name: 'office.revise',
            arguments: { artifactId, ops: [{ op: 'set', path: '/blocks/9/text', value: '不存在' }] },
          },
        ],
      }, 5)
      expect(results[4]?.ok).toBe(false)
      expect(results[4]?.errorCode).toBe('OFFICE_SPEC_INVALID')
      expect(results[4]?.summary).toContain('/blocks/9/text')
    } finally {
      await test.close()
    }
  }, 60_000)
})
