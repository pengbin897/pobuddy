import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileJournalBackend } from './backends/file-journal.ts'
import { MemoryBackend } from './backends/memory.ts'
import { runSessionStoreContract } from './testing/contract.ts'
import { CommitLineStore } from './store.ts'

runSessionStoreContract('memory', async () => {
  const backend = new MemoryBackend()
  const store = await CommitLineStore.open(backend)
  return {
    store,
    restart: async () => CommitLineStore.open(backend),
    cleanup: async () => {
      await store.close()
    },
  }
})

runSessionStoreContract('file-journal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pobuddy-store-'))
  const path = join(dir, 'journal.ndjson')
  const store = await CommitLineStore.open(new FileJournalBackend(path))
  return {
    store,
    restart: async () => {
      await store.close()
      return CommitLineStore.open(new FileJournalBackend(path))
    },
    cleanup: async () => {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
})
