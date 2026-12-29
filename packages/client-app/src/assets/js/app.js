import { describeError } from './core/errors.js'
import {
  CLIENT_VERSION,
  IDENTITY_KEY,
  LAST_SESSION_KEY,
  detectRuntime,
  parseRoute,
  readStored,
  resolveEndpoints,
  routeHash,
  safeSessionStorage,
  writeStored,
} from './core/config.js'
import { createApi } from './core/http.js'
import { createModelsController } from './core/models.js'
import { createPrefs } from './core/prefs.js'
import { playSound } from './core/sound.js'
import { createSessionsController } from './core/store.js'
import { createWorkspacesController } from './core/workspaces.js'
import { button, el } from './ui/dom.js'
import { brandMark, icon } from './ui/icons.js'
import { closePopover, confirmAction, menuDivider, menuItem, menuLabel, openPopover, promptText } from './ui/menu.js'
import { createHomeView } from './views/home.js'
import { createConnectorsView } from './views/connectors.js'
import { createExpertsView } from './views/experts.js'
import { createIdentityView } from './views/identity.js'
import { createMarketView } from './views/market.js'
import { createSessionDetailView } from './views/session-detail.js'
import { createSettingsModal } from './views/settings.js'
import { createSkillsView } from './views/skills.js'

const BASE_TITLE = 'pobuddy · 个人控制台'
const ROLE_LABELS = { owner: '所有者', admin: '管理员', member: '成员', viewer: '只读' }
const NAV_ITEMS = [
  { key: 'expert', label: '专家', icon: 'cap', hash: '#/expert' },
  { key: 'skills', label: '技能', icon: 'sparkles', hash: '#/skills' },
  { key: 'connectors', label: '连接器', icon: 'plug', hash: '#/connectors' },
  { key: 'market', label: '插件', icon: 'grid', hash: '#/market' },
]

const root = document.getElementById('root')
const runtimeInfo = detectRuntime()
const endpoints = resolveEndpoints(window.location)
const storage = safeSessionStorage()
const prefs = createPrefs(window)
const baseApi = createApi({ baseUrl: endpoints.apiBase, runtime: runtimeInfo.runtime, version: CLIENT_VERSION })
const layer = el('div', { id: 'layer' })
document.body.append(layer)

let meta = null
let currentView = null
let shell = null
let settingsModal = null
let baseHash = '#/'
let metaFetchedAt = 0
let restoreToken = 0
let archivedLoaded = false
let sessionsSignature = ''
let notifyPending = false

const collapsedGroups = new Set(['archived'])
const ctx = {
  runtime: runtimeInfo.runtime,
  hostVersion: runtimeInfo.hostVersion,
  attachUrl: endpoints.attachUrl,
  storage,
  prefs,
  drafts: new Map(),
  meta: null,
  member: null,
  api: null,
  models: null,
  sessions: null,
  workspaces: null,
  currentAttach: null,
  lastSession: null,
  selectedModelId: null,
  homeMode: 'work',
  marketTab: 'expert',
  pendingSubmit: null,
  /** 首页带附件创建会话后的交接：{ sessionId, files, text }。 */
  pendingUploads: null,
  navigate,
  openSession,
  login,
  logout,
  setHeader,
  noteGlobalReadOnly,
  refreshSessions,
  notifyTurnDone,
  openSettings,
}

// ── 启动 ──────────────────────────────────────────────────────────────

async function boot() {
  renderBoot('正在读取端侧配置…')
  try {
    const payload = await baseApi.meta()
    meta = payload
    metaFetchedAt = Date.now()
    ctx.meta = meta
    const stored = readStored(storage, IDENTITY_KEY)
    const account = (meta.accounts ?? []).find((item) => item.id === stored)
    if (meta.identityMode === 'dev' && account !== undefined) {
      login(account.id, { restore: true })
      return
    }
    if (stored !== null) writeStored(storage, IDENTITY_KEY, null)
    renderGate()
  } catch (error) {
    renderBootError(error)
  }
}

function renderBoot(message) {
  root.replaceChildren(
    el('div', { class: 'boot-screen' }, [
      el('div', { class: 'boot-card' }, [
        el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
        el('p', {}, message),
      ]),
    ]),
  )
}

function renderBootError(error) {
  const described = describeError(error)
  root.replaceChildren(
    el('div', { class: 'boot-screen' }, [
      el('div', { class: 'boot-card boot-error' }, [
        el('h1', {}, '无法连接控制面'),
        el('div', { class: 'banner banner-danger', attrs: { role: 'alert' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, described.title ?? '连接失败'),
            described.message === undefined ? null : el('span', {}, described.message),
          ]),
        ]),
        button('重试', () => void boot(), { class: 'btn btn-primary' }),
        el('p', { class: 'muted small' }, '确认控制面已启动，并且以 POBUDDY_APP_UI_ENABLED=1 开启端侧入口。'),
      ]),
    ]),
  )
}

function renderGate() {
  if (currentView !== null) {
    currentView.destroy()
    currentView = null
  }
  shell = null
  sessionsSignature = ''
  ctx.currentAttach = null
  ctx.member = null
  ctx.api = null
  ctx.models = null
  ctx.sessions = null
  ctx.workspaces = null
  document.title = BASE_TITLE
  const view = createIdentityView(ctx)
  root.replaceChildren(view.element)
  view.mount()
}

// ── 登录 / 登出 ───────────────────────────────────────────────────────

function login(memberId, options = {}) {
  const account = (meta?.accounts ?? []).find((item) => item.id === memberId)
  if (account === undefined) return
  ctx.member = { id: account.id, name: account.name, role: account.role }
  writeStored(storage, IDENTITY_KEY, account.id)
  ctx.api = createApi({
    baseUrl: endpoints.apiBase,
    runtime: runtimeInfo.runtime,
    version: CLIENT_VERSION,
    memberId: account.id,
  })
  ctx.models = createModelsController({ api: ctx.api })
  ctx.sessions = createSessionsController({ api: ctx.api })
  ctx.sessions.subscribe(() => renderSessions())
  ctx.workspaces = createWorkspacesController({ api: ctx.api })
  ctx.workspaces.subscribe(() => {
    sessionsSignature = ''
    renderSessions()
  })
  renderShell()
  void ctx.models.refresh({ force: true }).catch(() => undefined)
  void ctx.sessions.load(false).catch(() => undefined)
  void ctx.workspaces.load().catch(() => undefined)

  const hash = window.location.hash
  if (options.restore === true && (hash === '' || hash === '#/' || hash === '#/sessions')) {
    void restoreLastSession()
    return
  }
  if (hash === '' || hash === '#/') {
    navigate({ name: 'home', sessionId: null })
    return
  }
  handleRoute()
}

async function restoreLastSession() {
  const token = ++restoreToken
  const last = readStored(storage, LAST_SESSION_KEY)
  if (last === null) {
    navigate({ name: 'home', sessionId: null })
    return
  }
  try {
    await ctx.api.getSession(last)
    if (token !== restoreToken || ctx.member === null) return
    navigate({ name: 'detail', sessionId: last })
  } catch {
    if (token !== restoreToken) return
    writeStored(storage, LAST_SESSION_KEY, null)
    navigate({ name: 'home', sessionId: null })
  }
}

function logout() {
  restoreToken += 1
  closeSettings(true)
  closePopover()
  if (currentView !== null) {
    currentView.destroy()
    currentView = null
  }
  if (ctx.currentAttach !== null) {
    ctx.currentAttach.stop()
    ctx.currentAttach = null
  }
  ctx.drafts.clear()
  ctx.models?.reset()
  ctx.sessions?.reset()
  ctx.workspaces?.reset()
  ctx.lastSession = null
  ctx.pendingSubmit = null
  ctx.pendingUploads = null
  ctx.selectedModelId = null
  writeStored(storage, IDENTITY_KEY, null)
  writeStored(storage, LAST_SESSION_KEY, null)
  history.replaceState(null, '', window.location.pathname)
  renderGate()
}

// ── 壳层 ──────────────────────────────────────────────────────────────

function renderShell() {
  const titleEl = el('div', { class: 'titlebar-title' })
  const globalBanner = el('div', { class: 'global-banner is-hidden', id: 'global-banner', attrs: { role: 'status' } })
  const main = el('main', { class: 'main', id: 'main' })

  const expandButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn is-hidden',
      title: '展开侧栏',
      attrs: { 'aria-label': '展开侧栏' },
      onClick: () => setSidebar(true),
    },
    icon('menu', 17),
  )

  const collapseButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title: '收起侧栏',
      attrs: { 'aria-label': '收起侧栏' },
      onClick: () => setSidebar(false),
    },
    icon('panel', 17),
  )

  const infoButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn is-hidden',
      title: '会话信息',
      attrs: { 'aria-label': '会话信息' },
      onClick: () => currentView?.toggleInfo?.(),
    },
    icon('panel', 17),
  )
  const settingsButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title: '设置 (Ctrl+,)',
      attrs: { 'aria-label': '设置' },
      onClick: () => openSettings(),
    },
    icon('gear', 17),
  )
  const avatarButton = el(
    'button',
    {
      type: 'button',
      class: 'avatar',
      title: '个人中心',
      attrs: { 'aria-label': '个人中心' },
      onClick: () => openProfile(avatarButton),
    },
    (ctx.member?.name ?? 'p').slice(0, 1),
  )

  const titlebar = el('header', { class: 'titlebar' }, [
    el('div', { class: 'titlebar-left' }, [
      expandButton,
      collapseButton,
      el('div', { class: 'brand' }, [brandMark(20), el('span', { class: 'brand-text' }, 'pobuddy')]),
    ]),
    titleEl,
    el('div', { class: 'titlebar-actions' }, [infoButton, settingsButton, avatarButton]),
  ])

  const navNode = el('nav', { class: 'sb-nav', attrs: { 'aria-label': '功能入口' } })
  const sessionArea = el('div', { class: 'sb-scroll' })
  const searchButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title: '全局搜索 (Ctrl+K)',
      attrs: { 'aria-label': '全局搜索' },
      onClick: () => openSearch(),
    },
    icon('search', 17),
  )
  const newButton = el(
    'button',
    {
      type: 'button',
      class: 'sb-new',
      onClick: () => navigate({ name: 'home', sessionId: null }),
    },
    [icon('squarePlus', 16), el('span', {}, '新建会话')],
  )

  const sidebar = el('aside', { class: 'sidebar' }, [
    el('div', { class: 'sb-head' }, [newButton, searchButton]),
    navNode,
    sessionArea,
    el('div', { class: 'sb-foot' }, [
      el('span', { class: 'sb-env' }, meta?.envLabel ?? '测试环境'),
      el('span', { class: 'sb-version mono' }, `v${meta?.version ?? CLIENT_VERSION}`),
    ]),
  ])

  const workspace = el('div', { class: 'workspace' }, [globalBanner, main])
  const element = el('div', { class: 'app-shell' }, [titlebar, el('div', { class: 'app-body' }, [sidebar, workspace])])
  root.replaceChildren(element)

  shell = { element, sidebar, main, titleEl, globalBanner, navNode, sessionArea, expandButton, infoButton, settingsButton, avatarButton, collapseButton }
  renderNav()
  setSidebar(prefs.get('sidebar') === 'open', { focus: false })
  setHeader({ readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  renderSessions()
}

function renderNav() {
  if (shell === null) return
  const route = parseRoute(window.location.hash)
  shell.navNode.replaceChildren(
    ...NAV_ITEMS.map((item) =>
      el(
        'button',
        {
          type: 'button',
          class: `sb-nav-item${route.name === item.key ? ' is-active' : ''}`,
          onClick: () => navigate({ name: item.key, sessionId: null }),
        },
        [icon(item.icon, 17), el('span', {}, item.label)],
      ),
    ),
  )
}

function setSidebar(open, options = {}) {
  if (shell === null) return
  prefs.set('sidebar', open ? 'open' : 'closed')
  shell.element.classList.toggle('sidebar-closed', !open)
  shell.expandButton.classList.toggle('is-hidden', open)
  shell.collapseButton.classList.toggle('is-hidden', !open)
  if (options.focus !== false) {
    if (open) shell.collapseButton.focus()
    else shell.expandButton.focus()
  }
}

function setHeader(patch = {}) {
  if (shell === null) return
  if (patch.title !== undefined) {
    shell.titleEl.textContent = patch.title
    document.title = patch.title === '' ? BASE_TITLE : `${patch.title} · pobuddy`
  }
  if ('readOnlyReason' in patch) {
    const reason = patch.readOnlyReason ?? (meta?.readOnly === true ? '服务端只读维护中' : null)
    if (reason === null) {
      shell.globalBanner.classList.add('is-hidden')
      shell.globalBanner.replaceChildren()
    } else {
      shell.globalBanner.classList.remove('is-hidden')
      shell.globalBanner.replaceChildren(icon('lock', 14), el('strong', {}, '当前只读'), el('span', {}, reason))
    }
  }
  shell.infoButton.classList.toggle('is-hidden', currentView?.hasInfoPanel !== true)
}

function noteGlobalReadOnly() {
  if (meta?.readOnly === true) return
  meta = { ...meta, readOnly: true }
  ctx.meta = meta
  setHeader({ readOnlyReason: '服务端只读维护中' })
}

// ── 会话侧栏 ──────────────────────────────────────────────────────────

function renderSessions() {
  if (shell === null || ctx.sessions === null) return
  const active = ctx.sessions.snapshot(false)
  const archived = ctx.sessions.snapshot(true)
  const workspaceSnapshot = ctx.workspaces?.snapshot() ?? { items: [], status: 'idle' }
  const signature = JSON.stringify([
    active.status,
    active.items.map((item) => [item.id, item.title, item.status, item.updatedAt, item.permissionMode, item.workspaceId]),
    archived.status,
    archived.items.map((item) => [item.id, item.title, item.status, item.updatedAt, item.permissionMode, item.workspaceId]),
    workspaceSnapshot.status,
    workspaceSnapshot.items.map((item) => [item.id, item.name, item.sessionCount, item.status]),
    archivedLoaded,
    [...collapsedGroups],
    parseRoute(window.location.hash).sessionId,
  ])
  if (signature === sessionsSignature) return
  sessionsSignature = signature

  const route = parseRoute(window.location.hash)
  const activeView = route.name === 'detail' ? route.sessionId : null
  const fragment = document.createDocumentFragment()
  const workspaces = workspaceSnapshot.items
  const known = new Set(workspaces.map((item) => item.id))

  // 按工作区分组：组头名称、会话数与折叠状态都以服务端列表为准。
  for (const workspace of workspaces) {
    const items = active.items.filter((item) => item.workspaceId === workspace.id)
    fragment.append(
      sessionGroup({
        key: `ws:${workspace.id}`,
        label: workspace.name,
        icon: 'folder',
        items,
        status: active.status,
        emptyText: workspace.status === 'missing' ? '工作区目录不可用' : '暂无会话',
        activeId: activeView,
        archived: false,
        nextCursor: items.length > 0 ? active.nextCursor : null,
        loadingMore: active.status === 'loadingMore',
        count: items.length,
        menu: (anchor) => openWorkspaceGroupMenu(anchor, workspace),
      }),
    )
  }

  // 旧会话（无 workspaceId）或工作区已删除/路径不一致：单列一组，不静默归组。
  const ungrouped = active.items.filter((item) => item.workspaceId === null || !known.has(item.workspaceId))
  if (ungrouped.length > 0 || workspaces.length === 0) {
    fragment.append(
      sessionGroup({
        key: 'ungrouped',
        label: workspaces.length === 0 ? '会话' : '未分组',
        icon: 'folder',
        items: ungrouped,
        status: active.status,
        emptyText: '暂无会话',
        activeId: activeView,
        archived: false,
        nextCursor: active.nextCursor,
        loadingMore: active.status === 'loadingMore',
      }),
    )
  }

  fragment.append(
    sessionGroup({
      key: 'archived',
      label: '归档',
      icon: 'lock',
      items: archivedLoaded ? archived.items : [],
      status: archivedLoaded ? archived.status : 'idle',
      emptyText: archivedLoaded ? '暂无归档会话' : '展开后加载归档会话',
      activeId: activeView,
      archived: true,
      nextCursor: archived.nextCursor,
      loadingMore: archived.status === 'loadingMore',
      count: archivedLoaded ? archived.items.length : null,
    }),
  )

  shell.sessionArea.replaceChildren(fragment)
}

function sessionGroup(options) {
  const collapsed = collapsedGroups.has(options.key)
  const toggle = el(
    'button',
    {
      type: 'button',
      class: 'sb-group-toggle',
      attrs: { 'aria-expanded': String(!collapsed) },
      onClick: () => {
        if (collapsed) collapsedGroups.delete(options.key)
        else collapsedGroups.add(options.key)
        if (options.key === 'archived' && !archivedLoaded && collapsed) {
          archivedLoaded = true
          void ctx.sessions.load(true).catch(() => undefined)
        }
        sessionsSignature = ''
        renderSessions()
      },
    },
    [
      el('span', { class: 'group-chevron' }, icon(collapsed ? 'chevronRight' : 'chevronDown', 13)),
      el('span', { class: 'group-icon' }, icon(options.icon ?? 'folder', 14)),
      el('span', { class: 'group-title' }, options.label),
      options.count === null || options.count === undefined ? null : el('span', { class: 'group-count' }, String(options.count)),
    ],
  )

  const head = el('div', { class: 'sb-group-head' }, [
    toggle,
    options.menu === undefined
      ? null
      : el(
          'button',
          {
            type: 'button',
            class: 'sb-group-more',
            title: '工作区操作',
            attrs: { 'aria-label': `${options.label} 工作区操作` },
            onClick: (event) => {
              event.stopPropagation()
              options.menu(event.currentTarget)
            },
          },
          icon('more', 13),
        ),
  ])

  const body = el('div', { class: `sb-rows${collapsed ? ' is-hidden' : ''}` })

  if (!collapsed) {
    if (options.status === 'loading' && options.items.length === 0) {
      body.append(
        el('div', { class: 'sb-skeleton' }),
        el('div', { class: 'sb-skeleton short' }),
      )
    } else if (options.items.length === 0) {
      body.append(el('div', { class: 'sb-empty' }, options.emptyText))
    } else {
      for (const item of options.items) body.append(sessionRow(item, options))
      if (options.nextCursor !== null && options.nextCursor !== undefined) {
        body.append(
          el(
            'button',
            {
              type: 'button',
              class: 'sb-more',
              disabled: options.loadingMore,
              onClick: () => void ctx.sessions.loadMore(options.archived).catch(() => undefined),
            },
            options.loadingMore ? '加载中…' : '加载更多',
          ),
        )
      }
    }
  }

  if (options.key === 'archived' && !collapsed && !archivedLoaded) {
    archivedLoaded = true
    void ctx.sessions.load(true).catch(() => undefined)
  }

  return el('section', { class: 'sb-group' }, [head, body])
}

function openWorkspaceGroupMenu(anchor, workspace) {
  openPopover(
    anchor,
    [
      menuLabel('工作区'),
      menuItem(
        '重命名',
        () => {
          closePopover()
          promptText({
            title: '重命名工作区',
            label: '工作区名称',
            value: workspace.name,
            maxLength: 40,
            confirmText: '保存',
            onSubmit: async (name) => {
              await ctx.workspaces.rename(workspace.id, name)
              sessionsSignature = ''
              renderSessions()
            },
          })
        },
        { icon: icon('sliders', 14) },
      ),
      menuDivider(),
      menuItem(
        '删除工作区',
        () => {
          closePopover()
          confirmAction({
            title: '删除工作区',
            message: '只移除分组，不删除目录与会话；组内会话会进入「未分组」。',
            confirmText: '删除',
            danger: true,
            onConfirm: () => void runDeleteWorkspace(workspace),
          })
        },
        { icon: icon('x', 14), danger: true },
      ),
    ],
    { align: 'end' },
  )
}

async function runDeleteWorkspace(workspace) {
  try {
    await ctx.workspaces.remove(workspace.id)
    sessionsSignature = ''
    renderSessions()
    // 服务端会把组内会话投影为未分组：强制刷新一次列表。
    refreshSessions()
  } catch {
    // 删除失败保留分组，下一次刷新以服务端为准。
  }
}

function sessionRow(item, options) {
  const active = options.activeId === item.id
  const dot = item.status === 'running' ? 'is-running' : item.status === 'read-only' ? 'is-warning' : null
  const row = el(
    'div',
    {
      class: `sb-row${active ? ' is-active' : ''}`,
      attrs: { role: 'button', tabindex: '0', 'aria-current': active ? 'true' : 'false' },
      onClick: () => ctx.openSession(item.id),
      onKeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          ctx.openSession(item.id)
        }
      },
    },
    [
      el('span', { class: 'sb-row-title' }, item.title ?? '未命名会话'),
      // 完全控制权限在侧栏直接可见：不只靠会话详情里的文字提示。
      item.permissionMode === 'full-access'
        ? el('span', { class: 'sb-shield', title: '完全控制权限', attrs: { 'aria-label': '完全控制权限' } }, icon('alert', 12))
        : null,
      dot === null ? null : el('span', { class: `sb-dot ${dot}`, attrs: { 'aria-hidden': 'true' } }),
      el(
        'button',
        {
          type: 'button',
          class: 'row-more',
          title: '更多操作',
          attrs: { 'aria-label': `操作 ${item.title ?? '会话'}` },
          onClick: (event) => {
            event.stopPropagation()
            openSessionMenu(event.currentTarget, item)
          },
        },
        icon('more', 14),
      ),
    ],
  )
  return row
}

function openSessionMenu(anchor, item) {
  const content = [
    menuItem('打开会话', () => ctx.openSession(item.id), { icon: icon('chevronRight', 14) }),
    menuItem(
      '复制会话 ID',
      () => {
        const done = globalThis.navigator?.clipboard?.writeText?.(item.id)
        void done?.catch?.(() => undefined)
      },
      { icon: icon('copy', 14) },
    ),
    menuDivider(),
  ]
  if (item.status === 'archived') {
    content.push(
      menuItem(
        '恢复会话',
        () => {
          void resumeSession(item.id)
        },
        { icon: icon('refresh', 14) },
      ),
    )
  } else {
    content.push(
      menuItem(
        '归档会话',
        () => {
          void archiveSession(item.id)
        },
        { icon: icon('lock', 14), danger: true },
      ),
    )
  }
  openPopover(anchor, content, { align: 'end' })
}

function archiveSession(id) {
  confirmAction({
    title: '归档会话',
    message: '归档后只能查看，恢复后才能继续对话。',
    confirmText: '归档',
    danger: true,
    onConfirm: () => void runArchiveSession(id),
  })
}

async function runArchiveSession(id) {
  try {
    await ctx.api.archive(id)
    ctx.sessions.invalidate(false)
    ctx.sessions.invalidate(true)
    archivedLoaded = true
    refreshSessions()
    if (parseRoute(window.location.hash).sessionId === id) handleRoute()
  } catch {
    // 会话行操作失败不改变列表，下一次刷新以服务端为准。
  }
}

async function resumeSession(id) {
  try {
    await ctx.api.resume(id)
    ctx.sessions.invalidate(false)
    ctx.sessions.invalidate(true)
    refreshSessions()
    if (parseRoute(window.location.hash).sessionId === id) handleRoute()
  } catch {
    // 恢复失败（例如模型已停用）由详情页给出具体原因。
    ctx.openSession(id)
  }
}

function refreshSessions() {
  if (ctx.sessions === null) return
  ctx.sessions.invalidate(false)
  void ctx.sessions.load(false, { force: true }).catch(() => undefined)
  if (archivedLoaded) {
    ctx.sessions.invalidate(true)
    void ctx.sessions.load(true, { force: true }).catch(() => undefined)
  }
}

// ── 个人菜单 ──────────────────────────────────────────────────────────

function openProfile(anchor) {
  openPopover(
    anchor,
    [
      el('div', { class: 'profile-card' }, [
        el('div', { class: 'profile-avatar' }, (ctx.member?.name ?? 'p').slice(0, 1)),
        el('div', { class: 'profile-main' }, [
          el('p', { class: 'profile-name' }, ctx.member?.name ?? '未知'),
          el('p', { class: 'profile-meta' }, `${ROLE_LABELS[ctx.member?.role] ?? ctx.member?.role ?? '未知'} · ${meta?.envLabel ?? '测试环境'}`),
        ]),
      ]),
      menuDivider(),
      menuItem('设置', () => openSettings(), { icon: icon('gear', 15) }),
      menuItem('全局搜索', () => openSearch(), { icon: icon('search', 15), hint: 'Ctrl+K' }),
      menuDivider(),
      menuItem('退出登录', () => {
        closePopover()
        confirmAction({
          title: '退出登录',
          message: '登出会清空本机缓存的会话与草稿，不影响云端会话与审计记录。',
          confirmText: '退出登录',
          danger: true,
          onConfirm: () => logout(),
        })
      }, { icon: icon('logout', 15), danger: true }),
    ],
    { align: 'end', role: 'menu' },
  )
}

// ── 设置 ──────────────────────────────────────────────────────────────

function openSettings() {
  if (settingsModal !== null) return
  const route = parseRoute(window.location.hash)
  baseHash = route.name === 'settings' ? baseHash : window.location.hash || '#/'
  settingsModal = createSettingsModal(ctx, { onClose: () => closeSettings() })
  layer.append(settingsModal.element)
  if (route.name !== 'settings') history.replaceState(null, '', '#/settings')
}

function closeSettings(silent = false) {
  if (settingsModal === null) return
  settingsModal.destroy()
  settingsModal = null
  if (silent) return
  if (parseRoute(window.location.hash).name === 'settings') {
    history.replaceState(null, '', baseHash)
    handleRoute()
  }
}

// ── 全局搜索 ──────────────────────────────────────────────────────────

function openSearch() {
  closePopover()
  const active = ctx.sessions?.snapshot(false).items ?? []
  const archived = ctx.sessions?.snapshot(true).items ?? []
  const sessions = [...active, ...archived]

  const input = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜索会话、专家、技能、连接器…',
    attrs: { 'aria-label': '全局搜索' },
  })
  const results = el('div', { class: 'search-results', attrs: { role: 'listbox' } })
  const mask = el('div', { class: 'modal-mask search-mask' }, [
    el('div', { class: 'search-modal', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '全局搜索' } }, [
      el('div', { class: 'search-bar' }, [icon('search', 17), input, el('kbd', {}, 'Esc')]),
      results,
    ]),
  ])

  function close() {
    document.removeEventListener('keydown', onKeyDown, true)
    mask.remove()
    trigger?.focus?.()
  }

  function go(action) {
    close()
    action()
  }

  function render() {
    const query = input.value.trim().toLowerCase()
    const matchedSessions = sessions
      .filter((item) => query.length === 0 || `${item.title} ${item.modelId} ${item.id}`.toLowerCase().includes(query))
      .slice(0, 8)
    const pages = [
      { label: '新建会话', hash: '#/', icon: 'squarePlus' },
      ...NAV_ITEMS.map((item) => ({ label: item.label, hash: item.hash, icon: item.icon })),
      { label: '设置', hash: '#/settings', icon: 'gear' },
    ].filter((item) => query.length === 0 || item.label.toLowerCase().includes(query))

    results.replaceChildren()
    if (matchedSessions.length > 0) {
      results.append(el('div', { class: 'search-group' }, '会话'))
      for (const item of matchedSessions) {
        results.append(
          el(
            'button',
            {
              type: 'button',
              class: 'search-item',
              onClick: () => go(() => ctx.openSession(item.id)),
            },
            [
              icon('folder', 15),
              el('span', { class: 'search-item-main' }, [
                el('span', { class: 'search-item-title' }, item.title ?? '未命名会话'),
                el('span', { class: 'search-item-sub mono' }, `${item.modelId ?? '未知模型'} · ${item.id}`),
              ]),
              item.status === 'archived' ? el('span', { class: 'badge badge-muted' }, '已归档') : null,
            ],
          ),
        )
      }
    }
    if (pages.length > 0) {
      results.append(el('div', { class: 'search-group' }, '页面'))
      for (const page of pages) {
        results.append(
          el(
            'button',
            {
              type: 'button',
              class: 'search-item',
              onClick: () => go(() => {
                if (page.hash === '#/settings') openSettings()
                else navigate({ name: page.hash === '#/' ? 'home' : page.hash.replace('#/', ''), sessionId: null })
              }),
            },
            [icon(page.icon, 15), el('span', { class: 'search-item-title' }, page.label)],
          ),
        )
      }
    }
    if (results.childElementCount === 0) {
      results.append(el('div', { class: 'search-empty' }, '没有匹配结果'))
    }
  }

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
    }
    if (event.key === 'Enter') {
      const first = results.querySelector('.search-item')
      first?.click()
    }
  }

  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })
  input.addEventListener('input', render)
  document.addEventListener('keydown', onKeyDown, true)
  const trigger = document.activeElement
  layer.append(mask)
  render()
  input.focus()
}

// ── 路由 ──────────────────────────────────────────────────────────────

function navigate(route) {
  if (ctx.member === null) return
  const hash = routeHash(route)
  if (window.location.hash === hash) {
    handleRoute()
    return
  }
  window.location.hash = hash
}

function openSession(sessionId) {
  navigate({ name: 'detail', sessionId })
}

function handleRoute() {
  if (ctx.member === null || shell === null) return
  const route = parseRoute(window.location.hash)

  if (route.name === 'settings') {
    if (settingsModal === null) {
      if (currentView === null) renderRoute({ name: 'home', sessionId: null })
      openSettings()
    }
    return
  }
  if (settingsModal !== null) {
    settingsModal.destroy()
    settingsModal = null
  }

  renderRoute(route)
}

function renderRoute(route) {
  if (currentView !== null) {
    currentView.destroy()
    currentView = null
  }
  closePopover()
  renderNav()
  shell.infoButton.classList.add('is-hidden')

  let view = null
  if (route.name === 'detail' && route.sessionId !== null) {
    view = createSessionDetailView(ctx, route.sessionId)
    setHeader({ title: '会话', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  } else if (route.name === 'connectors') {
    view = createConnectorsView(ctx)
    setHeader({ title: '连接器', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  } else if (route.name === 'skills') {
    view = createSkillsView(ctx)
    setHeader({ title: '技能', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  } else if (route.name === 'expert') {
    view = createExpertsView(ctx)
    setHeader({ title: '专家', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  } else if (route.name === 'market') {
    view = createMarketView(ctx)
    setHeader({ title: '插件市场', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  } else {
    view = createHomeView(ctx)
    setHeader({ title: '', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })
  }

  currentView = view
  shell.main.replaceChildren(view.element)
  view.mount()
  setHeader({})
  if (route.name === 'detail') void ctx.sessions.load(false).catch(() => undefined)
}

// ── 可见性、通知与快捷键 ──────────────────────────────────────────────

async function refreshMeta(force) {
  if (ctx.member === null) return
  if (!force && Date.now() - metaFetchedAt < 30_000) return
  try {
    const next = await baseApi.meta()
    metaFetchedAt = Date.now()
    const changed = next.readOnly !== meta?.readOnly
    meta = next
    ctx.meta = meta
    if (changed) handleRoute()
    else setHeader({ readOnlyReason: meta.readOnly === true ? '服务端只读维护中' : null })
  } catch {
    // 只读状态不实时推送：刷新失败保留上次结论，下次聚焦再试。
  }
}

function notifyTurnDone() {
  const sound = prefs.get('sound')
  if (sound !== 'off') playSound(sound)
  if (prefs.get('notify') === 'on' && document.visibilityState === 'hidden') {
    notifyPending = true
    document.title = '● 有新回复 · pobuddy'
  }
}

document.addEventListener('visibilitychange', () => {
  const visible = document.visibilityState !== 'hidden'
  ctx.currentAttach?.setVisible(visible)
  if (!visible) return
  if (notifyPending) {
    notifyPending = false
    const headerTitle = shell?.titleEl.textContent ?? ''
    document.title = headerTitle.length === 0 ? BASE_TITLE : `${headerTitle} · pobuddy`
  }
  void refreshMeta(false)
  void ctx.models?.refresh().catch(() => undefined)
  refreshSessions()
})

window.addEventListener('focus', () => {
  if (document.visibilityState === 'hidden') return
  void refreshMeta(false)
  void ctx.models?.refresh().catch(() => undefined)
})

document.addEventListener('keydown', (event) => {
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    if (settingsModal !== null) return
    openSearch()
    return
  }
  if (modifier && event.key === ',') {
    event.preventDefault()
    openSettings()
  }
})

window.addEventListener('hashchange', () => handleRoute())
window.addEventListener('beforeunload', () => {
  ctx.currentAttach?.stop()
})

void boot()
