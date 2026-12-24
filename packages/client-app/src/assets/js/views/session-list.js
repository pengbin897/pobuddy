import { describeError } from '../core/errors.js'
import { relativeTime, shortId } from '../core/format.js'
import { badge, button, clear, el, emptyState, errorBanner, spinner, statusDot } from '../ui/dom.js'

const STATUS_META = {
  running: { label: '运行中', tone: 'running' },
  idle: { label: '空闲', tone: 'ok' },
  'read-only': { label: '只读', tone: 'warning' },
  archived: { label: '已归档', tone: 'muted' },
  paused: { label: '已暂停', tone: 'warning' },
  waiting_worker: { label: '等待执行端', tone: 'warning' },
  waiting_approval: { label: '等待审批', tone: 'warning' },
}

const AUDIT_LABELS = { 'managed-strong': '强审计', 'local-weak': '弱证据' }
const PLACEMENT_LABELS = { 'in-process': '进程内', container: '容器', 'desktop-worker': '桌面执行端' }

export function createSessionListView(ctx) {
  let archived = false
  let query = ''
  let statusFilter = 'all'
  let unsubscribe = null

  const tabs = {
    mine: button('我的', () => switchTab(false), { class: 'tab is-active' }),
    archived: button('归档', () => switchTab(true), { class: 'tab' }),
  }
  const search = el('input', {
    type: 'search',
    class: 'input',
    placeholder: '搜索标题或模型 ID',
    attrs: { 'aria-label': '搜索会话' },
    onInput: (event) => {
      query = String(event.target.value ?? '').trim().toLowerCase()
      renderBody()
    },
  })
  const statusSelect = el(
    'select',
    {
      class: 'input select',
      attrs: { 'aria-label': '按状态筛选' },
      onChange: (event) => {
        statusFilter = String(event.target.value)
        renderBody()
      },
    },
    [
      el('option', { value: 'all' }, '全部状态'),
      el('option', { value: 'running' }, '运行中'),
      el('option', { value: 'idle' }, '空闲'),
      el('option', { value: 'read-only' }, '只读'),
    ],
  )
  const refreshButton = button('刷新', () => void load(true), { class: 'btn btn-quiet' })
  const body = el('div', { class: 'list-body' })
  const notice = el('div', { class: 'list-notice' })

  const refreshHeader = el('button', {
    type: 'button',
    class: 'icon-button',
    title: '刷新列表',
    attrs: { 'aria-label': '刷新列表' },
    onClick: () => void load(true),
  }, '刷新')

  const header = el('header', { class: 'view-head' }, [
    el('div', {}, [
      el('h1', {}, '会话'),
      el('p', { class: 'muted' }, '只显示服务端判定为本人可访问的会话；列表不合并本地缓存。'),
    ]),
    el('div', { class: 'view-head-actions' }, [
      refreshHeader,
      button('新建会话', () => ctx.navigate({ name: 'new', sessionId: null }), { class: 'btn btn-primary' }),
    ]),
  ])

  const tabList = el('div', { class: 'tabs', attrs: { role: 'tablist', 'aria-label': '会话分组' } }, [
    tabs.mine,
    tabs.archived,
  ])

  const toolbar = el('div', { class: 'toolbar' }, [search, statusSelect, refreshButton])

  const root = el('section', { class: 'view list-view' }, [header, tabList, toolbar, notice, body])

  function switchTab(next) {
    if (archived === next) return
    archived = next
    tabs.mine.classList.toggle('is-active', !archived)
    tabs.archived.classList.toggle('is-active', archived)
    tabs.mine.setAttribute('aria-selected', String(!archived))
    tabs.archived.setAttribute('aria-selected', String(archived))
    void load(false)
  }

  async function load(force) {
    try {
      await ctx.sessions.load(archived, { force: force === true })
    } catch (error) {
      // 错误已进入快照，由 renderBody 呈现。
      void error
    }
  }

  function visibleItems(snapshot) {
    const items = Array.isArray(snapshot.items) ? snapshot.items : []
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (query.length === 0) return true
      const haystack = `${item.title ?? ''} ${item.modelId ?? ''} ${item.provider ?? ''}`.toLowerCase()
      return haystack.includes(query)
    })
  }

  function renderItem(item) {
    const meta = STATUS_META[item.status] ?? { label: String(item.status), tone: 'neutral' }
    return el(
      'button',
      {
        type: 'button',
        class: 'session-item',
        onClick: () => ctx.openSession(item.id),
        attrs: { 'aria-label': `打开会话 ${item.title ?? shortId(item.id)}` },
      },
      [
        el('span', { class: 'session-main' }, [
          el('span', { class: 'session-title' }, item.title ?? '未命名会话'),
          el('span', { class: 'session-sub' }, [
            el('span', { class: 'mono' }, item.modelId ?? '未知模型'),
            item.provider === null || item.provider === undefined ? null : el('span', {}, ` · ${item.provider}`),
            el('span', {}, ` · ${PLACEMENT_LABELS[item.placement] ?? item.placement ?? '未知位置'}`),
          ]),
        ]),
        el('span', { class: 'session-side' }, [
          el('span', { class: 'status-line' }, [statusDot(meta.tone), meta.label]),
          badge(AUDIT_LABELS[item.auditTier] ?? item.auditTier ?? '未知审计', item.auditTier === 'local-weak' ? 'warning' : 'ok'),
          el('span', { class: 'session-time' }, relativeTime(item.updatedAt)),
        ]),
      ],
    )
  }

  function renderBody() {
    const snapshot = ctx.sessions.snapshot(archived)
    clear(body)
    clear(notice)

    if (snapshot.status === 'loading' && snapshot.items.length === 0) {
      body.append(spinner('加载会话…'))
      return
    }
    if (snapshot.status === 'error' && snapshot.items.length === 0) {
      const described = describeError(snapshot.error)
      body.append(
        errorBanner(described, [
          button('重试', () => void load(true), { class: 'btn btn-primary' }),
        ]),
      )
      return
    }
    if (snapshot.status === 'stale' || snapshot.status === 'refreshing') {
      notice.append(
        el('p', { class: 'muted small' }, snapshot.status === 'stale' ? '列表可能过期：最近一次刷新失败。' : '正在刷新…'),
      )
    }

    const items = visibleItems(snapshot)
    if (items.length === 0) {
      if (snapshot.items.length === 0) {
        body.append(
          archived
            ? emptyState('暂无归档会话', '归档后的会话会出现在这里，仅可只读查看。')
            : emptyState(
                '还没有会话',
                '选择模型新建会话开始；本版本工具执行与审批尚未启用。',
                button('新建会话', () => ctx.navigate({ name: 'new', sessionId: null }), { class: 'btn btn-primary' }),
              ),
        )
      } else {
        body.append(emptyState('没有匹配的会话', '调整搜索或状态筛选后重试。'))
      }
      return
    }

    const list = el('div', { class: 'session-list', attrs: { role: 'list' } })
    for (const item of items) list.append(renderItem(item))
    body.append(list)

    if (snapshot.nextCursor !== null) {
      body.append(
        el('div', { class: 'list-more' }, [
          button(snapshot.status === 'loadingMore' ? '加载中…' : '加载更多', () => void loadMore(), {
            class: 'btn btn-quiet',
            disabled: snapshot.status === 'loadingMore',
          }),
        ]),
      )
    }
  }

  async function loadMore() {
    try {
      await ctx.sessions.loadMore(archived)
    } catch {
      // 快照里带错误状态。
    }
  }

  return {
    element: root,
    mount() {
      tabs.mine.setAttribute('aria-selected', String(!archived))
      tabs.archived.setAttribute('aria-selected', String(archived))
      unsubscribe = ctx.sessions.subscribe((changedArchived) => {
        if (changedArchived === archived) renderBody()
      })
      renderBody()
      void load(true)
    },
    destroy() {
      if (unsubscribe !== null) unsubscribe()
      unsubscribe = null
    },
  }
}
