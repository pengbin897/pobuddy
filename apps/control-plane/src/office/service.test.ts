import { describe, expect, it } from 'vitest'
import { MemoryArtifactStore } from '@pobuddy/artifact-store'
import { OfficeService } from './service.ts'

const SLIDES = [{ layout: 'cover', title: '封面' }] as const

function draft(office: OfficeService, title: string): string {
  const began = office.begin({ sessionId: 's-1', kind: 'pptx', title })
  office.write({ sessionId: 's-1', docId: began.docId, ops: [{ op: 'set', path: '/slides', value: SLIDES }] })
  return began.docId
}

describe('OfficeService（进程内并发与保留期）', () => {
  it('并发超过队列上限返回 OFFICE_BUSY，而不是静默排队', async () => {
    const office = new OfficeService({
      store: new MemoryArtifactStore(),
      concurrency: 1,
      queueLimit: 0,
    })
    const first = draft(office, '并发 A')
    const second = draft(office, '并发 B')
    const results = await Promise.allSettled([
      office.render({ sessionId: 's-1', docId: first, callId: 'call-a' }),
      office.render({ sessionId: 's-1', docId: second, callId: 'call-b' }),
    ])
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({ code: 'OFFICE_BUSY' })
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  })

  it('生成时采用治理下发的保留期', async () => {
    const store = new MemoryArtifactStore({ retentionMs: 30 * 86_400_000 })
    const office = new OfficeService({ store, retentionMs: () => 60_000 })
    const docId = draft(office, '保留期')
    const rendered = await office.render({ sessionId: 's-1', docId, callId: 'call-ttl' })
    const record = await store.get(rendered.artifactId)
    expect(record).toBeDefined()
    const ttl = Date.parse(record!.expiresAt) - Date.parse(record!.createdAt)
    expect(ttl).toBe(60_000)
  })
})
