import { describe, expect, it } from 'vitest'
import type { AuditEvent } from '../types.ts'
import type { GovernanceStore } from '../store.ts'

export interface GovernanceFixture {
  readonly store: GovernanceStore
  /** 内存模式重启即丢；重启一致性断言只对持久化后端生效。 */
  readonly persistent: boolean
  restart(): Promise<GovernanceStore>
  cleanup(): Promise<void>
}

export type GovernanceStoreFactory = () => Promise<GovernanceFixture>

const T0 = Date.UTC(2026, 0, 1)

export function auditFixture(label: string, source: AuditEvent['source'] = 'admin-api'): AuditEvent {
  return {
    id: `aud-contract-${label}`,
    at: new Date(T0 + label.length).toISOString(),
    actor: { id: 'u-owner', name: 'Owner', role: 'owner' },
    source,
    action: `contract.${label}`,
    targetType: 'governance',
    targetId: null,
    sessionId: null,
    result: 'success',
    evidence: 'strong',
    summary: `契约测试事件 ${label}`,
    detail: { label },
    requestId: null,
  }
}

/**
 * 治理台账契约（TODO T2/T7）：
 * 任何持久化后端都必须给出相同的快照语义、审计 append-only 语义与导出往返。
 */
export function runGovernanceStoreContract(name: string, factory: GovernanceStoreFactory): void {
  describe(`governance store contract: ${name}`, () => {
    it('首次打开播种 schema v2 并记录引导审计', async () => {
      const fixture = await factory()
      try {
        expect(fixture.store.state.schemaVersion).toBe(2)
        expect(fixture.store.state.members.length).toBeGreaterThan(0)
        expect(fixture.store.listAudit({ action: 'system.bootstrap' }).total).toBe(1)
      } finally {
        await fixture.cleanup()
      }
    })

    it('mutate 写盘并递增快照版本', async () => {
      const fixture = await factory()
      try {
        const before = fixture.store.snapshotVersion
        await fixture.store.mutate((state) => {
          state.archivePolicy = { ...state.archivePolicy, mode: 'content' }
        })
        expect(fixture.store.snapshotVersion).toBe(before + 1)
        expect(fixture.store.state.archivePolicy.mode).toBe('content')
      } finally {
        await fixture.cleanup()
      }
    })

    it('快照与审计重启后一致（append-only）', async () => {
      const fixture = await factory()
      try {
        if (!fixture.persistent) return
        await fixture.store.mutate((state) => {
          state.archivePolicy = { ...state.archivePolicy, mode: 'metadata' }
        })
        await fixture.store.audit(auditFixture('restart'))
        const reopened = await fixture.restart()
        expect(reopened.state.archivePolicy.mode).toBe('metadata')
        expect(reopened.listAudit({ action: 'contract.restart' }).total).toBe(1)
        expect(reopened.listAudit({ action: 'system.bootstrap' }).total).toBe(1)
      } finally {
        await fixture.cleanup()
      }
    })

    it('审计按条件过滤并支持分页', async () => {
      const fixture = await factory()
      try {
        await fixture.store.audit(auditFixture('filter-a', 'admin-api'))
        await fixture.store.audit(auditFixture('filter-b', 'control-plane'))
        const page = await fixture.store.queryAudit({ source: 'admin-api', limit: 10, cursor: 0 })
        expect(page.events.some((event) => event.id === 'aud-contract-filter-a')).toBe(true)
        expect(page.events.every((event) => event.source === 'admin-api')).toBe(true)
        expect(page.total).toBeGreaterThanOrEqual(1)

        const first = await fixture.store.queryAudit({ limit: 1, cursor: 0 })
        expect(first.events).toHaveLength(1)
        expect(first.nextCursor).toBe(1)
        const second = await fixture.store.queryAudit({ limit: 1, cursor: 1 })
        expect(second.events[0]?.id).not.toBe(first.events[0]?.id)
      } finally {
        await fixture.cleanup()
      }
    })

    it('导出内容可写入并按游标顺序流式读取', async () => {
      const fixture = await factory()
      try {
        await fixture.store.audit(auditFixture('stream-a'))
        await fixture.store.audit(auditFixture('stream-b'))
        await fixture.store.writeExport('export-contract', 'line-1\nline-2\n')
        expect(await fixture.store.readExport('export-contract')).toBe('line-1\nline-2\n')

        const ids: string[] = []
        for await (const event of fixture.store.streamAudit({ action: 'contract.stream' })) {
          ids.push(event.id)
        }
        expect(ids).toEqual(['aud-contract-stream-a', 'aud-contract-stream-b'])
      } finally {
        await fixture.cleanup()
      }
    })
  })
}
