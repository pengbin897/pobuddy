/** 工作区控制器：列表、创建、改名、删除；所有结果以服务端为准。 */
export function createWorkspacesController(options) {
  const api = options.api
  const onChange = options.onChange ?? (() => undefined)
  let items = []
  let status = 'idle'
  let error = null
  let inflight = null
  const listeners = new Set()

  function snapshot() {
    return { items, status, error }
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

  function replace(workspace) {
    const index = items.findIndex((item) => item.id === workspace.id)
    if (index < 0) items = [...items, workspace]
    else items = items.map((item) => (item.id === workspace.id ? workspace : item))
    status = 'ready'
    error = null
    emit()
  }

  async function load(config = {}) {
    if (inflight !== null && config.force !== true) return inflight
    status = items.length > 0 ? 'refreshing' : 'loading'
    error = null
    emit()
    inflight = api
      .workspaces()
      .then((payload) => {
        items = Array.isArray(payload?.workspaces) ? payload.workspaces : []
        status = 'ready'
        error = null
        return items
      })
      .catch((failure) => {
        status = items.length > 0 ? 'stale' : 'error'
        error = failure
        throw failure
      })
      .finally(() => {
        inflight = null
        emit()
      })
    return inflight
  }

  async function create(name) {
    const workspace = await api.createWorkspace(name === undefined || name.length === 0 ? {} : { name })
    replace(workspace)
    return workspace
  }

  async function rename(id, name) {
    const workspace = await api.renameWorkspace(id, { name })
    replace(workspace)
    return workspace
  }

  async function remove(id) {
    await api.deleteWorkspace(id)
    items = items.filter((item) => item.id !== id)
    emit()
  }

  function byId(id) {
    return items.find((item) => item.id === id) ?? null
  }

  function nameOf(id) {
    return byId(id)?.name ?? null
  }

  function reset() {
    items = []
    status = 'idle'
    error = null
    inflight = null
    emit()
  }

  return { load, create, rename, remove, byId, nameOf, snapshot, subscribe, reset }
}
