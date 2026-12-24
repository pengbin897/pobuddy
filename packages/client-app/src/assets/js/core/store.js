/** 极简可观察状态容器：视图订阅，端侧不引入框架。 */
export function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    get() {
      return state
    },
    set(patch) {
      state = typeof patch === 'function' ? patch(state) : { ...state, ...patch }
      for (const listener of [...listeners]) listener(state)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export function emptyPage() {
  return { items: [], nextCursor: null, status: 'idle', error: null }
}

/**
 * 会话列表控制器：我的 / 归档各自维护游标分页。
 * 列表以服务端结果为准，不做本地合并推测。
 */
export function createSessionsController(options) {
  const api = options.api
  const onChange = options.onChange ?? (() => undefined)
  const pages = { false: emptyPage(), true: emptyPage() }
  const inflight = { false: null, true: null }
  const listeners = new Set()

  function snapshot(archived) {
    return pages[archived ? 'true' : 'false']
  }

  function emit(archived) {
    const next = snapshot(archived)
    onChange(Boolean(archived), next)
    for (const listener of [...listeners]) listener(Boolean(archived), next)
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  async function load(archived, config = {}) {
    const key = archived ? 'true' : 'false'
    const current = pages[key]
    if (config.force !== true && current.status === 'ready') return current
    if (inflight[key] !== null) return inflight[key]
    pages[key] = {
      ...current,
      status: current.items.length > 0 ? 'refreshing' : 'loading',
      error: null,
    }
    emit(archived)
    inflight[key] = api
      .listSessions({ archived: archived ? 1 : 0, limit: 50 })
      .then((payload) => {
        pages[key] = {
          items: Array.isArray(payload?.sessions) ? payload.sessions : [],
          nextCursor: payload?.nextCursor ?? null,
          status: 'ready',
          error: null,
        }
        return pages[key]
      })
      .catch((error) => {
        pages[key] = {
          ...pages[key],
          status: pages[key].items.length > 0 ? 'stale' : 'error',
          error,
        }
        throw error
      })
      .finally(() => {
        inflight[key] = null
        emit(archived)
      })
    return inflight[key]
  }

  async function loadMore(archived) {
    const key = archived ? 'true' : 'false'
    const current = pages[key]
    if (current.nextCursor === null || inflight[key] !== null) return current
    pages[key] = { ...current, status: 'loadingMore', error: null }
    emit(archived)
    inflight[key] = api
      .listSessions({ archived: archived ? 1 : 0, limit: 50, cursor: current.nextCursor })
      .then((payload) => {
        const seen = new Set(current.items.map((item) => item.id))
        const extra = (Array.isArray(payload?.sessions) ? payload.sessions : []).filter((item) => !seen.has(item.id))
        pages[key] = {
          items: [...current.items, ...extra],
          nextCursor: payload?.nextCursor ?? null,
          status: 'ready',
          error: null,
        }
        return pages[key]
      })
      .catch((error) => {
        pages[key] = { ...pages[key], status: 'stale', error }
        throw error
      })
      .finally(() => {
        inflight[key] = null
        emit(archived)
      })
    return inflight[key]
  }

  function invalidate(archived) {
    const key = archived ? 'true' : 'false'
    pages[key] = { ...pages[key], status: 'idle' }
  }

  function reset() {
    pages.false = emptyPage()
    pages.true = emptyPage()
    inflight.false = null
    inflight.true = null
  }

  return { load, loadMore, invalidate, reset, snapshot, subscribe }
}
