import { describe, expect, it } from 'vitest'
import { createModelsController, groupModels } from './models.js'

function payload(ids, options = {}) {
  return {
    models: ids.map((id) => ({ id, displayName: id.toUpperCase(), provider: options.provider ?? 'DeepSeek', supportsTools: true })),
    default: options.default ?? ids[0] ?? null,
    note: options.note ?? null,
  }
}

describe('模型目录控制器', () => {
  it('60s 内复用缓存，强制刷新才重新请求', async () => {
    let now = 1_000
    let calls = 0
    const controller = createModelsController({
      api: {
        models: async () => {
          calls += 1
          return payload(['m1', 'm2'])
        },
      },
      now: () => now,
    })
    await controller.refresh()
    await controller.refresh()
    expect(calls).toBe(1)
    now += 61_000
    await controller.refresh()
    expect(calls).toBe(2)
    await controller.refresh({ force: true })
    expect(calls).toBe(3)
  })

  it('并发刷新去重', async () => {
    let calls = 0
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const controller = createModelsController({
      api: {
        models: async () => {
          calls += 1
          await gate
          return payload(['m1'])
        },
      },
    })
    const first = controller.refresh()
    const second = controller.refresh()
    release()
    await Promise.all([first, second])
    expect(calls).toBe(1)
  })

  it('刷新失败保留 last-known-good 并标记 stale', async () => {
    let fail = false
    const controller = createModelsController({
      api: {
        models: async () => {
          if (fail) throw new Error('network')
          return payload(['m1'])
        },
      },
    })
    await controller.refresh()
    fail = true
    await expect(controller.refresh({ force: true })).rejects.toThrow('network')
    expect(controller.snapshot().items).toHaveLength(1)
    expect(controller.snapshot().stale).toBe(true)
    expect(controller.snapshot().status).toBe('stale')
  })

  it('无缓存失败与空候选区分开', async () => {
    const failing = createModelsController({ api: { models: async () => { throw new Error('down') } } })
    await expect(failing.refresh()).rejects.toThrow('down')
    expect(failing.snapshot().status).toBe('error')

    const empty = createModelsController({ api: { models: async () => payload([], { note: '暂无可用模型' }) } })
    await empty.refresh()
    expect(empty.snapshot().status).toBe('empty')
    expect(empty.snapshot().note).toBe('暂无可用模型')
  })

  it('默认值按上次使用 → 服务端 default → 第一项回落', async () => {
    const controller = createModelsController({
      api: { models: async () => payload(['m1', 'm2', 'm3'], { default: 'm2' }) },
    })
    await controller.refresh()
    expect(controller.pickDefault().id).toBe('m2')
    controller.markUsed('m3')
    expect(controller.pickDefault().id).toBe('m3')
    controller.reset()
    expect(controller.pickDefault()).toBeNull()
  })

  it('按 provider 分组并排序', () => {
    const groups = groupModels([
      { id: 'b', displayName: 'B', provider: 'Zeta' },
      { id: 'a', displayName: 'A', provider: 'Alpha' },
      { id: 'c', displayName: 'C', provider: 'Zeta' },
    ])
    expect(groups.map((group) => group.provider)).toEqual(['Alpha', 'Zeta'])
    expect(groups[1].models.map((model) => model.displayName)).toEqual(['B', 'C'])
  })
})
