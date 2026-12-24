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
import { describeError } from './core/errors.js'
import { createApi } from './core/http.js'
import { createModelsController } from './core/models.js'
import { createSessionsController } from './core/store.js'
import { badge, button, el, errorBanner, statusDot } from './ui/dom.js'
import { createIdentityView } from './views/identity.js'
import { createNewSessionView } from './views/new-session.js'
import { createSessionDetailView } from './views/session-detail.js'
import { createSessionListView } from './views/session-list.js'
import { createSettingsView } from './views/settings.js'

const CONNECTION_META = {
  connecting: { label: '连接中', tone: 'pending' },
  open: { label: '已连接', tone: 'ok' },
  reconnecting: { label: '重连中 · 只读', tone: 'warning' },
  closed: { label: '已断开', tone: 'muted' },
}

const ROLE_LABELS = { owner: '所有者', admin: '管理员', member: '成员', viewer: '只读' }

const root = document.getElementById('root')
const runtimeInfo = detectRuntime()
const endpoints = resolveEndpoints(window.location)
const storage = safeSessionStorage()
const baseApi = createApi({ baseUrl: endpoints.apiBase, runtime: runtimeInfo.runtime, version: CLIENT_VERSION })

let meta = null
let currentView = null
let shell = null
let metaFetchedAt = 0
let restoreToken = 0

const ctx = {
  runtime: runtimeInfo.runtime,
  hostVersion: runtimeInfo.hostVersion,
  attachUrl: endpoints.attachUrl,
  storage,
  drafts: new Map(),
  meta: null,
  member: null,
  api: null,
  models: null,
  sessions: null,
  currentAttach: null,
  lastSession: null,
  navigate,
  openSession,
  login,
  logout,
  setHeader,
  noteGlobalReadOnly,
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
        errorBanner(described, [button('重试', () => void boot(), { class: 'btn btn-primary' })]),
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
  ctx.currentAttach = null
  ctx.member = null
  ctx.api = null
  ctx.models = null
  ctx.sessions = null
  const view = createIdentityView(ctx)
  root.replaceChildren(view.element)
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
  renderShell()
  void ctx.models.refresh({ force: true }).catch(() => undefined)
  if (
    options.restore === true &&
    (window.location.hash === '' || window.location.hash === '#/' || window.location.hash === '#/sessions')
  ) {
    void restoreLastSession()
  } else if (window.location.hash === '' || window.location.hash === '#/') {
    navigate({ name: 'list', sessionId: null })
  } else {
    handleRoute()
  }
}

async function restoreLastSession() {
  const token = ++restoreToken
  const last = readStored(storage, LAST_SESSION_KEY)
  if (last === null) {
    navigate({ name: 'list', sessionId: null })
    return
  }
  try {
    await ctx.api.getSession(last)
    if (token !== restoreToken || ctx.member === null) return
    navigate({ name: 'detail', sessionId: last })
  } catch {
    if (token !== restoreToken) return
    writeStored(storage, LAST_SESSION_KEY, null)
    navigate({ name: 'list', sessionId: null })
  }
}

function logout() {
  restoreToken += 1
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
  ctx.lastSession = null
  writeStored(storage, IDENTITY_KEY, null)
  writeStored(storage, LAST_SESSION_KEY, null)
  history.replaceState(null, '', window.location.pathname)
  renderGate()
}

// ── 壳层 ──────────────────────────────────────────────────────────────

function renderShell() {
  const main = el('main', { class: 'main', id: 'main' })
  const connBadge = el('span', { class: 'conn conn-closed', id: 'conn-badge' })
  const globalBanner = el('div', { class: 'global-banner is-hidden', id: 'global-banner', attrs: { role: 'status' } })

  const navNew = el('button', {
    type: 'button',
    class: 'btn btn-primary btn-block',
    onClick: () => navigate({ name: 'new', sessionId: null }),
  }, '新建会话')
  const navList = el('button', {
    type: 'button',
    class: 'nav-item',
    onClick: () => navigate({ name: 'list', sessionId: null }),
  }, '会话')
  const navSettings = el('button', {
    type: 'button',
    class: 'nav-item',
    onClick: () => navigate({ name: 'settings', sessionId: null }),
  }, '设置与关于')

  const header = el('header', { class: 'app-header' }, [
    el('div', { class: 'brand' }, [
      el('span', { class: 'brand-mark', attrs: { 'aria-hidden': 'true' } }, 'P'),
      el('div', { class: 'brand-text' }, [
        el('strong', {}, 'Pobuddy'),
        el('span', { class: 'brand-sub' }, '会话工作台'),
      ]),
    ]),
    el('div', { class: 'header-badges' }, [
      badge(meta?.envLabel ?? '测试环境', 'neutral'),
      badge('测试形态', 'warning'),
    ]),
    el('div', { class: 'header-right' }, [
      connBadge,
      el('div', { class: 'identity-chip' }, [
        el('span', { class: 'identity-name' }, ctx.member?.name ?? ''),
        el('span', { class: 'identity-role' }, ROLE_LABELS[ctx.member?.role] ?? ctx.member?.role ?? ''),
      ]),
    ]),
  ])

  const sidebar = el('aside', { class: 'sidebar' }, [
    navNew,
    el('nav', { class: 'nav', attrs: { 'aria-label': '主导航' } }, [navList, navSettings]),
    el('div', { class: 'sidebar-foot' }, [
      el('span', { class: 'badge badge-warning' }, '开发身份'),
      el('p', {}, '非生产可用'),
      el('p', { class: 'muted small' }, `v${meta?.version ?? CLIENT_VERSION}`),
    ]),
  ])

  const layout = el('div', { class: 'app-body' }, [sidebar, main])
  root.replaceChildren(el('div', { class: 'app-shell' }, [header, globalBanner, layout]))

  const info = CONNECTION_META.closed
  connBadge.replaceChildren(statusDot(info.tone), info.label)

  shell = { main, connBadge, globalBanner, navNew, navList, navSettings }
  setHeader({ connection: 'closed', readOnlyReason: null })
}

function setHeader(patch = {}) {
  if (shell === null) return
  if (patch.connection !== undefined) {
    const info = CONNECTION_META[patch.connection] ?? CONNECTION_META.closed
    shell.connBadge.className = `conn conn-${patch.connection}`
    shell.connBadge.replaceChildren(statusDot(info.tone), info.label)
  }
  if ('readOnlyReason' in patch) {
    const reason = patch.readOnlyReason ?? (meta?.readOnly === true ? '服务端只读维护中' : null)
    if (reason === null) {
      shell.globalBanner.classList.add('is-hidden')
      shell.globalBanner.replaceChildren()
    } else {
      shell.globalBanner.classList.remove('is-hidden')
      shell.globalBanner.replaceChildren(
        el('strong', {}, '当前只读'),
        el('span', {}, reason),
      )
    }
  }
}

function noteGlobalReadOnly() {
  if (meta?.readOnly === true) return
  meta = { ...meta, readOnly: true }
  ctx.meta = meta
  setHeader({ readOnlyReason: '服务端只读维护中' })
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
  if (currentView !== null) {
    currentView.destroy()
    currentView = null
  }
  shell.navList.classList.toggle('is-active', route.name === 'list')
  shell.navSettings.classList.toggle('is-active', route.name === 'settings')
  shell.navNew.classList.toggle('is-active', route.name === 'new')
  setHeader({ connection: 'closed', readOnlyReason: meta?.readOnly === true ? '服务端只读维护中' : null })

  let view
  if (route.name === 'new') view = createNewSessionView(ctx)
  else if (route.name === 'settings') view = createSettingsView(ctx)
  else if (route.name === 'detail' && route.sessionId !== null) view = createSessionDetailView(ctx, route.sessionId)
  else view = createSessionListView(ctx)

  currentView = view
  shell.main.replaceChildren(view.element)
  view.mount()
}

// ── 可见性与焦点 ──────────────────────────────────────────────────────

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

document.addEventListener('visibilitychange', () => {
  const visible = document.visibilityState !== 'hidden'
  ctx.currentAttach?.setVisible(visible)
  if (visible) {
    void refreshMeta(false)
    void ctx.models?.refresh().catch(() => undefined)
  }
})

window.addEventListener('focus', () => {
  if (document.visibilityState === 'hidden') return
  void refreshMeta(false)
  void ctx.models?.refresh().catch(() => undefined)
})

window.addEventListener('hashchange', () => handleRoute())
window.addEventListener('beforeunload', () => {
  ctx.currentAttach?.stop()
})

void boot()
