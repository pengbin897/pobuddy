import { AttachClient } from '../core/attach.js'
import { LAST_SESSION_KEY, writeStored } from '../core/config.js'
import { describeError, isAuthError, isModelError } from '../core/errors.js'
import { estimateTokens, formatTime, formatTokens, relativeTime, shortId } from '../core/format.js'
import { applyCommitEvent, buildItems, toolStatus } from '../core/projection.js'
import { badge, button, clear, el, errorBanner, infoBanner, spinner, statusDot } from '../ui/dom.js'

const CONNECTION_META = {
  connecting: { label: '连接中', tone: 'pending' },
  open: { label: '已连接', tone: 'ok' },
  reconnecting: { label: '重连中 · 只读', tone: 'warning' },
  closed: { label: '已断开 · 只读', tone: 'danger' },
}

const STATUS_LABEL = {
  running: '运行中',
  idle: '空闲',
  'read-only': '只读',
  archived: '已归档',
  paused: '已暂停',
}

const AUDIT_LABELS = { 'managed-strong': '强审计', 'local-weak': '弱证据' }
const PLACEMENT_LABELS = { 'in-process': '进程内', container: '容器', 'desktop-worker': '桌面执行端' }

export function createSessionDetailView(ctx, sessionId) {
  const state = {
    id: sessionId,
    loading: true,
    error: null,
    fatal: null,
    summary: null,
    document: null,
    entries: [],
    headSeq: 0,
    cursor: 0,
    hasMore: false,
    connection: 'closed',
    attachReadOnly: false,
    attachReadOnlyReason: null,
    role: null,
    pending: null,
    turnRunning: false,
    composerError: null,
    modelBanner: null,
    resyncNotice: null,
    draft: ctx.drafts.get(sessionId) ?? '',
    expanded: new Set(),
    atBottom: true,
    unread: 0,
    loadingEarlier: false,
  }
  let attach = null
  let destroyed = false
  let summaryTimer = null
  let turnTimer = null

  const headEl = el('header', { class: 'detail-head' })
  const bannersEl = el('div', { class: 'detail-banners' })
  const statusEl = el('div', { class: 'detail-status' })
  const usageEl = el('div', { class: 'detail-usage' })
  const entryList = el('div', { class: 'entry-list' })
  const earlierWrap = el('div', { class: 'load-earlier' })
  const entriesScroll = el('div', { class: 'entries-scroll', attrs: { tabindex: '0' } }, [earlierWrap, entryList])
  const jumpButton = el('button', {
    type: 'button',
    class: 'jump-latest is-hidden',
    onClick: () => {
      state.unread = 0
      state.atBottom = true
      entriesScroll.scrollTop = entriesScroll.scrollHeight
      updateJump()
    },
  }, '回到最新')

  const textarea = el('textarea', {
    class: 'composer-input',
    rows: 3,
    placeholder: '输入消息，Enter 提交，Shift+Enter 换行',
    attrs: { 'aria-label': '消息输入' },
    onInput: (event) => {
      state.draft = String(event.target.value ?? '')
      ctx.drafts.set(sessionId, state.draft)
      updateCounter()
      updateComposer()
    },
    onKeydown: (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
      event.preventDefault()
      void submit()
    },
  })
  const counter = el('span', { class: 'composer-counter' })
  const reasonEl = el('p', { class: 'composer-reason' })
  const pendingEl = el('p', { class: 'composer-pending', attrs: { role: 'status' } })
  const submitButton = button('发送', () => void submit(), { class: 'btn btn-primary' })
  const cancelButton = button('取消本轮', () => void cancelTurn(), { class: 'btn btn-danger btn-quiet' })
  const composer = el('form', {
    class: 'composer',
    onSubmit: (event) => {
      event.preventDefault()
      void submit()
    },
  }, [
    el('div', { class: 'composer-body' }, [textarea]),
    el('div', { class: 'composer-foot' }, [
      el('div', { class: 'composer-meta' }, [counter, reasonEl, pendingEl]),
      el('div', { class: 'composer-actions' }, [cancelButton, submitButton]),
    ]),
  ])
  const composerWrap = el('div', { class: 'composer-wrap' }, [composer])

  const root = el('section', { class: 'view detail-view' }, [
    headEl,
    bannersEl,
    statusEl,
    usageEl,
    el('div', { class: 'entries-wrap' }, [entriesScroll, jumpButton]),
    composerWrap,
  ])

  // ── 数据加载 ────────────────────────────────────────────────────────

  async function loadInitial() {
    state.loading = true
    renderAll()
    try {
      const [summary, page] = await Promise.all([
        ctx.api.getSession(sessionId),
        ctx.api.entries(sessionId, { limit: 100 }),
      ])
      if (destroyed) return
      state.summary = summary
      state.entries = Array.isArray(page.entries) ? page.entries : []
      state.headSeq = Number(page.headSeq ?? summary.headSeq ?? 0)
      state.cursor = state.headSeq
      state.hasMore = page.hasMore === true
      state.loading = false
      ctx.lastSession = sessionId
      writeStored(ctx.storage, LAST_SESSION_KEY, sessionId)
      renderAll()
      connect(state.cursor)
    } catch (error) {
      if (destroyed) return
      state.loading = false
      const described = describeError(error)
      if (isAuthError(described.code)) state.fatal = described
      else state.error = described
      renderAll()
    }
  }

  function connect(cursor) {
    if (destroyed) return
    if (attach !== null) {
      attach.stop()
      attach = null
    }
    const client = new AttachClient({
      url: ctx.attachUrl,
      sessionId,
      memberId: ctx.member.id,
      cursor: Math.max(0, Number(cursor ?? 0)),
      onState: (next) => {
        state.connection = next
        if (next === 'open') scheduleSummaryRefresh()
        renderChrome()
        updateComposer()
      },
      onWelcome: (frame) => {
        state.attachReadOnly = frame.readOnly === true
        state.attachReadOnlyReason = typeof frame.readOnlyReason === 'string' ? frame.readOnlyReason : null
        state.role = frame.role ?? null
        renderChrome()
        updateComposer()
      },
      onEvent: (event) => {
        const before = state.entries.length
        const next = applyCommitEvent(
          {
            id: sessionId,
            entries: state.entries,
            summary: state.summary,
            document: state.document,
            headSeq: state.headSeq,
            cursor: state.cursor,
          },
          event,
        )
        const changed = next !== null && next !== undefined
        if (!changed) return
        state.entries = next.entries
        state.summary = next.summary
        state.document = next.document
        state.headSeq = next.headSeq
        state.cursor = next.cursor
        if (next.entries.length > before && !isAtBottom()) state.unread += next.entries.length - before
        if (event.kind === 'entries' && Array.isArray(event.entries)) {
          for (const entry of event.entries) {
            if (entry.type === 'assistant.message' || entry.type === 'system.notice') {
              state.turnRunning = false
              if (state.pending?.phase === 'submitted') state.pending = null
            }
          }
        }
        renderChrome()
        renderEntries()
        updateComposer()
        scheduleSummaryRefresh()
      },
      onError: (error) => handleAttachError(error),
      onResync: () => {
        state.resyncNotice = '连接窗口已重置，正在重新拉取历史…'
        renderChrome()
        void reloadHistory()
      },
    })
    attach = client
    ctx.currentAttach = client
    state.connection = 'connecting'
    renderChrome()
    updateComposer()
    client.start()
  }

  async function reloadHistory() {
    try {
      const page = await ctx.api.entries(sessionId, { limit: 100 })
      if (destroyed) return
      state.entries = Array.isArray(page.entries) ? page.entries : []
      state.headSeq = Number(page.headSeq ?? state.headSeq)
      state.hasMore = page.hasMore === true
      state.resyncNotice = null
      renderChrome()
      renderEntries()
      await refreshSummary()
    } catch (error) {
      if (destroyed) return
      handleAttachError(error)
    }
  }

  function handleAttachError(error) {
    const described = describeError(error)
    if (isModelError(described.code)) state.modelBanner = described
    if (described.code === 'ADMIN_READ_ONLY' || described.code === 'GATEWAY_CONFIG_STALE') {
      state.attachReadOnly = true
      state.attachReadOnlyReason = described.title
    }
    if (described.code === 'ADMIN_READ_ONLY') ctx.noteGlobalReadOnly()
    if (state.pending?.phase === 'submitting' || state.pending?.phase === 'submitted') {
      state.pending = { phase: 'failed', error: described }
    }
    if (described.code === 'NETWORK_UNAVAILABLE') state.turnRunning = false
    if (isAuthError(described.code)) {
      state.fatal = described
    } else {
      state.composerError = described
    }
    renderChrome()
    updateComposer()
  }

  async function refreshSummary() {
    try {
      const summary = await ctx.api.getSession(sessionId)
      if (destroyed) return
      state.summary = summary
      renderChrome()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      const described = describeError(error)
      if (isAuthError(described.code)) {
        state.fatal = described
        renderChrome()
      }
    }
  }

  function scheduleSummaryRefresh() {
    if (summaryTimer !== null) clearTimeout(summaryTimer)
    summaryTimer = setTimeout(() => {
      summaryTimer = null
      void refreshSummary()
    }, 150)
  }

  async function loadEarlier() {
    const first = state.entries[0]
    if (first === undefined || state.loadingEarlier) return
    state.loadingEarlier = true
    renderEntries()
    const previousHeight = entriesScroll.scrollHeight
    const previousTop = entriesScroll.scrollTop
    try {
      const page = await ctx.api.entries(sessionId, { before: Number(first.seq), limit: 100 })
      if (destroyed) return
      const incoming = Array.isArray(page.entries) ? page.entries : []
      const seen = new Set(state.entries.map((entry) => String(entry.id)))
      state.entries = [...incoming.filter((entry) => !seen.has(String(entry.id))), ...state.entries].sort(
        (left, right) => Number(left.seq) - Number(right.seq),
      )
      state.hasMore = page.hasMore === true
      renderEntries()
      entriesScroll.scrollTop = previousTop + (entriesScroll.scrollHeight - previousHeight)
    } catch (error) {
      if (!destroyed) handleAttachError(error)
    } finally {
      state.loadingEarlier = false
      renderEntries()
    }
  }

  // ── 动作 ────────────────────────────────────────────────────────────

  function submitBlockedReason() {
    if (state.fatal !== null) return '会话不可用'
    if (state.loading) return '会话尚未加载'
    if (state.summary === null) return '会话尚未加载'
    if (state.summary.status === 'archived') return state.summary.readOnlyReason ?? '已归档，恢复后可继续'
    if (state.summary.status === 'closed') return '会话已关闭'
    if (state.summary.role === 'viewer' || ctx.member.role === 'viewer') return '当前账号为只读'
    if (ctx.meta.readOnly === true) return '服务端只读维护中'
    if (attach === null || state.connection !== 'open') return '连接中断，当前只读'
    if (state.attachReadOnly) return state.attachReadOnlyReason ?? '当前只读'
    if (state.pending?.phase === 'submitting') return '提交中…'
    if (state.turnRunning || state.summary.status === 'running') return '本轮执行中，完成后可继续'
    return null
  }

  async function submit() {
    const text = state.draft.trim()
    if (text.length === 0) return
    const reason = submitBlockedReason()
    if (reason !== null) {
      state.composerError = { title: '暂时不能提交', message: reason, action: null }
      updateComposer()
      return
    }
    if (attach === null) return
    state.pending = { phase: 'submitting', text }
    state.composerError = null
    updateComposer()
    try {
      await attach.submit(text)
      if (destroyed) return
      state.pending = { phase: 'submitted', text }
      state.turnRunning = true
      state.draft = ''
      ctx.drafts.delete(sessionId)
      updateComposer()
      renderChrome()
    } catch (error) {
      if (destroyed) return
      const described = describeError(error)
      state.pending = { phase: 'failed', error: described }
      if (isModelError(described.code)) state.modelBanner = described
      state.composerError = described
      updateComposer()
      renderChrome()
    }
  }

  async function cancelTurn() {
    if (attach === null) return
    if (!window.confirm('确认取消本轮执行？已完成的条目会保留。')) return
    attach.cancel()
    if (turnTimer !== null) clearTimeout(turnTimer)
    turnTimer = setTimeout(() => {
      turnTimer = null
      state.turnRunning = false
      void refreshSummary()
      renderChrome()
      updateComposer()
    }, 800)
  }

  async function archive() {
    if (!window.confirm('确认归档该会话？归档后只能查看，恢复后可继续。')) return
    try {
      const summary = await ctx.api.archive(sessionId)
      if (destroyed) return
      state.summary = summary
      state.pending = null
      ctx.sessions.invalidate(false)
      ctx.sessions.invalidate(true)
      reconnect()
      renderChrome()
      updateComposer()
    } catch (error) {
      if (!destroyed) {
        state.composerError = describeError(error)
        renderChrome()
        updateComposer()
      }
    }
  }

  async function resume() {
    try {
      const summary = await ctx.api.resume(sessionId)
      if (destroyed) return
      state.summary = summary
      state.modelBanner = null
      ctx.sessions.invalidate(false)
      ctx.sessions.invalidate(true)
      reconnect()
      renderChrome()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      const described = describeError(error)
      state.modelBanner = isModelError(described.code) ? described : state.modelBanner
      state.composerError = described
      renderChrome()
      updateComposer()
      void refreshSummary()
    }
  }

  function reconnect() {
    if (attach !== null) {
      attach.stop()
      attach = null
    }
    connect(state.summary?.headSeq ?? state.cursor)
  }

  // ── 渲染 ────────────────────────────────────────────────────────────

  function renderAll() {
    renderChrome()
    renderEntries()
    updateComposer()
  }

  function readOnlyInfo() {
    if (state.fatal !== null) return null
    if (state.loading) return null
    if (state.summary?.status === 'archived') return '已归档，恢复后可继续'
    if (state.summary?.status === 'closed') return '会话已关闭'
    if (state.summary?.role === 'viewer' || ctx.member.role === 'viewer') return '当前账号为只读'
    if (ctx.meta.readOnly === true) return '服务端只读维护中'
    if (state.summary?.readOnly) return state.summary.readOnlyReason ?? '当前只读'
    if (state.connection !== 'open') return '连接中断，当前只读'
    if (state.attachReadOnly) return state.attachReadOnlyReason ?? '当前只读'
    return null
  }

  function renderChrome() {
    const summary = state.summary
    const status = state.turnRunning ? 'running' : summary?.status ?? 'idle'
    const connection = CONNECTION_META[state.connection] ?? CONNECTION_META.closed
    const readOnly = readOnlyInfo()

    ctx.setHeader({ connection: state.connection, readOnlyReason: readOnly })

    clear(headEl)
    headEl.append(
      el('div', { class: 'detail-head-main' }, [
        button('返回列表', () => ctx.navigate({ name: 'list', sessionId: null }), { class: 'btn btn-quiet' }),
        el('div', { class: 'detail-title-block' }, [
          el('h1', {}, summary?.title ?? '未命名会话'),
          el('p', { class: 'detail-sub' }, [
            el('span', { class: 'mono' }, sessionId),
            summary?.modelId === undefined ? null : el('span', {}, ` · ${summary.modelId}`),
            summary?.provider === null || summary?.provider === undefined ? null : el('span', {}, ` · ${summary.provider}`),
          ]),
        ]),
      ]),
      el('div', { class: 'detail-head-actions' }, [
        badge(STATUS_LABEL[status] ?? status, status === 'running' ? 'running' : status === 'archived' ? 'muted' : status === 'read-only' ? 'warning' : 'ok'),
        summary === null ? null : button('刷新', () => void refreshSummary(), { class: 'btn btn-quiet' }),
        summary === null || summary.role === 'viewer'
          ? null
          : summary.status === 'archived'
            ? button('恢复会话', () => void resume(), { class: 'btn' })
            : button('归档', () => void archive(), { class: 'btn btn-quiet' }),
      ]),
    )

    clear(bannersEl)
    if (state.fatal !== null) {
      bannersEl.append(
        errorBanner(state.fatal, [button('返回列表', () => ctx.navigate({ name: 'list', sessionId: null }), { class: 'btn' })]),
      )
    }
    if (state.error !== null && state.fatal === null) {
      bannersEl.append(
        errorBanner(state.error, [button('重试', () => void loadInitial(), { class: 'btn' })]),
      )
    }
    if (readOnly !== null) {
      bannersEl.append(infoBanner(readOnly, 'warning'))
    }
    if (state.modelBanner !== null) {
      bannersEl.append(
        errorBanner(state.modelBanner, [
          button('以其他模型新建会话', () => ctx.navigate({ name: 'new', sessionId: null }), { class: 'btn' }),
        ]),
      )
    }
    if (state.resyncNotice !== null) {
      bannersEl.append(infoBanner(state.resyncNotice, 'info'))
    }

    clear(statusEl)
    statusEl.append(
      el('div', { class: 'status-item' }, [statusDot(connection.tone), connection.label]),
      el('div', { class: 'status-item' }, ['执行位置 ', PLACEMENT_LABELS[summary?.placement] ?? summary?.placement ?? '未知']),
      el('div', { class: 'status-item' }, ['审计 ', AUDIT_LABELS[summary?.auditTier] ?? summary?.auditTier ?? '未知']),
      el('div', { class: 'status-item mono' }, summary?.placementReason ?? 'M1 进程内执行'),
    )

    clear(usageEl)
    if (summary !== null) {
      usageEl.append(
        el('span', {}, `输入 ${formatTokens(summary.usage?.inputTokens)} tokens`),
        el('span', {}, `输出 ${formatTokens(summary.usage?.outputTokens)} tokens`),
        el('span', {}, `请求 ${summary.usage?.requests ?? 0} 次`),
        el('span', { class: 'muted' }, `更新于 ${relativeTime(summary.updatedAt)}`),
      )
    }
  }

  function renderEntries() {
    const atBottom = isAtBottom()
    const previousTop = entriesScroll.scrollTop
    clear(earlierWrap)
    if (state.hasMore) {
      earlierWrap.append(
        button(state.loadingEarlier ? '加载中…' : '加载更早', () => void loadEarlier(), {
          class: 'btn btn-quiet',
          disabled: state.loadingEarlier,
        }),
      )
    }

    clear(entryList)
    if (state.loading) {
      entryList.append(spinner('加载会话…'))
      return
    }
    if (state.entries.length === 0) {
      entryList.append(
        el('div', { class: 'empty-state' }, [
          el('p', { class: 'empty-title' }, '还没有消息'),
          el('p', { class: 'empty-detail' }, '在下方输入第一条指令开始；本版本工具执行与审批尚未启用。'),
        ]),
      )
      return
    }

    for (const item of buildItems(state.entries)) entryList.append(renderItem(item))
    if (atBottom) entriesScroll.scrollTop = entriesScroll.scrollHeight
    else entriesScroll.scrollTop = previousTop
    state.atBottom = isAtBottom()
    if (state.atBottom) state.unread = 0
    updateJump()
  }

  function renderItem(item) {
    if (item.kind === 'user') {
      return el('article', { class: 'msg msg-user' }, [
        el('header', { class: 'msg-head' }, [
          el('span', {}, item.source === 'system' ? '系统注入' : '你'),
          el('time', {}, formatTime(item.entry.at)),
        ]),
        el('div', { class: 'msg-text' }, item.text),
      ])
    }
    if (item.kind === 'assistant') {
      return el('article', { class: 'msg msg-assistant' }, [
        el('header', { class: 'msg-head' }, [
          el('span', {}, '助手'),
          typeof item.entry.data?.model === 'string' ? el('span', { class: 'mono' }, item.entry.data.model) : null,
          el('time', {}, formatTime(item.entry.at)),
        ]),
        el('div', { class: 'msg-text' }, item.text),
      ])
    }
    if (item.kind === 'tool') {
      const status = toolStatus(item.result)
      const summary = item.result === null ? '' : String(item.result.data?.summary ?? '')
      const expanded = state.expanded.has(String(item.entry.id))
      const body = []
      if (summary.length > 0) {
        body.push(
          el('pre', { class: `tool-summary mono${expanded ? ' is-expanded' : ''}` }, summary),
          el(
            'button',
            {
              type: 'button',
              class: 'link-button',
              onClick: () => {
                if (expanded) state.expanded.delete(String(item.entry.id))
                else state.expanded.add(String(item.entry.id))
                renderEntries()
              },
            },
            expanded ? '收起' : '展开全部',
          ),
        )
      } else {
        body.push(el('p', { class: 'muted small' }, '本版本只投影工具调用，不执行工具，因此没有结果。'))
      }
      return el('article', { class: 'tool-card' }, [
        el('header', { class: 'tool-head' }, [
          el('span', { class: 'mono tool-name' }, item.tool),
          badge(status.label, status.tone),
          el('span', { class: 'mono muted small' }, shortId(item.callId, 12)),
          el('time', { class: 'muted small' }, formatTime(item.entry.at)),
        ]),
        ...body,
      ])
    }
    if (item.kind === 'notice') {
      return el('div', { class: `notice ${item.level === 'warning' ? 'notice-warning' : 'notice-info'}` }, [
        el('span', {}, item.text),
        item.code === null ? null : el('span', { class: 'mono muted small' }, item.code),
      ])
    }
    if (item.kind === 'reset') {
      return el('div', { class: 'notice notice-info' }, `会话已重置${item.reason === null ? '' : `（${item.reason}）`}`)
    }
    if (item.kind === 'handoff') {
      return el('div', { class: 'notice notice-info' }, `会话移交：${item.from} → ${item.to}${item.summary.length === 0 ? '' : ` · ${item.summary}`}`)
    }
    return el('div', { class: 'notice notice-info' }, [
      el('span', {}, `未识别条目：${item.type}`),
      el('time', { class: 'muted small' }, formatTime(item.entry.at)),
    ])
  }

  function updateComposer() {
    if (textarea.value !== state.draft) textarea.value = state.draft
    const reason = submitBlockedReason()
    const submitting = state.pending?.phase === 'submitting'
    submitButton.disabled = reason !== null || state.draft.trim().length === 0 || submitting
    submitButton.textContent = submitting ? '提交中…' : '发送'
    const showCancel = (state.turnRunning || state.summary?.status === 'running') && state.fatal === null
    cancelButton.classList.toggle('is-hidden', !showCancel)
    reasonEl.textContent = reason ?? ''
    reasonEl.classList.toggle('is-hidden', reason === null || state.draft.trim().length === 0)
    if (state.pending?.phase === 'submitted') pendingEl.textContent = '已提交，等待回显…'
    else if (state.pending?.phase === 'failed') pendingEl.textContent = state.pending.error?.title ?? '提交失败'
    else pendingEl.textContent = ''
    if (state.composerError !== null && state.draft.trim().length > 0) {
      reasonEl.textContent = state.composerError.message ?? state.composerError.title ?? ''
      reasonEl.classList.remove('is-hidden')
    }
    updateCounter()
    renderComposerBanner()
  }

  function updateCounter() {
    const estimate = estimateTokens(state.draft)
    const limit = Number(ctx.meta.limits?.maxInputChars ?? 8000)
    const over = state.draft.length > limit
    counter.textContent = `${state.draft.length} 字符 · 约 ${formatTokens(estimate)} tokens${over ? ` · 超出上限 ${limit}` : ''}`
    counter.classList.toggle('is-warning', over)
  }

  function renderComposerBanner() {
    const previous = composerWrap.querySelector('.composer-banner')
    if (previous !== null) previous.remove()
    const error = state.composerError
    if (error === null) return
    const node = el('div', { class: 'composer-banner' }, [
      el('span', { class: 'banner-inline' }, [el('strong', {}, error.title ?? '出错'), error.message === undefined ? null : ` ${error.message}`]),
      button('关闭', () => {
        state.composerError = null
        updateComposer()
      }, { class: 'link-button' }),
    ])
    composerWrap.insertBefore(node, composer)
  }

  function updateJump() {
    const visible = !state.atBottom || state.unread > 0
    jumpButton.classList.toggle('is-hidden', !visible)
    jumpButton.textContent = state.unread > 0 ? `回到最新（${state.unread} 条未读）` : '回到最新'
  }

  function isAtBottom() {
    return entriesScroll.scrollHeight - entriesScroll.scrollTop - entriesScroll.clientHeight < 80
  }

  entriesScroll.addEventListener('scroll', () => {
    state.atBottom = isAtBottom()
    if (state.atBottom) {
      state.unread = 0
      updateJump()
    }
  })

  return {
    element: root,
    mount() {
      textarea.value = state.draft
      updateCounter()
      renderAll()
      void loadInitial()
    },
    destroy() {
      destroyed = true
      if (summaryTimer !== null) clearTimeout(summaryTimer)
      if (turnTimer !== null) clearTimeout(turnTimer)
      if (attach !== null) attach.stop()
      attach = null
      ctx.currentAttach = null
      ctx.setHeader({ connection: 'closed', readOnlyReason: null })
    },
  }
}
