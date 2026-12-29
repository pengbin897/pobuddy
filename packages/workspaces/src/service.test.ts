import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKSPACE_NAME_MAX } from '@pobuddy/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { FileWorkspaceStore } from './file.ts'
import { MemoryWorkspaceStore } from './memory.ts'
import { WorkspaceService } from './service.ts'
import type { WorkspaceStore } from './types.ts'

const temporary: string[] = []

afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pobuddy-workspaces-'))
  temporary.push(dir)
  // macOS 的 /var → /private/var：服务返回 canonical 路径，断言也要用 canonical 根。
  return realpath(dir)
}

function makeService(store: WorkspaceStore, root: string, options: { maxPerMember?: number } = {}): WorkspaceService {
  return new WorkspaceService({
    store,
    root,
    ...(options.maxPerMember === undefined ? {} : { maxPerMember: options.maxPerMember }),
    logger: () => undefined,
  })
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )
}

describe('WorkspaceService（设计 §4）', () => {
  it('默认工作区幂等：并发 ensureDefault 只产生一个，并落在成员目录下', async () => {
    const root = await makeRoot()
    const service = makeService(new MemoryWorkspaceStore(), root)

    const [first, second] = await Promise.all([service.ensureDefault('u-chen'), service.ensureDefault('u-chen')])
    expect(second.id).toBe(first.id)
    expect(first.kind).toBe('default')
    expect(first.name).toBe('我的工作区')
    expect(first.owner).toBe('u-chen')
    expect(first.path.startsWith(root)).toBe(true)
    expect(await exists(first.path)).toBe(true)

    const third = await service.ensureDefault('u-chen')
    expect(third.id).toBe(first.id)
    expect(await service.list('u-chen')).toHaveLength(1)
  })

  it('创建与改名：名称规范化、目录不冲突、path 不随改名变化', async () => {
    const root = await makeRoot()
    const service = makeService(new MemoryWorkspaceStore(), root)

    const messy = await service.create('u-chen', '  专项\n\t行动  ')
    expect(messy.name).toBe('专项 行动')
    expect(messy.kind).toBe('custom')

    const long = await service.create('u-chen', '名'.repeat(WORKSPACE_NAME_MAX + 20))
    expect(long.name).toHaveLength(WORKSPACE_NAME_MAX)

    const twin = await service.create('u-chen', '专项 行动')
    expect(twin.id).not.toBe(messy.id)
    expect(twin.path).not.toBe(messy.path)

    const renamed = await service.rename('u-chen', messy.id, '专项行动 2')
    expect(renamed.name).toBe('专项行动 2')
    expect(renamed.path).toBe(messy.path)
    await expect(service.rename('u-chen', messy.id, '   ')).rejects.toMatchObject({ code: 'WORKSPACE_NAME_INVALID' })
  })

  it('归属隔离与软删除：他人不可见、删除后目录与会话保留', async () => {
    const root = await makeRoot()
    const service = makeService(new MemoryWorkspaceStore(), root)
    const workspace = await service.create('u-chen', '专项行动')

    await expect(service.require('u-he', workspace.id)).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' })
    expect(await service.get('u-he', workspace.id)).toBeNull()

    await service.remove('u-chen', workspace.id)
    await expect(service.require('u-chen', workspace.id)).rejects.toMatchObject({ code: 'WORKSPACE_DELETED' })
    expect(await service.list('u-chen')).toHaveLength(0)
    // 软删除：目录仍在，已有会话可以继续使用（§4.5）。
    expect(await exists(workspace.path)).toBe(true)
  })

  it('数量上限：达到上限拒绝创建，删除后可以再建', async () => {
    const root = await makeRoot()
    const service = makeService(new MemoryWorkspaceStore(), root, { maxPerMember: 2 })
    const first = await service.create('u-chen', 'A')
    await service.create('u-chen', 'B')
    await expect(service.create('u-chen', 'C')).rejects.toMatchObject({ code: 'WORKSPACE_LIMIT_EXCEEDED' })

    await service.remove('u-chen', first.id)
    const again = await service.create('u-chen', 'C')
    expect(again.name).toBe('C')
  })

  it('目录自愈：目录被删后 ensureDirectory 重建，isAvailable 反映真实状态', async () => {
    const root = await makeRoot()
    const service = makeService(new MemoryWorkspaceStore(), root)
    const workspace = await service.create('u-chen', '专项')
    expect(await service.isAvailable(workspace)).toBe(true)

    await rm(workspace.path, { recursive: true, force: true })
    expect(await service.isAvailable(workspace)).toBe(false)

    expect(await service.ensureDirectory(workspace)).toBe(true)
    expect(await service.isAvailable(workspace)).toBe(true)
  })

  it('文件后端：重启后记录一致，软删除不回到列表', async () => {
    const root = await makeRoot()
    const registry = join(root, 'registry')
    const store = await FileWorkspaceStore.open({ dir: registry, logger: () => undefined })
    const service = makeService(store, join(root, 'data'))
    const kept = await service.create('u-chen', '保留')
    const removed = await service.create('u-chen', '删除')
    await service.remove('u-chen', removed.id)
    await store.close()

    const reopened = await FileWorkspaceStore.open({ dir: registry, logger: () => undefined })
    const service2 = makeService(reopened, join(root, 'data'))
    const list = await service2.list('u-chen')
    expect(list.map((item) => item.id)).toEqual([kept.id])
    expect((await service2.list('u-chen'))[0]?.path).toBe(kept.path)
    await reopened.close()
  })
})
