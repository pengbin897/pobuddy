/**
 * 模型目录控制器（设计 §2.4）。
 *
 * - 缓存只在内存，60s 内复用；并发刷新去重；
 * - 刷新失败保留 last-known-good 并标记 stale；
 * - “上次使用”只在本次运行内有效，登出/重启清空。
 */
export function createModelsController(options) {
  const api = options.api
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? 60_000
  const onChange = options.onChange ?? (() => undefined)

  let state = {
    items: [],
    default: null,
    note: null,
    status: 'idle',
    stale: false,
    error: null,
    updatedAt: 0,
  }
  let inflight = null
  let lastUsed = null
  const listeners = new Set()

  function snapshot() {
    return { ...state, lastUsed }
  }

  function emit() {
    const next = snapshot()
    onChange(next)
    for (const listener of [...listeners]) listener(next)
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  async function refresh(config = {}) {
    const force = config.force === true
    const age = now() - state.updatedAt
    if (!force && state.status === 'ready' && age < ttlMs) return snapshot()
    if (!force && state.status === 'empty' && age < ttlMs) return snapshot()
    if (inflight !== null) return inflight
    state = {
      ...state,
      status: state.items.length > 0 ? 'refreshing' : 'loading',
      error: null,
    }
    emit()
    inflight = api
      .models()
      .then((payload) => {
        const items = Array.isArray(payload?.models) ? payload.models : []
        state = {
          items,
          default: payload?.default ?? null,
          note: payload?.note ?? null,
          status: items.length === 0 ? 'empty' : 'ready',
          stale: false,
          error: null,
          updatedAt: now(),
        }
        return snapshot()
      })
      .catch((error) => {
        state = {
          ...state,
          status: state.items.length > 0 ? 'stale' : 'error',
          stale: state.items.length > 0,
          error,
        }
        throw error
      })
      .finally(() => {
        inflight = null
        emit()
      })
    return inflight
  }

  /** 默认选中：本次运行上次使用（仍可见）→ 服务端 default → 第一项。 */
  function pickDefault() {
    const byLastUsed = state.items.find((item) => item.id === lastUsed)
    if (byLastUsed !== undefined) return byLastUsed
    const byServer = state.items.find((item) => item.id === state.default)
    if (byServer !== undefined) return byServer
    return state.items[0] ?? null
  }

  function markUsed(modelId) {
    lastUsed = modelId
    emit()
  }

  function reset() {
    state = { items: [], default: null, note: null, status: 'idle', stale: false, error: null, updatedAt: 0 }
    lastUsed = null
    inflight = null
    emit()
  }

  return { refresh, snapshot, pickDefault, markUsed, reset, subscribe }
}

/** 模型按 provider 分组；组内按 displayName 排序，id 始终保留用于排障。 */
export function groupModels(models) {
  const groups = new Map()
  for (const model of models) {
    const provider = typeof model.provider === 'string' && model.provider.length > 0 ? model.provider : '未标注 Provider'
    const list = groups.get(provider) ?? []
    list.push(model)
    groups.set(provider, list)
  }
  return [...groups.entries()]
    .map(([provider, items]) => ({
      provider,
      models: [...items].sort((left, right) => String(left.displayName).localeCompare(String(right.displayName))),
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider))
}
