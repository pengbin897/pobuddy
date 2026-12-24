import { describe, expect, it } from 'vitest'
import { MysqlDatabase, mysqlTestConfig } from '@pobuddy/mysql'
import { GovernanceStore } from './store.ts'
import { auditFixture, runGovernanceStoreContract } from './testing/contract.ts'

const config = mysqlTestConfig()
const NOW = () => Date.UTC(2026, 0, 1)

const TABLES = ['snapshot', 'audit', 'export'] as const

function uniquePrefix(): string {
  return `gov_test_${process.pid.toString(36)}_${Date.now().toString(36)}`
}

async function dropTables(prefix: string): Promise<void> {
  if (config === undefined) return
  const db = await MysqlDatabase.connect({ ...config, connectRetries: 2 })
  try {
    for (const table of TABLES) {
      await db.execute(`DROP TABLE IF EXISTS ${prefix}_${table}`).catch(() => undefined)
    }
  } finally {
    await db.close()
  }
}

if (config === undefined) {
  describe('governance store contract: mysql', () => {
    it.skip('未配置 POBUDDY_TEST_MYSQL_URL / POBUDDY_MYSQL_*，跳过 MySQL 治理契约测试', () => {
      // 显式跳过：CI 无 MySQL 时不把环境缺失误报成失败。
    })
  })
} else {
  runGovernanceStoreContract('mysql', async () => {
    const prefix = uniquePrefix()
    let db = await MysqlDatabase.connect(config)
    let store = await GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW })
    return {
      get store() {
        return store
      },
      persistent: true,
      restart: async () => {
        await store.close()
        await db.close()
        db = await MysqlDatabase.connect(config)
        store = await GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW })
        return store
      },
      cleanup: async () => {
        await store.close()
        await db.close()
        await dropTables(prefix)
      },
    }
  })

  describe('governance mysql multi-instance', () => {
    it('两个实例共享台账：刷新可见、并发写入不丢更新、审计互通', async () => {
      const prefix = uniquePrefix()
      const db = await MysqlDatabase.connect(config)
      const a = await GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW })
      const b = await GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW })
      try {
        await a.mutate((state) => {
          state.archivePolicy = { ...state.archivePolicy, mode: 'content' }
        })
        await b.refresh()
        expect(b.state.archivePolicy.mode).toBe('content')

        const annotation = (sessionId: string): (typeof a.state.annotations)[string] => ({
          sessionId,
          complianceTier: 'high',
          tags: [],
          auditGradeOverride: null,
          shareTokenGeneration: 0,
          updatedAt: new Date(NOW()).toISOString(),
        })
        await Promise.all([
          a.mutate((state) => {
            state.annotations['sess-multi-a'] = annotation('sess-multi-a')
          }),
          b.mutate((state) => {
            state.annotations['sess-multi-b'] = annotation('sess-multi-b')
          }),
        ])
        await a.refresh()
        await b.refresh()
        expect(Object.keys(a.state.annotations).sort()).toEqual(['sess-multi-a', 'sess-multi-b'])
        expect(Object.keys(b.state.annotations).sort()).toEqual(['sess-multi-a', 'sess-multi-b'])

        await a.audit(auditFixture('multi-instance'))
        await b.refresh()
        expect(b.listAudit({ action: 'contract.multi-instance' }).total).toBe(1)
        const page = await b.queryAudit({ action: 'contract.multi-instance' })
        expect(page.total).toBe(1)
      } finally {
        await a.close()
        await b.close()
        await db.close()
        await dropTables(prefix)
      }
    })

    it('同时首次启动只产生一个快照版本与一次引导审计', async () => {
      const prefix = uniquePrefix()
      const db = await MysqlDatabase.connect(config)
      try {
        const [a, b] = await Promise.all([
          GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW }),
          GovernanceStore.open({ mysql: { database: db, tablePrefix: prefix }, now: NOW }),
        ])
        try {
          await a.refresh()
          await b.refresh()
          expect(a.snapshotVersion).toBe(1)
          expect(b.snapshotVersion).toBe(1)
          expect(a.listAudit({ action: 'system.bootstrap' }).total).toBe(1)
          expect(b.listAudit({ action: 'system.bootstrap' }).total).toBe(1)
        } finally {
          await a.close()
          await b.close()
        }
      } finally {
        await db.close()
        await dropTables(prefix)
      }
    })
  })
}
