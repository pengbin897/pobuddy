import { ClientError } from './errors.js'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const OFFICE_NAME = /\.(docx|xlsx|pptx|docm|xlsm|pptm)$/

/**
 * 附件草稿控制器（设计 §6.6）。
 *
 * 每个条目独立推进：上传完成拿 `uploadId`，提交时只带上 ready 的条目；
 * 失败可重试，上传中可取消。本地只做大小/类型预检，服务端仍是最终裁决者。
 */
export function createUploadController(options) {
  const api = options.api
  const sessionId = options.sessionId
  const onChange = options.onChange ?? (() => undefined)
  // 视觉能力随当前模型变化（模型列表可能晚于视图加载），按需查询而不是构造时定格。
  const visionEnabled =
    typeof options.supportsVision === 'function'
      ? options.supportsVision
      : () => options.supportsVision === true
  const maxPerMessage = Number(options.maxPerMessage ?? 10)
  const maxBytes = Number(options.maxBytes ?? 0)
  const imageMaxBytes = Number(options.imageMaxBytes ?? maxBytes)
  const listeners = new Set()
  let items = []
  let seq = 0

  function snapshot() {
    return items
  }

  function emit() {
    onChange(items)
    for (const listener of [...listeners]) listener(items)
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function localId() {
    seq += 1
    return `local-${seq}`
  }

  function createItem(file) {
    return {
      localId: localId(),
      file,
      name: String(file.name ?? 'file'),
      size: Number(file.size ?? 0),
      mime: String(file.type ?? ''),
      kind: guessKind(file),
      uploadId: null,
      progress: 0,
      state: 'uploading',
      error: null,
      retryable: true,
      extract: null,
      xhr: null,
    }
  }

  /**
   * 加入草稿：数量超限直接跳过；单文件超限与图片无视觉能力落成 failed 条目，
   * 让用户在 rail 里看到具体文件并移除，而不是静默丢弃。
   */
  function add(files) {
    const list = Array.from(files ?? []).filter((file) => file !== null && typeof file === 'object')
    if (list.length === 0) return { accepted: 0, reason: null }
    let reason = null
    const queued = []
    for (const file of list) {
      if (items.length + queued.length >= maxPerMessage) {
        reason = reason ?? `单条消息最多 ${maxPerMessage} 个附件`
        break
      }
      const item = createItem(file)
      const limit = item.kind === 'image' ? imageMaxBytes : maxBytes
      if (limit > 0 && item.size > limit) {
        queued.push({
          ...item,
          state: 'failed',
          retryable: false,
          error: new ClientError('UPLOAD_TOO_LARGE', `超过 ${formatLimit(limit)} 上限`),
        })
        continue
      }
      if (item.kind === 'image' && !visionEnabled()) {
        queued.push({
          ...item,
          state: 'failed',
          retryable: false,
          error: new ClientError('UPLOAD_VISION_UNAVAILABLE', '当前模型不支持图片'),
        })
        continue
      }
      queued.push(item)
    }
    if (queued.length === 0) return { accepted: 0, reason: reason ?? '没有可上传的文件' }
    items = [...items, ...queued]
    emit()
    for (const item of queued) {
      if (item.state === 'uploading') void start(item)
    }
    return { accepted: queued.length, reason }
  }

  async function start(item) {
    try {
      const payload = await api.uploadFile(sessionId, item.file, {
        onProgress: (loaded, total) => {
          update(item.localId, { progress: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0 })
        },
        onRequest: (xhr) => {
          const current = find(item.localId)
          if (current !== null) current.xhr = xhr
        },
      })
      const upload = payload?.upload ?? null
      if (upload === null) throw new ClientError('UPLOAD_NOT_FOUND', '上传响应缺少附件信息')
      update(item.localId, {
        uploadId: String(upload.id),
        name: String(upload.name ?? item.name),
        mime: String(upload.mime ?? item.mime),
        kind: String(upload.kind ?? item.kind),
        state: upload.extract?.status === 'failed' ? 'failed' : 'ready',
        retryable: upload.extract?.status === 'failed',
        progress: 100,
        extract: upload.extract ?? null,
        error:
          upload.extract?.status === 'failed'
            ? new ClientError('UPLOAD_EXTRACT_FAILED', upload.extract?.error?.message ?? '附件解析失败')
            : null,
      })
    } catch (failure) {
      if (failure?.name === 'AbortError' || failure?.code === 'UPLOAD_ABORTED') {
        items = items.filter((entry) => entry.localId !== item.localId)
        emit()
        return
      }
      update(item.localId, { state: 'failed', error: normalize(failure) })
    }
  }

  function update(id, patch) {
    items = items.map((entry) => (entry.localId === id ? { ...entry, ...patch } : entry))
    emit()
  }

  function find(id) {
    return items.find((entry) => entry.localId === id) ?? null
  }

  function remove(id) {
    const item = find(id)
    if (item === null) return
    if (item.xhr !== null && item.state === 'uploading') {
      try {
        item.xhr.abort()
      } catch {
        // 已结束的请求 abort 无副作用。
      }
    }
    items = items.filter((entry) => entry.localId !== id)
    emit()
    if (item.uploadId !== null) {
      void api.deleteUpload(sessionId, item.uploadId).catch(() => undefined)
    }
  }

  function retry(id) {
    const item = find(id)
    if (item === null || item.state === 'uploading') return
    if (item.retryable === false) return
    if (item.uploadId !== null) {
      void api.deleteUpload(sessionId, item.uploadId).catch(() => undefined)
    }
    update(id, { state: 'uploading', progress: 0, error: null, uploadId: null, extract: null })
    void start({ ...item, state: 'uploading', error: null, uploadId: null })
  }

  function readyIds() {
    return items.filter((item) => item.state === 'ready' && item.uploadId !== null).map((item) => item.uploadId)
  }

  /** 提交门禁：上传中或失败时不允许发送，并给出可行动原因。 */
  function gate() {
    const uploading = items.filter((item) => item.state === 'uploading').length
    if (uploading > 0) return { disabled: true, reason: `正在处理附件 ${items.length - uploading + 1}/${items.length}` }
    const failed = items.find((item) => item.state === 'failed')
    if (failed !== undefined) {
      const detail = failed.error?.message ?? '处理失败'
      // 不可重试的失败（超限、模型不支持图片）重试也不会改变结果，别给假建议。
      const advice = failed.retryable === false ? '请移除' : '请重试或移除'
      return { disabled: true, reason: `附件「${failed.name}」${detail}，${advice}` }
    }
    if (items.length > 0 && readyIds().length === 0) return { disabled: true, reason: '附件尚未就绪' }
    return { disabled: false, reason: null }
  }

  /** 等待所有上传收尾（成功或失败）；没有进行中的条目时立即兑现。 */
  function whenSettled() {
    if (!items.some((item) => item.state === 'uploading')) return Promise.resolve()
    return new Promise((resolve) => {
      const unsubscribe = subscribe(() => {
        if (items.some((item) => item.state === 'uploading')) return
        unsubscribe()
        resolve()
      })
    })
  }

  /** 提交被接受后清空 rail；已 bound 的附件在历史里由条目渲染。 */
  function clear() {
    items = []
    emit()
  }

  function reset() {
    for (const item of items) {
      if (item.xhr !== null && item.state === 'uploading') {
        try {
          item.xhr.abort()
        } catch {
          // 忽略。
        }
      }
    }
    items = []
    emit()
  }

  return { add, remove, retry, readyIds, gate, whenSettled, clear, reset, snapshot, subscribe }
}

function normalize(error) {
  if (error instanceof ClientError) return error
  if (error !== null && typeof error === 'object' && typeof error.code === 'string') {
    return new ClientError(error.code, String(error.message ?? error.code))
  }
  return new ClientError('NETWORK_UNAVAILABLE', '上传失败，请重试')
}

function guessKind(file) {
  const type = String(file.type ?? '').toLowerCase()
  if (IMAGE_TYPES.has(type)) return 'image'
  const name = String(file.name ?? '').toLowerCase()
  if (OFFICE_NAME.test(name)) return 'office'
  if (/\.(zip|tar|tgz|tar\.gz)$/.test(name)) return 'archive'
  return 'text'
}

function formatLimit(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}
