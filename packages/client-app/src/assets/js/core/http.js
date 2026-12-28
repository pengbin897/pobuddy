import { ClientError } from './errors.js'

/**
 * 端侧 HTTP 封装。
 *
 * 身份只走 `x-pobuddy-user`（M1 过渡，不是安全边界）；所有响应按
 * `{error: {code, message, retryable, detail}}` 归一，不向上层暴露响应原文。
 */
export function createApi(options = {}) {
  const baseUrl = options.baseUrl ?? '/app/api'
  const runtime = options.runtime ?? 'webui'
  const version = options.version ?? '0.1.0'
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const memberId = options.memberId ?? null

  async function send(path, requestOptions = {}) {
    const method = requestOptions.method ?? 'GET'
    const headers = {
      accept: 'application/json',
      'x-pobuddy-runtime': runtime,
      'x-pobuddy-client': `pobuddy-web/${version}`,
    }
    if (memberId !== null) headers['x-pobuddy-user'] = memberId
    if (requestOptions.body !== undefined) headers['content-type'] = 'application/json'

    let response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
        cache: 'no-store',
        credentials: 'same-origin',
        ...(requestOptions.signal === undefined ? {} : { signal: requestOptions.signal }),
      })
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.name === 'AbortError') throw error
      throw new ClientError('NETWORK_UNAVAILABLE', '请求控制面失败', { retryable: true })
    }

    const raw = await response.text().catch(() => '')
    let payload = null
    if (raw.length > 0) {
      try {
        payload = JSON.parse(raw)
      } catch {
        payload = null
      }
    }
    if (!response.ok) {
      const shape = payload !== null && typeof payload === 'object' ? payload.error : null
      const retryAfter = Number(response.headers.get('retry-after'))
      throw new ClientError(
        shape !== null && typeof shape === 'object' && typeof shape.code === 'string' ? shape.code : 'HTTP_ERROR',
        shape !== null && typeof shape === 'object' ? String(shape.message ?? '') : `HTTP ${response.status}`,
        {
          status: response.status,
          retryable: shape !== null && typeof shape === 'object' && shape.retryable === true,
          detail: shape !== null && typeof shape === 'object' ? shape.detail : undefined,
          retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : null,
        },
      )
    }
    return { response, raw, payload }
  }

  async function request(path, requestOptions = {}) {
    return (await send(path, requestOptions)).payload
  }

  /** 预览返回 HTML 而不是 JSON：错误仍按统一 `{error}` 结构归一。 */
  async function requestText(path, requestOptions = {}) {
    return (await send(path, requestOptions)).raw
  }

  function query(params) {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue
      search.set(key, String(value))
    }
    const text = search.toString()
    return text.length === 0 ? '' : `?${text}`
  }

  return {
    memberId,
    meta: () => request('/meta'),
    models: () => request('/models'),
    connectors: (params = {}) => request(`/connectors${query(params)}`),
    disconnectConnector: (id) => request(`/connectors/${encodeURIComponent(id)}/disconnect`, { method: 'POST' }),
    experts: (params = {}) => request(`/experts${query(params)}`),
    expert: (id) => request(`/experts/${encodeURIComponent(id)}`),
    generateExpertDraft: (body) => request('/experts/draft', { method: 'POST', body }),
    createExpert: (body) => request('/experts', { method: 'POST', body }),
    updateExpert: (id, body) => request(`/experts/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    resources: (params = {}) => request(`/resources${query(params)}`),
    resource: (id, params = {}) => request(`/resources/${encodeURIComponent(id)}${query(params)}`),
    mountResource: (id, body) => request(`/resources/${encodeURIComponent(id)}/mount`, { method: 'POST', body }),
    unmountResource: (id, body) =>
      request(`/resources/${encodeURIComponent(id)}/unmount`, { method: 'POST', body }),
    listSessions: (params = {}) => request(`/sessions${query(params)}`),
    createSession: (body) => request('/sessions', { method: 'POST', body }),
    getSession: (id) => request(`/sessions/${encodeURIComponent(id)}`),
    entries: (id, params = {}) => request(`/sessions/${encodeURIComponent(id)}/entries${query(params)}`),
    archive: (id) => request(`/sessions/${encodeURIComponent(id)}/archive`, { method: 'POST' }),
    resume: (id) => request(`/sessions/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
    artifact: (id) => request(`/artifacts/${encodeURIComponent(id)}`),
    artifactPreview: (id) => requestText(`/artifacts/${encodeURIComponent(id)}/preview`),
    artifactTicket: (id) => request(`/artifacts/${encodeURIComponent(id)}/ticket`, { method: 'POST' }),
  }
}
