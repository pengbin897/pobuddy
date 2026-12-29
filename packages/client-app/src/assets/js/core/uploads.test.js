import { describe, expect, it, vi } from 'vitest'
import { createUploadController } from './uploads.js'

/**
 * 附件草稿控制器：本地预检、进度、提交门禁与重试。
 * 只做端侧行为断言；类型/大小/配额的最终裁决在服务端（由 e2e 覆盖）。
 */

function makeFile(name, size = 10, type = 'text/plain') {
  return { name, size, type }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function makeApi(behaviour = {}) {
  const uploaded = []
  const deleted = []
  const api = {
    uploaded,
    deleted,
    uploadFile: vi.fn((sessionId, file, options) => {
      uploaded.push({ sessionId, name: file.name })
      options?.onRequest?.({ abort: () => undefined })
      if (typeof behaviour.uploadFile === 'function') return behaviour.uploadFile(sessionId, file, options)
      return Promise.resolve({
        upload: {
          id: `up-${uploaded.length}`,
          name: file.name,
          mime: file.type || 'text/plain',
          kind: 'text',
          bytes: file.size,
          extract: { status: 'ready', version: 'v1', chars: 12 },
        },
      })
    }),
    deleteUpload: vi.fn((sessionId, id) => {
      deleted.push(id)
      return Promise.resolve({ deleted: true })
    }),
  }
  return api
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function makeController(api, options = {}) {
  return createUploadController({
    api,
    sessionId: 'sess-1',
    supportsVision: options.supportsVision === true,
    maxPerMessage: options.maxPerMessage ?? 10,
    maxBytes: options.maxBytes ?? 1024,
    imageMaxBytes: options.imageMaxBytes ?? 512,
  })
}

describe('createUploadController（设计 §6.6）', () => {
  it('上传成功：进入 rail、拿到 uploadId、给出提取状态', async () => {
    const api = makeApi()
    const controller = makeController(api)
    const result = controller.add([makeFile('notes.txt')])
    expect(result.accepted).toBe(1)

    await flush()
    const [item] = controller.snapshot()
    expect(item.state).toBe('ready')
    expect(item.uploadId).toBe('up-1')
    expect(item.progress).toBe(100)
    expect(item.extract).toMatchObject({ status: 'ready', chars: 12 })
    expect(controller.readyIds()).toEqual(['up-1'])
    expect(controller.gate()).toEqual({ disabled: false, reason: null })
  })

  it('本地预检：超限与无视觉图片直接标失败且不重试，数量超限给出原因', async () => {
    const api = makeApi()
    const controller = makeController(api, { maxPerMessage: 2, maxBytes: 100, imageMaxBytes: 100 })

    const big = controller.add([makeFile('big.txt', 101)])
    expect(big.accepted).toBe(1)
    const image = controller.add([makeFile('shot.png', 10, 'image/png')])
    expect(image.accepted).toBe(1)
    const overflow = controller.add([makeFile('third.txt', 10)])
    expect(overflow.accepted).toBe(0)
    expect(overflow.reason).toContain('最多 2 个附件')

    const items = controller.snapshot()
    expect(items[0]).toMatchObject({ state: 'failed', retryable: false })
    expect(items[0].error.code).toBe('UPLOAD_TOO_LARGE')
    expect(items[1]).toMatchObject({ state: 'failed', retryable: false })
    expect(items[1].error.code).toBe('UPLOAD_VISION_UNAVAILABLE')
    expect(api.uploadFile).not.toHaveBeenCalled()

    const gate = controller.gate()
    expect(gate.disabled).toBe(true)
    expect(gate.reason).toContain('big.txt')
  })

  it('上传中禁用发送；失败后可重试成功；移除时回收 staged 记录', async () => {
    const pending = deferred()
    const api = makeApi({ uploadFile: () => pending.promise })
    const controller = makeController(api)
    controller.add([makeFile('a.txt')])
    await flush()

    expect(controller.gate().disabled).toBe(true)
    expect(controller.gate().reason).toContain('正在处理附件')

    pending.reject(Object.assign(new Error('boom'), { code: 'NETWORK_UNAVAILABLE' }))
    await flush()
    expect(controller.snapshot()[0].state).toBe('failed')
    expect(controller.gate().reason).toContain('请重试或移除')

    const api2 = makeApi()
    const retried = makeController(api2)
    retried.add([makeFile('b.txt')])
    await flush()
    api2.uploadFile.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'NETWORK_UNAVAILABLE' }))
    retried.add([makeFile('c.txt')])
    await flush()
    const failed = retried.snapshot().find((item) => item.state === 'failed')
    expect(failed).toBeDefined()
    retried.retry(failed.localId)
    await flush()
    expect(retried.snapshot().find((item) => item.localId === failed.localId).state).toBe('ready')

    const before = retried.snapshot()[0]
    retried.remove(before.localId)
    expect(retried.snapshot().some((item) => item.localId === before.localId)).toBe(false)
    expect(api2.deleted).toContain(before.uploadId)
  })

  it('whenSettled 等所有条目结束；clear 清空但不再删除已提交附件', async () => {
    const pending = deferred()
    const api = makeApi({ uploadFile: () => pending.promise })
    const controller = makeController(api)
    controller.add([makeFile('a.txt')])
    let settled = false
    const waiting = controller.whenSettled().then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)

    pending.resolve({
      upload: { id: 'up-x', name: 'a.txt', mime: 'text/plain', kind: 'text', bytes: 10, extract: { status: 'ready', version: 'v1', chars: 3 } },
    })
    await waiting
    expect(settled).toBe(true)
    expect(controller.gate().disabled).toBe(false)

    controller.clear()
    expect(controller.snapshot()).toHaveLength(0)
    expect(api.deleteUpload).not.toHaveBeenCalled()
  })

  it('subscribe：增加、完成与清空都会通知订阅者', async () => {
    const api = makeApi()
    const controller = makeController(api)
    const seen = []
    const unsubscribe = controller.subscribe((items) => seen.push(items.length))
    controller.add([makeFile('a.txt')])
    await flush()
    controller.clear()
    unsubscribe()
    controller.add([makeFile('b.txt')])

    expect(seen[0]).toBe(1)
    expect(seen).toContain(0)
    expect(seen[seen.length - 1]).toBe(0)
  })

  it('视觉能力按需查询：模型切换后同一控制器立即放开或拒绝图片', () => {
    const api = makeApi()
    let vision = false
    const controller = createUploadController({
      api,
      sessionId: 'sess-1',
      supportsVision: () => vision,
      maxBytes: 1024,
      imageMaxBytes: 512,
    })

    const blocked = controller.add([makeFile('shot.png', 10, 'image/png')])
    expect(blocked.accepted).toBe(1)
    const refused = controller.snapshot()[0]
    expect(refused.state).toBe('failed')
    expect(refused.error.code).toBe('UPLOAD_VISION_UNAVAILABLE')

    controller.clear()
    vision = true
    const allowed = controller.add([makeFile('shot.png', 10, 'image/png')])
    expect(allowed.accepted).toBe(1)
    expect(controller.snapshot()[0].state).toBe('uploading')
  })
})
