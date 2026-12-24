import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GovernanceStore } from './store.ts'
import { runGovernanceStoreContract } from './testing/contract.ts'

const NOW = () => Date.UTC(2026, 0, 1)

runGovernanceStoreContract('memory', async () => ({
  store: await GovernanceStore.open({ now: NOW }),
  persistent: false,
  restart: async () => GovernanceStore.open({ now: NOW }),
  cleanup: async () => undefined,
}))

runGovernanceStoreContract('file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pobuddy-governance-contract-'))
  let store = await GovernanceStore.open({ dir, now: NOW })
  return {
    get store() {
      return store
    },
    persistent: true,
    restart: async () => {
      await store.close()
      store = await GovernanceStore.open({ dir, now: NOW })
      return store
    },
    cleanup: async () => {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
})
