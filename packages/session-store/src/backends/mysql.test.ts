import { describe, it } from 'vitest'
import { MysqlDatabase, mysqlTestConfig } from '@pobuddy/mysql'
import { CommitLineStore } from '../store.ts'
import { runSessionStoreContract } from '../testing/contract.ts'
import { MysqlJournalBackend } from './mysql.ts'

const config = mysqlTestConfig()

if (config === undefined) {
  describe('session store contract: mysql', () => {
    it.skip('未配置 POBUDDY_TEST_MYSQL_URL / POBUDDY_MYSQL_*，跳过 MySQL 契约测试', () => {
      // 显式跳过：CI 无 MySQL 时不把环境缺失误报成失败。
    })
  })
} else {
  let counter = 0
  runSessionStoreContract('mysql', async () => {
    const table = `sj_test_${process.pid.toString(36)}_${Date.now().toString(36)}_${(counter++).toString(36)}`
    let current = await CommitLineStore.open(await MysqlJournalBackend.open({ config, table }))
    return {
      get store() {
        return current
      },
      restart: async () => {
        await current.close()
        current = await CommitLineStore.open(await MysqlJournalBackend.open({ config, table }))
        return current
      },
      cleanup: async () => {
        await current.close()
        const cleanupDb = await MysqlDatabase.connect({ ...config, connectRetries: 2 })
        await cleanupDb
          .execute(`DROP TABLE IF EXISTS ${table}`)
          .catch(() => undefined)
        await cleanupDb.close()
      },
    }
  })
}
