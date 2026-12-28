import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createSeedState } from './seed.ts'
import { GovernanceStore } from './store.ts'

const T0 = '2026-12-23T00:00:00.000Z'

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pobuddy-governance-'))
}

/** 构造一份 schema v1 台账：Provider 只有 route，模型挂在 Provider 上，授权在组织白名单里。 */
function v1Snapshot(): Record<string, unknown> {
  const seed = createSeedState({ now: T0, dshVersion: '0.3.0-rc.4', devTokens: true })
  const { models: _models, providers: _providers, ...rest } = seed as unknown as Record<string, unknown>
  void _models
  void _providers
  return {
    ...rest,
    schemaVersion: 1,
    providers: [
      {
        id: 'prov-old',
        name: 'Old Provider',
        route: 'old',
        vaultStatus: 'configured',
        secretRef: 'vault://pobuddy/providers/old',
        models: ['m-open', 'm-scoped'],
        health: 'ok',
        lastCheckedAt: null,
        origin: 'seed',
      },
    ],
    modelAllowlist: {
      enabled: true,
      models: ['m-open'],
      memberOverrides: { 'u-chen': ['m-scoped'] },
      updatedAt: T0,
    },
  }
}

describe('治理台账迁移（schema v1 → v2）', () => {
  it('旧白名单转换为模型可见性，Provider 标记停用待补录', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'governance.json'), JSON.stringify(v1Snapshot(), null, 2), 'utf8')

    const store = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(store.state.schemaVersion).toBe(2)
    expect('modelAllowlist' in (store.state as unknown as Record<string, unknown>)).toBe(false)

    const provider = store.state.providers.find((item) => item.id === 'prov-old')
    expect(provider?.status).toBe('disabled')
    expect(provider?.hasApiKey).toBe(true)
    expect(provider?.baseUrl).toBe('')
    expect(provider?.lastError).toContain('重新录入')

    const open = store.state.models.find((model) => model.id === 'm-open')
    expect(open?.visibility.allMembers).toBe(true)
    expect(open?.status).toBe('disabled')
    const scoped = store.state.models.find((model) => model.id === 'm-scoped')
    expect(scoped?.visibility.allMembers).toBe(false)
    expect(scoped?.visibility.memberIds).toEqual(['u-chen'])
    expect(scoped?.contextWindow).toBeGreaterThan(0)

    expect(store.listAudit({ action: 'system.migrate' }).total).toBe(1)

    // 迁移结果已落盘，二次打开不再重复迁移。
    const reopened = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(reopened.state.models).toHaveLength(2)
    expect(reopened.listAudit({ action: 'system.migrate' }).total).toBe(1)
    const onDisk = JSON.parse(await readFile(join(dir, 'governance.json'), 'utf8')) as Record<string, unknown>
    expect(onDisk['schemaVersion']).toBe(2)
  })

  it('持久化快照缺少新版本内置能力时启动自动补齐，不覆盖已有配置', async () => {
    const dir = await tempDir()
    const store = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(store.state.capabilities.some((item) => item.name === 'office.render')).toBe(true)
    await store.mutate((state) => {
      // 模拟旧版本快照：office 能力尚未进入种子。
      const index = state.capabilities.findIndex((item) => item.name === 'office.render')
      state.capabilities.splice(index, 1)
      // 管理员对既有能力做的启停调整必须保留。
      const skillIndex = state.capabilities.findIndex((item) => item.name === 'skill')
      const skill = state.capabilities[skillIndex]
      if (skill !== undefined) {
        state.capabilities[skillIndex] = { ...skill, enabled: false, denyReason: '按需关闭' }
      }
    })

    const reopened = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(reopened.state.capabilities.some((item) => item.name === 'office.render')).toBe(true)
    expect(reopened.state.capabilities.find((item) => item.name === 'skill')).toMatchObject({
      enabled: false,
      denyReason: '按需关闭',
    })
    expect(reopened.listAudit({ action: 'system.capability_sync' }).total).toBe(1)

    // 补齐结果已落盘，再次启动不再重复同步。
    const again = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(again.listAudit({ action: 'system.capability_sync' }).total).toBe(1)
  })

  it('快照损坏时重新播种并保留损坏文件副本', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'governance.json'), '{ not json', 'utf8')
    const lines: string[] = []
    const store = await GovernanceStore.open({ dir, now: () => Date.parse(T0), logger: (line) => lines.push(line) })
    expect(store.state.schemaVersion).toBe(2)
    expect(lines.some((line) => line.includes('governance.load_failed'))).toBe(true)
    const files = await readdir(dir)
    expect(files.some((file) => file.startsWith('governance.corrupt-'))).toBe(true)
  })

  it('v2 台账可往返持久化，审计 append-only', async () => {
    const dir = await tempDir()
    const store = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    await store.mutate((state) => {
      state.archivePolicy = { ...state.archivePolicy, mode: 'content' }
    })
    await store.audit({
      id: 'aud-test-1',
      at: T0,
      actor: { id: 'system', name: 'system', role: 'system' },
      source: 'admin-api',
      action: 'test.event',
      targetType: 'governance',
      targetId: null,
      sessionId: null,
      result: 'success',
      evidence: 'strong',
      summary: '测试事件',
      detail: null,
      requestId: null,
    })
    await store.flushAudit()

    const reopened = await GovernanceStore.open({ dir, now: () => Date.parse(T0) })
    expect(reopened.state.archivePolicy.mode).toBe('content')
    expect(reopened.listAudit({ action: 'test.event' }).total).toBe(1)
  })
})
