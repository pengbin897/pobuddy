import { AttachClient } from '../core/attach.js'
import { LAST_SESSION_KEY, writeStored } from '../core/config.js'
import { describeError, isAuthError, isModelError } from '../core/errors.js'
import { formatTime, formatTokens, relativeTime } from '../core/format.js'
import { applyCommitEvent, applyStreamDelta, buildItems, endsTurn, streamFromSnapshot, thinkingLabel, toolStatus } from '../core/projection.js'
import { createUploadController } from '../core/uploads.js'
import { createArtifactCard } from '../ui/artifact.js'
import { createDropZone, createUserAttachmentCard } from '../ui/attachment.js'
import { createComposer } from '../ui/composer.js'
import { badge, button, copyToClipboard, el, spinner, statusDot } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { createMarkdownView } from '../ui/markdown.js'
import { confirmAction } from '../ui/menu.js'
import { confirmFullAccess, openPermissionMenu } from '../ui/permission.js'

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
    /** 未提交的实时输出：{ attemptId, text, reasoning, status: 'streaming' | 'settled' }。 */
    live: null,
    /** 实时输出开始时已提交的最大 seq；超过它的条目才是本次输出的结算。 */
    liveAfterSeq: 0,
    /** 服务端返回的权限模式菜单（含 allowed/denyReason）；懒加载一次。 */
    permissionModes: null,
    /** 附件上传就绪后才提交的队列（首页带附件创建会话时使用）。 */
    queuedSubmit: null,
  }
  let attach = null
  let destroyed = false
  let summaryTimer = null
  let turnTimer = null
  let copiedTimer = null
  let liveTimer = null
  let liveCancel = null
  let liveEls = null
  /** 已提交正文的 Markdown 视图缓存：key 为条目 id，值为 { text, element }。 */
  const markdownCache = new Map()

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

  const uploadLimits = ctx.meta?.features?.attachments === true ? ctx.meta?.limits?.upload ?? null : null
  const uploads =
    uploadLimits === null
      ? null
      : createUploadController({
          api: ctx.api,
          sessionId,
          // 会话模型创建后不再变化；模型列表晚到时按需再查，避免首次进入时误禁用。
          supportsVision: () => {
            const modelId = state.summary?.modelId
            if (typeof modelId !== 'string') return false
            const items = ctx.models?.snapshot?.().items ?? []
            return items.find((item) => item.id === modelId)?.supportsVision === true
          },
          maxPerMessage: uploadLimits.maxPerMessage,
          maxBytes: uploadLimits.maxFileBytes,
          imageMaxBytes: uploadLimits.imageMaxBytes,
        })

  const composer = createComposer({
    placeholder: '给 pobuddy 发送消息，Enter 发送',
    value: state.draft,
    maxChars: ctx.meta.limits?.maxInputChars,
    ...(uploads === null ? {} : { uploads }),
    canSubmit: () => {
      const reason = submitBlockedReason()
      return { disabled: reason !== null, reason }
    },
    onSubmit: (text, uploadIds) => submit(text, { uploadIds }),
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

  // 整页拖拽落在消息区：输入区内部由组合输入区自己接管，避免双重上传。
  const dropZone = createDropZone(entriesScroll, {
    enabled: () => uploads !== null && readOnlyInfo() === null,
    onFiles: (files) => composer.acceptFiles(files),
  })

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
      void adoptPendingUploads()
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
          flushQueuedSubmit()
        }
        renderChrome()
        updateComposer()
      },
      onWelcome: (frame) => {
        state.attachReadOnly = frame.readOnly === true
        state.attachReadOnlyReason = typeof frame.readOnlyReason === 'string' ? frame.readOnlyReason : null
        state.role = frame.role ?? null
        // 首屏/重连都以服务端快照为准：没有快照表示此刻没有未提交的输出。
        const snapshot = streamFromSnapshot(frame.stream)
        if (snapshot === null) {
          if (state.live !== null) {
            state.live = null
            liveEls = null
            renderEntries()
          }
        } else {
          // welcome 之后紧跟 backlog 重放：先让已提交条目落位再接入快照，
          // 否则历史 assistant 条目会被误判成这段输出的结算。
          queueMicrotask(() => {
            if (destroyed) return
            state.live = snapshot
            state.liveAfterSeq = maxEntrySeq()
            liveEls = null
            renderEntries()
          })
        }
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
              // 只按 seq 判断会把多步回合里迟到的上一步条目误当成结算：
              // assistant 条目要求对应 attempt 已结算，系统提示则直接终止本轮流式输出。
              const settlesLive =
                state.live !== null &&
                Number(entry.seq ?? 0) > state.liveAfterSeq &&
                (entry.type === 'system.notice' || state.live.status === 'settled')
              if (settlesLive) {
                state.live = null
                liveEls = null
              }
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
      onStream: (delta) => handleStream(delta),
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
    const uploadIds = Array.isArray(options.uploadIds) ? options.uploadIds : []
    const reason = submitBlockedReason()
    if (reason !== null) {
      state.composerError = { title: '暂时不能提交', message: reason, action: null }
      renderBanners()
      updateComposer()
      return false
    }
    if (attach === null) return false
    state.live = null
    liveEls = null
    state.pending = { phase: 'submitting', text }
    state.composerError = null
    renderBanners()
    updateComposer()
    try {
      await attach.submit(text, uploadIds)
      if (destroyed) return false
      // 提交成功后清空草稿 rail；附件引用已随条目落到历史。
      uploads?.clear()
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

  /**
   * 首页带附件创建会话的交接：文件在这里上传，文本在附件就绪后一次性提交。
   * 上传失败不静默发送——保留 rail 与草稿，让用户重试或移除。
   */
  async function adoptPendingUploads() {
    const pending = ctx.pendingUploads
    if (pending === null || pending === undefined || pending.sessionId !== sessionId) return
    ctx.pendingUploads = null
    if (uploads === null) {
      state.composerError = { title: '当前部署未启用附件', message: '文件未上传，请改用文本发送。', action: null }
      renderBanners()
      return
    }
    const text = typeof pending.text === 'string' ? pending.text : ''
    if (text.length > 0) {
      state.draft = text
      ctx.drafts.set(sessionId, text)
      composer.setValue(text)
    }
    const result = uploads.add(pending.files)
    if (result.reason !== null) {
      state.composerError = { title: '部分附件未加入', message: result.reason, action: null }
      renderBanners()
    }
    updateComposer()
    await uploads.whenSettled()
    if (destroyed || text.length === 0) return
    if (uploads.gate().disabled === true) {
      updateComposer()
      return
    }
    state.queuedSubmit = { text }
    flushQueuedSubmit()
  }

  function flushQueuedSubmit() {
    const queued = state.queuedSubmit
    if (queued === null) return
    if (state.loading || state.connection !== 'open') return
    state.queuedSubmit = null
    if (uploads !== null && uploads.gate().disabled === true) return
    void submit(queued.text, { uploadIds: uploads?.readyIds() ?? [] })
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
          // 取消后未提交的输出不再展示：服务端已放弃该 attempt。
          state.live = null
          liveEls = null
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

  // ── 权限模式（设计 §5.6） ────────────────────────────────────────────

  async function loadPermissionModes() {
    try {
      const payload = await ctx.api.permissions({ sessionId })
      if (destroyed) return
      if (Array.isArray(payload?.modes) && payload.modes.length > 0) {
        state.permissionModes = payload.modes
        updateComposer()
      }
    } catch {
      // 菜单退化为 meta 中的静态预设；切权仍由服务端裁决。
    }
  }

  function permissionModes() {
    if (Array.isArray(state.permissionModes) && state.permissionModes.length > 0) return state.permissionModes
    const fallback = Array.isArray(ctx.meta?.permissionModes) ? ctx.meta.permissionModes : []
    return fallback.map((mode) => ({ ...mode, allowed: true, denyReason: null }))
  }

  /** 只读、归档、断连时不提供切换入口；不是"隐藏失败"，而是本就不允许。 */
  function canSwitchPermission() {
    const summary = state.summary
    if (summary === null || state.fatal !== null) return false
    if (summary.role === 'viewer' || ctx.member.role === 'viewer') return false
    if (ctx.meta.readOnly === true) return false
    if (summary.status === 'archived' || summary.status === 'read-only' || summary.status === 'closed') return false
    return permissionModes().some((mode) => mode.id !== summary.permissionMode && mode.allowed !== false)
  }

  function openPermissionPicker(anchor) {
    const summary = state.summary
    if (summary === null) return
    openPermissionMenu(anchor, {
      modes: permissionModes(),
      current: summary.permissionMode ?? 'default',
      enforced: summary.permissionEnforced !== false,
      onSelect: (mode) => {
        void (async () => {
          if (mode.requiresConfirm === true) {
            const ok = await confirmFullAccess({ message: mode.riskNote ?? undefined })
            if (!ok) return
          }
          await changePermission(mode.id)
        })()
      },
    })
  }

  async function changePermission(mode) {
    if (state.summary === null || (state.summary.permissionMode ?? 'default') === mode) return
    try {
      const summary = await ctx.api.setPermission(sessionId, { mode, confirm: true })
      if (destroyed) return
      state.summary = summary
      state.composerError = null
      ctx.sessions.invalidate(false)
      ctx.sessions.invalidate(true)
      ctx.refreshSessions()
      renderChrome()
      updateComposer()
    } catch (error) {
      if (destroyed) return
      state.composerError = describeError(error)
      renderBanners()
      updateComposer()
    }
  }

  function maxEntrySeq() {
    let max = 0
    for (const entry of state.entries) max = Math.max(max, Number(entry.seq ?? 0))
    return max
  }

  // ── 实时流（未提交输出） ──────────────────────────────────────────────

  /** 增量只改本地缓冲与当前气泡的文本节点，不重建整条消息流。 */
  function handleStream(delta) {
    const previous = state.live
    const next = applyStreamDelta(previous, delta)
    state.live = next ?? null
    if (state.live === null) {
      if (previous !== null) {
        liveEls = null
        renderEntries()
      }
      return
    }
    if (previous === null || previous.attemptId !== state.live.attemptId) {
      if (liveTimer !== null) {
        clearTimeout(liveTimer)
        liveTimer = null
      }
      state.liveAfterSeq = maxEntrySeq()
      liveEls = null
      renderEntries()
      return
    }
    if (state.live.status === 'settled') scheduleLiveSettleClear()
    scheduleLiveUpdate()
  }

  /** 结算后等提交条目接管；条目迟迟不到（重同步丢窗）时兜底撤掉气泡。 */
  function scheduleLiveSettleClear() {
    if (liveTimer !== null) return
    liveTimer = setTimeout(() => {
      liveTimer = null
      if (state.live !== null && state.live.status === 'settled') {
        state.live = null
        liveEls = null
        renderEntries()
      }
    }, 8000)
  }

  function scheduleLiveUpdate() {
    if (liveCancel !== null) return
    const raf = globalThis.requestAnimationFrame
    if (typeof raf === 'function') {
      const id = raf(() => {
        liveCancel = null
        updateLiveDom()
      })
      liveCancel = () => globalThis.cancelAnimationFrame?.(id)
      return
    }
    const id = setTimeout(() => {
      liveCancel = null
      updateLiveDom()
    }, 60)
    liveCancel = () => clearTimeout(id)
  }

  function updateLiveDom() {
    const live = state.live
    if (live === null) return
    const els = liveEls
    // 思考内容后到时需要补节点；节点已被重建则走整表渲染。
    if (els === null || els.markdown.element.isConnected !== true || (live.reasoning.length > 0 && els.reasoning === null)) {
      renderEntries()
      return
    }
    const stick = isAtBottom()
    // Markdown 视图按块复用节点，只重建变化中的尾块，不重建整条消息流。
    els.markdown.update(live.text, { caret: live.text.length === 0 })
    if (els.reasoning !== null && els.reasoning.textContent !== live.reasoning) els.reasoning.textContent = live.reasoning
    if (els.reasoningCount !== null) els.reasoningCount.textContent = charCount(live.reasoning)
    if (els.tag !== null) els.tag.textContent = live.status === 'streaming' ? '正在输出…' : ''
    if (stick) entriesScroll.scrollTop = entriesScroll.scrollHeight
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

  /** 已挂载资源：只读展示，挂载/卸载入口在技能页，避免端侧出现两处写操作。 */
  function resourceBlock(summary) {
    const refs = Array.isArray(summary?.resources) ? summary.resources : []
    if (refs.length === 0) {
      return el('div', { class: 'drawer-block' }, [
        el('h3', { class: 'drawer-title' }, '已挂载资源'),
        el('p', { class: 'drawer-note' }, '本会话未挂载技能；可到「技能」页挂载。'),
      ])
    }
    return el('div', { class: 'drawer-block' }, [
      el('h3', { class: 'drawer-title' }, '已挂载资源'),
      ...refs.map((ref) =>
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, ref.displayName ?? ref.name),
          el('span', { class: 'kv-value mono' }, [
            `v${ref.version} · ${ref.mountPolicy === 'follow-latest' ? '跟随最新' : '锁定版本'}`,
            ref.upgradeAvailable === true ? badge('有新版本', 'warning') : null,
          ]),
        ]),
      ),
      el('p', { class: 'drawer-note' }, '锁定版本的挂载不随升级变化；升级与回滚在管理端确认影响面后生效。'),
    ])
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
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '工作区'), el('span', { class: 'kv-value' }, workspaceText(summary))]),
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, '权限模式'),
          el(
            'span',
            { class: `kv-value${summary?.permissionMode === 'full-access' ? ' is-warning' : ''}` },
            `${summary?.permissionLabel ?? '默认权限'}${summary?.permissionEnforced === false ? ' · 未生效' : ''}`,
          ),
        ]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '审计等级'), el('span', { class: 'kv-value' }, AUDIT_LABELS[summary?.auditTier] ?? summary?.auditTier ?? '—')]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '会话 ID'), el('span', { class: 'kv-value mono break' }, sessionId)]),
        el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, '更新时间'), el('span', { class: 'kv-value' }, relativeTime(summary?.updatedAt) || '—')]),
        el(
          'p',
          { class: 'drawer-note' },
          summary?.permissionEnforced === false
            ? '当前部署未启用工具执行，权限模式尚未真正拦截工具调用。'
            : '默认权限只允许会话工作区内读写；切换后下一次工具调用生效。',
        ),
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
      resourceBlock(summary),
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

  /** 工作区在创建后不可更换；缺失时明确说明，不假装仍归组。 */
  function workspaceText(summary) {
    if (summary === null || summary === undefined) return '—'
    if (typeof summary.workspaceName === 'string' && summary.workspaceName.length > 0) {
      return `${summary.workspaceName} · 平台工作区`
    }
    if (summary.workspaceMissing === true) return '工作区已不可用'
    return '未分组'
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
    if (state.entries.length === 0 && !state.turnRunning && state.live === null) {
      entryList.append(
        el('div', { class: 'thread-empty' }, [
          brandMark(44),
          el('p', { class: 'thread-empty-title' }, 'pobuddy'),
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
        const attachments = Array.isArray(item.attachments) ? item.attachments : []
        nodes.push(
          el('article', { class: 'msg msg-user' }, [
            el('div', { class: 'bubble' }, item.text),
            attachments.length === 0
              ? null
              : el(
                  'div',
                  { class: 'attach-cards', attrs: { 'aria-label': '已发送的附件' } },
                  attachments.map((ref) => createUserAttachmentCard(ref, { api: ctx.api, sessionId })),
                ),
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
    if (state.live !== null) nodes.push(renderLive())
    else if (state.turnRunning) nodes.push(renderThinking(items))
    entryList.append(...nodes)
    pruneMarkdownCache()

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
        el('div', { class: 'msg-name' }, [el('span', {}, 'pobuddy')]),
        el('div', { class: 'thinking-bubble' }, [
          el('span', { class: 'thinking-dots', attrs: { 'aria-hidden': 'true' } }, [el('span'), el('span'), el('span')]),
          el('span', { class: 'thinking-label' }, thinkingLabel(items)),
        ]),
      ]),
    ])
  }

  /** 流式输出气泡：思考内容在上、最终正文在下，与已提交条目同构。 */
  function renderLive() {
    const live = state.live
    if (live === null) return null
    const tag = el('span', { class: 'msg-live-tag' }, live.status === 'streaming' ? '正在输出…' : '')
    const body = [el('div', { class: 'msg-name' }, [el('span', {}, 'pobuddy'), tag])]
    const els = { reasoning: null, reasoningCount: null, markdown: null, tag }
    if (live.reasoning.length > 0) {
      const block = reasoningBlock({
        key: `live:${live.attemptId}`,
        text: live.reasoning,
        active: live.status === 'streaming',
      })
      els.reasoning = block.body
      els.reasoningCount = block.count
      body.push(block.node)
    }
    const text = createMarkdownView({ className: 'msg-text markdown' })
    text.update(live.text, { caret: live.text.length === 0 })
    els.markdown = text
    body.push(text.element)
    liveEls = els
    return el('article', { class: 'msg msg-assist msg-live' }, [
      el('div', { class: 'msg-avatar' }, brandMark(26)),
      el('div', { class: 'msg-body' }, body),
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
      el('span', {}, 'pobuddy'),
      item?.entry?.at === undefined ? null : el('time', { class: 'msg-time' }, formatTime(item.entry.at)),
    ])
    body.push(nameRow)
    if (item !== null) {
      const reasoning = String(item.reasoning ?? '')
      // 思考内容先于工具步骤与正文：与流式阶段的呈现顺序一致。
      if (reasoning.length > 0) {
        body.push(reasoningBlock({ key: String(item.entry.id), text: reasoning, active: false }).node)
      }
    }
    if (tools.length > 0) body.push(renderSteps(tools))
    if (item !== null) {
      if (item.text.length > 0) {
        // 正文按 Markdown 预览渲染；复制仍给原文，避免复制到排版符号。
        body.push(committedMarkdown(item.entry, item.text))
        body.push(el('div', { class: 'msg-actions' }, [copyButton(item.text)]))
      }
    }
    return el('article', { class: 'msg msg-assist' }, [
      el('div', { class: 'msg-avatar' }, brandMark(26)),
      el('div', { class: 'msg-body' }, body),
    ])
  }

  /** 已提交正文的 Markdown 节点缓存：整条流重渲染时按条目复用，不重复解析。 */
  function committedMarkdown(entry, text) {
    const key = String(entry.id)
    const cached = markdownCache.get(key)
    if (cached !== undefined && cached.text === text) return cached.element
    const view = createMarkdownView({ className: 'msg-text markdown' })
    view.update(text)
    markdownCache.set(key, { text, element: view.element })
    return view.element
  }

  /** 分页与重同步会替换条目集合，缓存只保留仍在窗口里的条目。 */
  function pruneMarkdownCache() {
    if (markdownCache.size === 0) return
    const live = new Set(state.entries.map((entry) => String(entry.id)))
    for (const key of markdownCache.keys()) {
      if (!live.has(key)) markdownCache.delete(key)
    }
  }

  /** 思考过程：默认展开、可折叠；折叠状态按条目标识记忆，重渲染不回弹。 */
  function reasoningBlock(options) {
    const { key, text, active } = options
    const collapsedKey = `reason:${key}`
    const collapsed = state.collapsed.has(collapsedKey)
    const count = el('span', { class: 'reason-count' }, charCount(text))
    const body = el('div', { class: 'reason-body' }, text)
    const chevron = el('span', { class: 'reason-chevron' }, icon(collapsed ? 'chevronRight' : 'chevronDown', 13))
    const head = el(
      'button',
      {
        type: 'button',
        class: 'reason-head',
        attrs: { 'aria-expanded': String(!collapsed) },
        onClick: () => {
          const next = !state.collapsed.has(collapsedKey)
          if (next) state.collapsed.add(collapsedKey)
          else state.collapsed.delete(collapsedKey)
          node.classList.toggle('is-collapsed', next)
          head.setAttribute('aria-expanded', String(!next))
          chevron.replaceChildren(icon(next ? 'chevronRight' : 'chevronDown', 13))
        },
      },
      [
        icon('sparkles', 13),
        el('span', { class: 'reason-title' }, active ? '思考过程 · 输出中' : '思考过程'),
        count,
        chevron,
      ],
    )
    const node = el('div', { class: `reason-block${collapsed ? ' is-collapsed' : ''}` }, [head, body])
    return { node, body, count }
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
        const refs =
          ctx.meta?.features?.artifacts === true && Array.isArray(tool.result?.data?.artifactRefs)
            ? tool.result.data.artifactRefs
            : []
        list.append(
          el('div', { class: 'step' }, [
            el('span', { class: `step-icon step-${status.tone}` }, status.tone === 'ok' ? icon('check', 11) : icon(status.tone === 'failed' ? 'x' : 'sparkles', 11)),
            el('div', { class: 'step-main' }, [
              el('div', { class: 'step-title' }, tool.tool),
              el('div', { class: 'step-detail' }, [el('span', {}, status.label), detail.length === 0 ? null : el('span', { class: 'mono' }, ` · ${detail}`)]),
              refs.length === 0 ? null : el('div', { class: 'step-artifacts' }, refs.map((ref) => createArtifactCard(ref, { api: ctx.api, preview: ctx.meta?.features?.officePreview === true }))),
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
          void copyToClipboard(text).then((ok) => {
            if (!ok) return
            node.replaceChildren(icon('check', 14))
            if (copiedTimer !== null) clearTimeout(copiedTimer)
            copiedTimer = setTimeout(() => {
              copiedTimer = null
              node.replaceChildren(icon('copy', 14))
            }, 1400)
          })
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
    composer.setWorkspace(
      summary === null ? null : workspaceText(summary),
      '工作区在创建后不可更换；如需更换请新建会话',
    )
    const mode = summary?.permissionMode ?? 'default'
    const switchable = canSwitchPermission()
    composer.setPermission(
      summary === null
        ? null
        : {
            mode,
            label: summary.permissionLabel ?? (mode === 'full-access' ? '完全控制权限' : '默认权限'),
            enforced: summary.permissionEnforced === true,
            disabled: !switchable,
            title: switchable
              ? `当前会话权限：${summary.permissionLabel ?? mode}，点击切换`
              : `当前会话权限：${summary.permissionLabel ?? mode}，不可调整`,
            ...(switchable ? { onClick: (anchor) => openPermissionPicker(anchor) } : {}),
          },
    )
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
      void loadPermissionModes()
    },
    destroy() {
      destroyed = true
      if (summaryTimer !== null) clearTimeout(summaryTimer)
      if (turnTimer !== null) clearTimeout(turnTimer)
      if (copiedTimer !== null) clearTimeout(copiedTimer)
      if (liveTimer !== null) clearTimeout(liveTimer)
      if (liveCancel !== null) liveCancel()
      uploads?.reset()
      dropZone.destroy()
      composer.destroy()
      if (attach !== null) attach.stop()
      attach = null
      ctx.currentAttach = null
      ctx.setHeader({ connection: 'closed', readOnlyReason: null })
    },
  }
}

/** 思考块的字数标注：只统计字符，不估算 token。 */
function charCount(text) {
  return text.length >= 10_000 ? `${Math.round(text.length / 1000)}k 字` : `${text.length} 字`
}
