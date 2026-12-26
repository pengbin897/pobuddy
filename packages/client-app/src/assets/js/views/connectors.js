import { describeError } from '../core/errors.js'
import { badge, button, el, emptyState, errorBanner, spinner } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { confirmAction } from '../ui/menu.js'

/**
 * 连接器页（M6）。
 *
 * 只展示「已连接 + 已授权」的 MCP 连接器；未授权连接器由服务端直接过滤，
 * 端侧不缓存第三方凭证，只提供本人断开（立即生效）。
 */
const FILTERS = [
  { key: 'all', label: '全部连接器' },
  { key: 'connected', label: '已连接' },
]

const TRANSPORT_LABELS = { stdio: '本地进程', 'streamable-http': '远程服务' }

export function createConnectorsView(ctx) {
  let filter = 'all'
  let status = 'loading'
  let items = []
  let error = null
  let loadSeq = 0
  let disconnecting = new Set()

  const filterRow = el('div', { class: 'chips', attrs: { role: 'tablist', 'aria-label': '连接器筛选' } })
  const notice = el('div', { class: 'connector-notice' })
  const grid = el('div', { class: 'card-grid' })
  const refreshButton = button('刷新', () => void load(), { class: 'btn btn-quiet btn-sm' })

  const root = el('section', { class: 'page' }, [
    el('div', { class: 'page-inner' }, [
      el('header', { class: 'page-head' }, [
        el('div', { class: 'page-title-row' }, [el('h1', {}, '连接器'), badge('MCP', 'neutral')]),
        el('p', { class: 'page-desc' }, '连接外部系统与数据源，让警伴在授权范围内读取其中的文档、消息与数据'),
      ]),
      el('div', { class: 'page-toolbar' }, [filterRow, refreshButton]),
      notice,
      grid,
      el('p', { class: 'page-foot' }, '连接器由管理员配置并连接；断开后立即停止可用，端侧不保存第三方凭证。'),
    ]),
  ])

  function renderFilters() {
    filterRow.replaceChildren(
      ...FILTERS.map((item) =>
        el(
          'button',
          {
            type: 'button',
            class: `chip${item.key === filter ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(item.key === filter) },
            onClick: () => {
              if (filter === item.key) return
              filter = item.key
              status = 'loading'
              items = []
              renderFilters()
              renderBody()
              void load()
            },
          },
          item.label,
        ),
      ),
    )
  }

  function renderNotice() {
    notice.replaceChildren()
    if (error !== null) {
      notice.append(errorBanner(error, [button('重试', () => void load(), { class: 'btn btn-quiet btn-sm' })]))
      return
    }
    if (ctx.meta?.readOnly === true) {
      notice.append(
        el('div', { class: 'banner banner-warning', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [el('strong', {}, '服务端只读维护中'), el('span', {}, '连接器列表可查看，断开操作暂不可用。')]),
        ]),
      )
    }
  }

  function renderBody() {
    grid.replaceChildren()
    if (status === 'loading') {
      grid.append(spinner('正在加载连接器…'))
      return
    }
    if (items.length === 0) {
      grid.append(
        emptyState(
          '暂无可用连接器',
          '管理员在「连接器」板块完成连接并授权后，这里会出现可用的外部系统。',
        ),
      )
      return
    }
    for (const item of items) grid.append(connectorCard(item))
  }

  function connectorCard(item) {
    const tone = item.status === 'connected' ? 'ok' : item.status === 'error' ? 'warning' : 'muted'
    const label = item.status === 'connected' ? '已连接' : item.status === 'error' ? '连接异常' : '未连接'
    const tools = Array.isArray(item.tools) ? item.tools : []
    const busy = disconnecting.has(item.id)
    return el('article', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('span', { class: 'card-icon' }, icon('plug', 17)),
        el('span', { class: 'card-title' }, item.name),
        badge(label, tone),
      ]),
      el('p', { class: 'card-desc' }, `${TRANSPORT_LABELS[item.transport] ?? item.transport} · ${item.toolCount} 个工具`),
      tools.length === 0
        ? el('p', { class: 'muted small' }, '连接后展示可用工具')
        : el('p', { class: 'mono small' }, tools.slice(0, 6).map((tool) => tool.title ?? tool.name).join(' · ')),
      el('div', { class: 'card-foot' }, [
        el('span', { class: 'muted small' }, item.credentialSet ? '凭证由服务端托管' : '无需凭证'),
        button(
          busy ? '断开中…' : '断开',
          () => requestDisconnect(item),
          {
            class: 'btn btn-quiet btn-sm',
            disabled: busy || ctx.meta?.readOnly === true || ctx.member.role === 'viewer',
            attrs: { 'aria-label': `断开连接器 ${item.name}` },
          },
        ),
      ]),
    ])
  }

  function requestDisconnect(item) {
    if (disconnecting.has(item.id)) return
    confirmAction({
      title: `断开 ${item.name}`,
      message: '断开后本账号立即无法再使用该连接器的工具；重新授权需管理员操作。',
      confirmText: '断开',
      danger: true,
      onConfirm: () => void runDisconnect(item),
    })
  }

  async function runDisconnect(item) {
    disconnecting.add(item.id)
    error = null
    renderNotice()
    renderBody()
    try {
      await ctx.api.disconnectConnector(item.id)
      await load()
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    } finally {
      disconnecting.delete(item.id)
      renderBody()
    }
  }

  async function load() {
    const token = ++loadSeq
    status = items.length === 0 ? 'loading' : status
    renderBody()
    renderNotice()
    try {
      const payload = await ctx.api.connectors({ filter })
      if (token !== loadSeq) return
      items = Array.isArray(payload?.connectors) ? payload.connectors : []
      status = 'ready'
      error = null
    } catch (failure) {
      if (token !== loadSeq) return
      status = 'ready'
      error = describeError(failure)
    }
    renderNotice()
    renderBody()
  }

  return {
    element: root,
    mount() {
      renderFilters()
      void load()
    },
    destroy() {
      loadSeq += 1
    },
  }
}
