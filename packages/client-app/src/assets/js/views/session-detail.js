import { AttachClient } from '../core/attach.js'
import { LAST_SESSION_KEY, writeStored } from '../core/config.js'
import { describeError, isAuthError, isModelError } from '../core/errors.js'
import { formatTime, formatTokens, relativeTime } from '../core/format.js'
import { applyCommitEvent, buildItems, endsTurn, thinkingLabel, toolStatus } from '../core/projection.js'
import { createComposer } from '../ui/composer.js'
import { button, el, spinner, statusDot } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { confirmAction } from '../ui/menu.js'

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
    collapsed: new Set(),
    drawerOpen: false,
    atBottom: true,
    unread: 0,
    loadingEarlier: false,
  }
  let attach = null
  let destroyed = false
  let summaryTimer = null
  let turnTimer = null
  let copiedTimer = null

  const bannersEl = el('div', { class: 'detail-banners' })
  const earlierWrap = el('div', { class: 'thread-earlier' })
  const entryList = el('div', { class: 'thread-items' })
  const thread = el('div', { class: 'thread' }, [earlierWrap, entryList])
  const entriesScroll = el('div', { class: 'detail-scroll', attrs: { tabindex: '0' } }, [thread])
  const jumpButton = el('button', {
    type: 'button',
    class: 'jump is-hidden',
    onClick: () => {
      state.unread = 0
      state.atBottom = true
      entriesScroll.scrollTop = entriesScroll.scrollHeight
      updateJump()
    },
  })
  const drawer = el('aside', { class: 'drawer is-hidden' })

  const pendingEl = el('div', { class: 'composer-alert is-hidden', attrs: { role: 'status' } })

  const composer = createComposer({
    placeholder: '给 警伴 发送消息，Enter 发送',
    value: state.draft,
    maxChars: ctx.meta.limits?.maxInputChars,
    canSubmit: () => {
      const reason = submitBlockedReason()
      return { disabled: reason !== null, reason }
    },
    onSubmit: (text) => submit(text),
    onCancel: () => void cancelTurn(),
    onDraftChange: (text) => {
      state.draft = text
      if (text.length === 0) ctx.drafts.delete(sessionId)
      else ctx.drafts.set(sessionId, text)
    },
  })

  const composerWrap = el('div', { class: 'detail-foot' }, [
    pendingEl,
    el('div', { class: 'detail-composer' }, [composer.element]),
  ])

  const root = el('section', { class: 'detail' }, [
    bannersEl,
    el('div', { class: 'detail-body' }, [
      el('div', { class: 'detail-main' }, [entriesScroll, jumpButton, composerWrap]),
      drawer,
    ]),
  ])

  // ── 数据加载 ────────────────────────────────────────────────────────

  async function loadInitial() {
    state.loading = true
    renderBanners()
    renderEntries()
    updateComposer()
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
      state.turnRunning =
        summary.status === 'running' && !endsTurn(state.entries[state.entries.length - 1])
      state.loading = false
      ctx.lastSession = sessionId
      writeStored(ctx.storage, LAST_SESSION_KEY, sessionId)
      renderChrome()
      renderEntries()
      updateComposer()
      connect(state.cursor)
      maybeSubmitPending()
    } catch (error) {
      if (destroyed) return
      state.loading = false
      const described = describeError(error)
      if (isAuthError(described.code)) state.fatal = described
      else state.error = described
      renderBanners()
      renderEntries()
      updateComposer()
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
        if (next === 'open') {
          scheduleSummaryRefresh()
          maybeSubmitPending()
        }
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
        if (next === null || next === undefined) return
        state.entries = next.entries
        state.summary = next.summary
        state.document = next.document
        state.headSeq = next.headSeq
        state.cursor = next.cursor
        if (next.entries.length > before && !isAtBottom()) state.unread += next.entries.length - before
        if (event.kind === 'entries' && Array.isArray(event.entries)) {
          for (const entry of event.entries) {
            if (entry.type === 'assistant.message' || entry.type === 'system.notice') {
              if (state.pending?.phase === 'submitted') state.pending = null
            }
            if (!endsTurn(entry)) continue
            const wasRunning = state.turnRunning
            state.turnRunning = false
            if (wasRunning) {
              ctx.notifyTurnDone()
              ctx.refreshSessions()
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
        renderBanners()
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
      renderBanners()
      renderEntries()
      await refreshSummary()
    } catch (error) {
      if (!destroyed) handleAttachError(error)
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
    if (described.code === 'NETWORK_UNAVAILABLE') {
      state.turnRunning = false
      renderEntries()
    }
    if (isAuthError(described.code)) state.fatal = described
    else state.composerError = described
    renderBanners()
    updateComposer()
  }

  async function refreshSummary() {
    try {
      const summary = await ctx.api.getSession(sessionId)
      if (destroyed) return
      state.summary = summary
      if (state.turnRunning && state.pending === null && summary.status !== 'running') {
        // 服务端已结算但收尾条目没到（例如重同步丢窗）：收敛过渡态，避免“思考中”悬挂。
        state.turnRunning = false
        renderEntries()
      }
      renderChrome()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      const described = describeError(error)
      if (isAuthError(described.code)) {
        state.fatal = described
        renderBanners()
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

  async function submit(text, options = {}) {
    const mode = options.mode ?? 'composer'
    const reason = submitBlockedReason()
    if (reason !== null) {
      state.composerError = { title: '暂时不能提交', message: reason, action: null }
      renderBanners()
      updateComposer()
      return false
    }
    if (attach === null) return false
    state.pending = { phase: 'submitting', text }
    state.composerError = null
    renderBanners()
    updateComposer()
    try {
      await attach.submit(text)
      if (destroyed) return false
      state.pending = { phase: 'submitted', text }
      state.turnRunning = true
      if (mode === 'composer') {
        if (composer.getValue().trim() === text) composer.setValue('')
        state.draft = ''
        ctx.drafts.delete(sessionId)
      }
      ctx.refreshSessions()
      renderChrome()
      renderEntries()
      updateComposer()
      if (mode === 'resend') scrollToLatest()
      return true
    } catch (error) {
      if (destroyed) return false
      const described = describeError(error)
      state.pending = { phase: 'failed', error: described }
      if (isModelError(described.code)) state.modelBanner = described
      state.composerError = described
      renderBanners()
      updateComposer()
      return false
    }
  }

  /** 重发：以历史消息原文追加一轮；不清空当前草稿，成功后滚到最新。 */
  function resend(text) {
    void submit(text, { mode: 'resend' })
  }

  function maybeSubmitPending() {
    const pending = ctx.pendingSubmit
    if (pending === null || pending === undefined) return
    if (pending.sessionId !== sessionId) return
    if (state.loading || state.connection !== 'open') return
    ctx.pendingSubmit = null
    state.draft = pending.text
    ctx.drafts.set(sessionId, pending.text)
    composer.setValue(pending.text)
    updateComposer()
    void submit(pending.text)
  }

  function cancelTurn() {
    if (attach === null) return
    confirmAction({
      title: '取消本轮执行',
      message: '已完成的条目会保留，未完成的部分不再继续。',
      confirmText: '取消执行',
      danger: true,
      onConfirm: () => {
        attach?.cancel()
        if (turnTimer !== null) clearTimeout(turnTimer)
        turnTimer = setTimeout(() => {
          turnTimer = null
          state.turnRunning = false
          void refreshSummary()
          renderChrome()
          renderEntries()
          updateComposer()
        }, 800)
      },
    })
  }

  function archive() {
    confirmAction({
      title: '归档会话',
      message: '归档后只能查看，恢复后才能继续对话。',
      confirmText: '归档',
      danger: true,
      onConfirm: () => void runArchive(),
    })
  }

  async function runArchive() {
    try {
      const summary = await ctx.api.archive(sessionId)
      if (destroyed) return
      state.summary = summary
      state.pending = null
      state.turnRunning = false
      ctx.sessions.invalidate(false)
      ctx.sessions.invalidate(true)
      ctx.refreshSessions()
      reconnect()
      renderChrome()
      renderEntries()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      state.composerError = describeError(error)
      renderBanners()
      updateComposer()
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
      ctx.refreshSessions()
      reconnect()
      renderChrome()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      const described = describeError(error)
      state.modelBanner = isModelError(described.code) ? described : state.modelBanner
      state.composerError = described
      renderBanners()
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
    ctx.setHeader({ connection: state.connection, readOnlyReason: readOnlyInfo(), title: summary?.title ?? '会话' })
    renderBanners()
    renderDrawer()
  }

  function renderBanners() {
    bannersEl.replaceChildren()
    if (state.fatal !== null) {
      bannersEl.append(
        banner('danger', state.fatal.title ?? '会话不可用', state.fatal.message, [
          button('返回新建', () => ctx.navigate({ name: 'home', sessionId: null }), { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
    }
    if (state.error !== null && state.fatal === null) {
      bannersEl.append(
        banner('danger', state.error.title ?? '加载失败', state.error.message, [
          button('重试', () => void loadInitial(), { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
    }
    const readOnly = readOnlyInfo()
    if (readOnly !== null) bannersEl.append(banner('warning', '当前只读', readOnly))
    if (state.modelBanner !== null) {
      bannersEl.append(
        banner('danger', state.modelBanner.title ?? '模型不可用', state.modelBanner.message, [
          button('以其他模型新建', () => ctx.navigate({ name: 'home', sessionId: null }), { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
    }
    if (state.resyncNotice !== null) bannersEl.append(banner('info', '正在重新同步', state.resyncNotice))
    if (state.composerError !== null) {
      bannersEl.append(
        banner('danger', state.composerError.title ?? '操作失败', state.composerError.message, [
          button('关闭', () => {
            state.composerError = null
            renderBanners()
            updateComposer()
          }, { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
    }
  }

  function renderDrawer() {
    drawer.classList.toggle('is-hidden', !state.drawerOpen)
    drawer.replaceChildren()
    if (!state.drawerOpen) return
    const summary = state.summary
    const status = state.turnRunning ? 'running' : summary?.status ?? 'idle'
    const model = ctx.models.snapshot().items.find((item) => item.id === summary?.modelId)
    const context = Number(model?.contextWindow ?? 0)
    const used = Number(summary?.usage?.inputTokens ?? 0)
    const pct = context > 0 ? Math.min(100, Math.round((used / context) * 100)) : null

    drawer.append(
      el('header', { class: 'drawer-head' }, [
        el('h2', {}, '会话信息'),
        el(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: '关闭面板',
            attrs: { 'aria-label': '关闭会话信息' },
            onClick: () => toggleInfo(false),
          },
          icon('x', 16),
        ),
      ]),
      el('div', { class: 'drawer-block' }, [
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '状态'), el('span', { class: 'kv-value' }, STATUS_LABEL[status] ?? status)]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '模型'), el('span', { class: 'kv-value mono' }, summary?.modelId ?? '—')]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, 'Provider'), el('span', { class: 'kv-value' }, summary?.provider ?? '—')]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '执行位置'), el('span', { class: 'kv-value' }, PLACEMENT_LABELS[summary?.placement] ?? summary?.placement ?? '—')]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '审计等级'), el('span', { class: 'kv-value' }, AUDIT_LABELS[summary?.auditTier] ?? summary?.auditTier ?? '—')]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '会话 ID'), el('span', { class: 'kv-value mono break' }, sessionId)]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '更新时间'), el('span', { class: 'kv-value' }, relativeTime(summary?.updatedAt) || '—')]),
      ]),
      el('div', { class: 'drawer-block' }, [
        el('h3', { class: 'drawer-title' }, '用量'),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '输入 tokens'), el('span', { class: 'kv-value' }, formatTokens(summary?.usage?.inputTokens))]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '输出 tokens'), el('span', { class: 'kv-value' }, formatTokens(summary?.usage?.outputTokens))]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '请求次数'), el('span', { class: 'kv-value' }, String(summary?.usage?.requests ?? 0))]),
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, '上下文占用'),
          el('span', { class: 'kv-value' }, pct === null ? '未知' : `${pct}% · ${formatTokens(used)} / ${formatTokens(context)}`),
        ]),
        el('p', { class: 'drawer-note' }, '用量由服务端记账，端侧只展示不计算配额；模型在创建后不可修改。'),
      ]),
      el('div', { class: 'drawer-foot' }, [
        button('刷新', () => void refreshSummary(), { class: 'btn btn-quiet btn-sm' }),
        summary === null || summary.role === 'viewer'
          ? null
          : summary.status === 'archived'
            ? button('恢复会话', () => void resume(), { class: 'btn btn-primary btn-sm' })
            : button('归档会话', () => void archive(), { class: 'btn btn-danger btn-sm' }),
      ]),
    )
  }

  function toggleInfo(next) {
    state.drawerOpen = next === undefined ? !state.drawerOpen : next
    renderDrawer()
  }

  function renderEntries() {
    const atBottom = isAtBottom()
    const previousTop = entriesScroll.scrollTop
    earlierWrap.replaceChildren()
    if (state.hasMore) {
      earlierWrap.append(
        button(state.loadingEarlier ? '加载中…' : '加载更早的消息', () => void loadEarlier(), {
          class: 'btn btn-quiet btn-sm',
          disabled: state.loadingEarlier,
        }),
      )
    }

    entryList.replaceChildren()
    if (state.loading) {
      entryList.append(el('div', { class: 'thread-loading' }, [spinner('加载会话…')]))
      return
    }
    if (state.entries.length === 0 && !state.turnRunning) {
      entryList.append(
        el('div', { class: 'thread-empty' }, [
          brandMark(44),
          el('p', { class: 'thread-empty-title' }, '警伴'),
          el('p', { class: 'thread-empty-text' }, '还没有消息。在下方输入第一条指令开始。'),
        ]),
      )
      return
    }

    const items = buildItems(state.entries)
    const nodes = []
    let lastUserText = null
    let index = 0
    while (index < items.length) {
      const item = items[index]
      if (item.kind === 'tool') {
        const group = []
        while (index < items.length && items[index].kind === 'tool') {
          group.push(items[index])
          index += 1
        }
        nodes.push(renderAssistant(null, group))
        continue
      }
      index += 1
      if (item.kind === 'user') {
        if (item.source !== 'system') lastUserText = item.text
        nodes.push(
          el('article', { class: 'msg msg-user' }, [
            el('div', { class: 'bubble' }, item.text),
            item.source === 'system'
              ? el('span', { class: 'msg-tag' }, '系统注入')
              : el('div', { class: 'msg-user-actions' }, [resendButton(item.text)]),
          ]),
        )
        continue
      }
      if (item.kind === 'assistant') {
        const group = []
        while (index < items.length && items[index].kind === 'tool') {
          group.push(items[index])
          index += 1
        }
        nodes.push(renderAssistant(item, group))
        continue
      }
      if (item.kind === 'notice') {
        nodes.push(
          el('div', { class: `notice${item.level === 'warning' ? ' notice-warning' : ''}` }, [
            icon(item.level === 'warning' ? 'alert' : 'info', 13),
            el('span', {}, item.text),
            item.code === null ? null : el('span', { class: 'mono notice-code' }, item.code),
            item.retryable === true && lastUserText !== null ? noticeRetryButton(lastUserText) : null,
          ]),
        )
        continue
      }
      if (item.kind === 'reset') {
        nodes.push(divider(`会话已重置${item.reason === null ? '' : `（${item.reason}）`}`))
        continue
      }
      if (item.kind === 'handoff') {
        nodes.push(divider(`会话移交：${item.from} → ${item.to}${item.summary.length === 0 ? '' : ` · ${item.summary}`}`))
        continue
      }
      nodes.push(divider(`未识别条目：${item.type}`))
    }
    if (state.turnRunning) nodes.push(renderThinking(items))
    entryList.append(...nodes)

    if (atBottom) entriesScroll.scrollTop = entriesScroll.scrollHeight
    else entriesScroll.scrollTop = previousTop
    state.atBottom = isAtBottom()
    if (state.atBottom) state.unread = 0
    updateJump()
  }

  /** 等待输出时的过渡态：与 assistant 卡片同构，回合收尾后由真实条目替换。 */
  function renderThinking(items) {
    return el('article', { class: 'msg msg-assist msg-thinking' }, [
      el('div', { class: 'msg-avatar' }, brandMark(26)),
      el('div', { class: 'msg-body' }, [
        el('div', { class: 'msg-name' }, [el('span', {}, '警伴')]),
        el('div', { class: 'thinking-bubble' }, [
          el('span', { class: 'thinking-dots', attrs: { 'aria-hidden': 'true' } }, [el('span'), el('span'), el('span')]),
          el('span', { class: 'thinking-label' }, thinkingLabel(items)),
        ]),
      ]),
    ])
  }

  function resendButton(text) {
    return el(
      'button',
      {
        type: 'button',
        class: 'msg-action',
        title: '重发这条消息（以相同内容追加一轮）',
        attrs: { 'aria-label': '重发这条消息' },
        onClick: () => resend(text),
      },
      icon('refresh', 14),
    )
  }

  function noticeRetryButton(text) {
    return el(
      'button',
      {
        type: 'button',
        class: 'notice-action',
        title: '以相同内容重发上一条消息',
        onClick: () => resend(text),
      },
      [icon('refresh', 12), el('span', {}, '重发上一条')],
    )
  }

  function renderAssistant(item, tools) {
    const body = []
    const nameRow = el('div', { class: 'msg-name' }, [
      el('span', {}, '警伴'),
      item?.entry?.at === undefined ? null : el('time', { class: 'msg-time' }, formatTime(item.entry.at)),
    ])
    body.push(nameRow)
    if (tools.length > 0) body.push(renderSteps(tools))
    if (item !== null) {
      body.push(el('div', { class: 'msg-text' }, item.text))
      body.push(
        el('div', { class: 'msg-actions' }, [
          copyButton(item.text),
        ]),
      )
    }
    return el('article', { class: 'msg msg-assist' }, [
      el('div', { class: 'msg-avatar' }, brandMark(26)),
      el('div', { class: 'msg-body' }, body),
    ])
  }

  function renderSteps(tools) {
    const id = String(tools[0]?.entry?.id ?? tools[0]?.callId ?? '')
    const collapsed = state.collapsed.has(id)
    const head = el('button', {
      type: 'button',
      class: 'steps-head',
      attrs: { 'aria-expanded': String(!collapsed) },
      onClick: () => {
        if (collapsed) state.collapsed.delete(id)
        else state.collapsed.add(id)
        renderEntries()
      },
    }, [
      icon('sparkles', 13),
      el('span', {}, `执行过程 · ${tools.length} 步`),
      el('span', { class: 'steps-chevron' }, icon(collapsed ? 'chevronRight' : 'chevronDown', 13)),
    ])
    const node = el('div', { class: `steps${collapsed ? ' is-collapsed' : ''}` }, [head])
    if (!collapsed) {
      const list = el('div', { class: 'steps-body' })
      for (const tool of tools) {
        const status = toolStatus(tool.result)
        const detail = tool.result === null ? '' : String(tool.result.data?.summary ?? '')
        list.append(
          el('div', { class: 'step' }, [
            el('span', { class: `step-icon step-${status.tone}` }, status.tone === 'ok' ? icon('check', 11) : icon(status.tone === 'failed' ? 'x' : 'sparkles', 11)),
            el('div', { class: 'step-main' }, [
              el('div', { class: 'step-title' }, tool.tool),
              el('div', { class: 'step-detail' }, [el('span', {}, status.label), detail.length === 0 ? null : el('span', { class: 'mono' }, ` · ${detail}`)]),
            ]),
          ]),
        )
      }
      node.append(list)
    }
    return node
  }

  function copyButton(text) {
    const node = el(
      'button',
      {
        type: 'button',
        class: 'msg-action',
        title: '复制内容',
        attrs: { 'aria-label': '复制内容' },
        onClick: () => {
          const done = () => {
            node.replaceChildren(icon('check', 14))
            if (copiedTimer !== null) clearTimeout(copiedTimer)
            copiedTimer = setTimeout(() => {
              copiedTimer = null
              node.replaceChildren(icon('copy', 14))
            }, 1400)
          }
          const clipboard = globalThis.navigator?.clipboard
          if (clipboard?.writeText !== undefined) {
            clipboard.writeText(text).then(done).catch(() => undefined)
            return
          }
          const area = el('textarea', { class: 'sr-only' })
          area.value = text
          document.body.append(area)
          area.select()
          try {
            document.execCommand('copy')
            done()
          } finally {
            area.remove()
          }
        },
      },
      icon('copy', 14),
    )
    return node
  }

  function updateComposer() {
    composer.setPending(
      state.pending?.phase === 'submitted'
        ? '已提交，等待回显…'
        : state.pending?.phase === 'submitting'
          ? '提交中…'
          : state.pending?.phase === 'failed'
            ? state.pending.error?.title ?? '提交失败'
            : '',
    )
    composer.setCancelVisible((state.turnRunning || state.summary?.status === 'running') && state.fatal === null)
    const summary = state.summary
    const modelName = ctx.models.snapshot().items.find((item) => item.id === summary?.modelId)?.displayName
    composer.setModel(
      summary === null
        ? null
        : { label: modelName ?? summary.modelId ?? '未知模型', hint: summary.provider ?? '' },
    )
    const model = ctx.models.snapshot().items.find((item) => item.id === summary?.modelId)
    const context = Number(model?.contextWindow ?? 0)
    const used = Number(summary?.usage?.inputTokens ?? 0)
    composer.setUsage(
      summary === null || context <= 0
        ? null
        : {
            label: `${Math.min(100, Math.round((used / context) * 100))}%`,
            pct: Math.min(100, (used / context) * 100),
            title: `本会话输入 ${formatTokens(used)} tokens / 上下文窗口 ${formatTokens(context)}`,
          },
    )
    const connection = CONNECTION_META[state.connection] ?? CONNECTION_META.closed
    pendingEl.replaceChildren(
      statusDot(connection.tone),
      el('span', {}, connection.label),
    )
    pendingEl.classList.remove('is-hidden')
    composer.refresh()
  }

  function updateJump() {
    const visible = !state.atBottom || state.unread > 0
    jumpButton.classList.toggle('is-hidden', !visible)
    jumpButton.replaceChildren(
      icon('chevronDown', 14),
      el('span', {}, state.unread > 0 ? `${state.unread} 条新消息` : '回到最新'),
    )
  }

  function isAtBottom() {
    return entriesScroll.scrollHeight - entriesScroll.scrollTop - entriesScroll.clientHeight < 80
  }

  function scrollToLatest() {
    entriesScroll.scrollTop = entriesScroll.scrollHeight
    state.atBottom = true
    state.unread = 0
    updateJump()
  }

  entriesScroll.addEventListener('scroll', () => {
    state.atBottom = isAtBottom()
    if (state.atBottom) {
      state.unread = 0
      updateJump()
    }
  })

  function banner(tone, title, message, actions = []) {
    return el('div', { class: `banner banner-${tone}`, attrs: { role: tone === 'danger' ? 'alert' : 'status' } }, [
      el('div', { class: 'banner-text' }, [
        el('strong', {}, title),
        message === undefined || message === null ? null : el('span', {}, message),
      ]),
      actions.length === 0 ? null : el('div', { class: 'banner-actions' }, actions),
    ])
  }

  function divider(text) {
    return el('div', { class: 'thread-divider' }, [el('span', { class: 'line' }), el('span', {}, text), el('span', { class: 'line' })])
  }

  return {
    element: root,
    hasInfoPanel: true,
    toggleInfo,
    mount() {
      renderEntries()
      updateComposer()
      void loadInitial()
    },
    destroy() {
      destroyed = true
      if (summaryTimer !== null) clearTimeout(summaryTimer)
      if (turnTimer !== null) clearTimeout(turnTimer)
      if (copiedTimer !== null) clearTimeout(copiedTimer)
      if (attach !== null) attach.stop()
      attach = null
      ctx.currentAttach = null
      ctx.setHeader({ connection: 'closed', readOnlyReason: null })
    },
  }
}
