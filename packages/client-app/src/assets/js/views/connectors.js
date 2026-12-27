import { describeError } from '../core/errors.js'
import { button, el, emptyState, errorBanner, spinner } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { confirmAction } from '../ui/menu.js'
import { marketCard, openDetail, pageHead, segmented, toolTags } from '../ui/market.js'

/**
 * 连接器页（M6）。
 *
 * 只展示「已连接 + 已授权」的 MCP 连接器；未授权连接器由服务端直接过滤，
 * 端侧不缓存第三方凭证，只提供本人断开（立即生效）。
 * 版式与专家 / 技能页共用市场卡片；embedded 模式下由插件页内嵌，不再重复页面头。
 */
const FILTERS = [
  { key: 'all', label: '全部连接器' },
  { key: 'connected', label: '已连接' },
]

const TRANSPORT_LABELS = { stdio: '本地进程', 'streamable-http': '远程服务', sse: '远程服务' }

const STATUS = {
  connected: { label: '已连接', tone: 'ok', dot: 'is-ok' },
  error: { label: '连接异常', tone: 'warning', dot: 'is-warning' },
  unauthorized: { label: '未授权', tone: 'muted', dot: 'is-danger' },
  disconnected: { label: '未连接', tone: 'muted', dot: null },
}

export function createConnectorsView(ctx, options = {}) {
  const embedded = options.embedded === true
  const externalSearch = options.search
  let filter = 'all'
  let status = 'loading'
  let items = []
  let error = null
  let query = ''
  let loadSeq = 0
  let unsubscribeSearch = null
  const disconnecting = new Set()

  const filterSlot = el('div', { class: 'mk-toolbar-slot' })
  const notice = el('div', { class: 'page-notice' })
  const grid = el('div', { class: 'mk-grid' })
  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜索连接器或工具',
    attrs: { 'aria-label': '搜索连接器' },
    onInput: (event) => {
      query = String(event.target.value ?? '').trim().toLowerCase()
      renderBody()
    },
  })
  const refreshButton = button('刷新', () => void load(), { class: 'btn btn-quiet btn-sm' })

  const root = el('section', { class: embedded ? 'mk-page is-embedded' : 'mk-page' }, [
    el('div', { class: 'mk-inner' }, [
      embedded ? null : pageHead('连接外部系统与数据源，让 pobuddy 在授权范围内读取其中的文档、消息与数据'),
      el('div', { class: 'mk-toolbar' }, [
        filterSlot,
        el('div', { class: 'mk-toolbar-end' }, [
          embedded ? null : el('span', { class: 'search-box' }, [icon('search', 15), searchInput]),
          refreshButton,
        ]),
      ]),
      notice,
      grid,
      embedded
        ? null
        : el('p', { class: 'page-foot' }, '连接器由管理员配置并连接；断开后立即停止可用，端侧不保存第三方凭证。'),
    ]),
  ])

  function renderFilters() {
    filterSlot.replaceChildren(
      segmented(FILTERS, filter, (key) => {
        if (filter === key) return
        filter = key
        status = 'loading'
        items = []
        renderFilters()
        renderBody()
        void load()
      }, '连接器筛选'),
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

  function activeQuery() {
    return externalSearch === undefined ? query : externalSearch.getQuery()
  }

  function visibleItems() {
    const needle = activeQuery()
    if (needle.length === 0) return items
    return items.filter((item) => {
      const tools = (Array.isArray(item.tools) ? item.tools : []).map((tool) => `${tool.name} ${tool.title ?? ''}`)
      return `${item.name} ${item.transport ?? ''} ${tools.join(' ')}`.toLowerCase().includes(needle)
    })
  }

  function renderBody() {
    grid.replaceChildren()
    if (status === 'loading') {
      grid.append(spinner('正在加载连接器…'))
      return
    }
    const needle = activeQuery()
    const rows = visibleItems()
    if (rows.length === 0) {
      grid.append(
        emptyState(
          needle.length > 0 ? '没有匹配的连接器' : '暂无可用连接器',
          needle.length > 0
            ? '换一个关键词，或清理搜索条件。'
            : '管理员在「连接器」板块完成连接并授权后，这里会出现可用的外部系统。',
        ),
      )
      return
    }
    for (const item of rows) grid.append(connectorCard(item))
  }

  function connectorCard(item) {
    const meta = STATUS[item.status] ?? { label: item.status ?? '未知', tone: 'neutral', dot: null }
    const tools = Array.isArray(item.tools) ? item.tools : []
    const busy = disconnecting.has(item.id)
    const locked = ctx.meta?.readOnly === true || ctx.member?.role === 'viewer'
    return marketCard({
      iconName: 'plug',
      letter: item.name,
      title: item.name,
      badgeLabel: meta.label,
      badgeTone: meta.tone,
      description: `${TRANSPORT_LABELS[item.transport] ?? item.transport} · ${item.toolCount ?? tools.length} 个工具`,
      footLeft: [
        el('span', { class: `status-dot ${meta.dot ?? ''}`.trim(), attrs: { 'aria-hidden': 'true' } }),
        el('span', {}, item.credentialSet ? '凭证由服务端托管' : '无需凭证'),
      ],
      actions: [
        button(busy ? '断开中…' : '断开', () => requestDisconnect(item), {
          class: 'btn btn-quiet btn-sm',
          disabled: busy || locked || item.status === 'disconnected',
          title: locked ? '服务端只读或当前账号无写权限' : undefined,
          attrs: { 'aria-label': `断开连接器 ${item.name}` },
        }),
      ],
      onOpen: () => openConnectorDetail(item),
    })
  }

  function openConnectorDetail(item) {
    const meta = STATUS[item.status] ?? { label: item.status ?? '未知' }
    const tools = Array.isArray(item.tools) ? item.tools : []
    const locked = ctx.meta?.readOnly === true || ctx.member?.role === 'viewer'
    const detail = openDetail({
      title: item.name,
      subtitle: `${meta.label} · ${TRANSPORT_LABELS[item.transport] ?? item.transport}`,
      iconName: 'plug',
      letter: item.name,
      sections: [
        {
          label: `可用工具（${item.toolCount ?? tools.length}）`,
          node:
            tools.length === 0
              ? el('p', { class: 'mk-text' }, '连接后展示可用工具。')
              : el('div', { class: 'mk-section' }, [
                  toolTags(
                    tools.map((tool) => (tool.title ? `${tool.title} (${tool.name})` : tool.name)),
                    tools.length,
                  ),
                ]),
        },
        {
          label: '凭证与审计',
          text: item.credentialSet
            ? '凭证由服务端托管，端侧不落地；每次调用按服务端策略记录审计。'
            : '该连接器无需凭证；调用仍按服务端策略记录审计。',
        },
      ],
      actions: [
        button(disconnecting.has(item.id) ? '断开中…' : '断开连接', () => {
          requestDisconnect(item, () => detail.close())
        }, {
          class: 'btn btn-danger',
          disabled: disconnecting.has(item.id) || locked || item.status === 'disconnected',
          title: locked ? '服务端只读或当前账号无写权限' : undefined,
        }),
      ],
    })
  }

  function requestDisconnect(item, onDone) {
    if (disconnecting.has(item.id)) return
    confirmAction({
      title: `断开 ${item.name}`,
      message: '断开后本账号立即无法再使用该连接器的工具；重新授权需管理员操作。',
      confirmText: '断开',
      danger: true,
      onConfirm: () => void runDisconnect(item, onDone),
    })
  }

  async function runDisconnect(item, onDone) {
    disconnecting.add(item.id)
    error = null
    renderNotice()
    renderBody()
    try {
      await ctx.api.disconnectConnector(item.id)
      await load()
      onDone?.()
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
    count: () => items.length,
    mount() {
      if (externalSearch !== undefined) unsubscribeSearch = externalSearch.subscribe(() => renderBody())
      renderFilters()
      void load()
    },
    destroy() {
      loadSeq += 1
      if (unsubscribeSearch !== null) unsubscribeSearch()
      unsubscribeSearch = null
    },
  }
}
