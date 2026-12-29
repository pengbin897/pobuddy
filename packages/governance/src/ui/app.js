;(function () {
  'use strict'

  var API = '/admin/api'
  var TOKEN_KEY = 'pobuddy.admin.token'

  var ROUTES = [
    { id: 'overview', label: '治理概览', short: 'OV', group: '平台', title: '治理概览', sub: '活跃会话、KHS 健康、池容量、配额与审批积压' },
    { id: 'org', label: '组织与设备', short: 'OR', group: '平台', title: '组织、成员与设备', sub: '角色与启停用、OIDC 登录策略、设备准入与吊销' },
    { id: 'workers', label: '执行端与 Worker', short: 'WK', group: '执行面', title: '执行端与 Worker 池', sub: '注册表、池容量与排队、drain 与契约闸门' },
    { id: 'capabilities', label: '能力与路由', short: 'RT', group: '执行面', title: '能力注册表与路由', sub: 'trustLevel × 放置标签，未注册能力 fail-closed' },
    { id: 'connectors', label: '连接器 / MCP', short: 'MC', group: '执行面', title: '连接器 / MCP', sub: 'MCP 命名空间、凭证只写不读、连接生命周期与成员授权' },
    { id: 'experts', label: '专家 / Agent', short: 'EX', group: '执行面', title: '专家 / 自定义 Agent', sub: '发布不可变版本快照，会话锁定版本；授权、使用量与下架' },
    { id: 'policies', label: '策略与 PEP', short: 'PL', group: '治理', title: '策略与 PEP', sub: 'DLP、工具审批、路由、出网、个人模式与版本回滚' },
    { id: 'gateway', label: '模型网关与配额', short: 'GW', group: '治理', title: '模型网关与配额', sub: '模型配置（含 Provider 接入）、配额、用量对账与留档分 Tab 呈现' },
    { id: 'sessions', label: '会话监管', short: 'SS', group: '治理', title: '会话监管', sub: 'managed 强审计与 local 弱投影，租约、强制停止、归档' },
    { id: 'audit', label: '审计与合规', short: 'AU', group: '证据', title: '审计与合规', sub: '强/弱证据查询、审批链还原、SIEM 导出' },
    { id: 'resources', label: '共享资源', short: 'RS', group: '证据', title: '共享资源治理', sub: '技能包/知识库/提示词资产、挂载策略与升级影响' },
    { id: 'approvals', label: '审批与产物', short: 'AP', group: '运行', title: '审批与产物治理', sub: '审批队列与超时 fail-closed、Artifact 保留与清理' },
    { id: 'system', label: '系统与运维', short: 'SY', group: '运行', title: '系统与运维', sub: 'KHS、契约测试与升级闸门、降级状态与系统设置' },
    { id: 'boundary', label: '权限边界', short: 'BD', group: '运行', title: '管理台权限边界', sub: '只读、不可编辑 transcript、密钥不可见' }
  ]

  var state = {
    token: null,
    meta: null,
    me: null,
    route: 'overview',
    cache: {},
    gatewayTab: 'models',
    sessionFilters: {},
    auditFilters: {},
    deviceVersion: '',
    simResult: null,
    degraded: 'normal',
    shellReady: false
  }

  var $ = function (sel, root) {
    return (root || document).querySelector(sel)
  }

  // ── 基础工具 ────────────────────────────────────────────────────────────

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /** 长地址省略中间部分，保留可辨识的头尾。 */
  function mid(text, max) {
    var value = String(text || '')
    if (value.length <= max) return value
    var head = Math.ceil((max - 1) / 2)
    var tail = Math.floor((max - 1) / 2)
    return value.slice(0, head) + '…' + value.slice(value.length - tail)
  }

  function n(value) {
    if (value === null || value === undefined || value === '') return '—'
    var number = Number(value)
    if (!isFinite(number)) return String(value)
    return number.toLocaleString('zh-CN')
  }

  function pct(value) {
    if (value === null || value === undefined || !isFinite(Number(value))) return '—'
    return (Math.round(Number(value) * 1000) / 10).toFixed(1) + '%'
  }

  function fmt(iso) {
    if (!iso) return '—'
    var date = new Date(iso)
    if (isNaN(date.getTime())) return String(iso)
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  function ago(iso) {
    if (!iso) return '—'
    var time = Date.parse(iso)
    if (isNaN(time)) return '—'
    var delta = Math.max(0, Date.now() - time)
    var minutes = Math.floor(delta / 60000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return minutes + ' 分钟前'
    var hours = Math.floor(minutes / 60)
    if (hours < 24) return hours + ' 小时前'
    return Math.floor(hours / 24) + ' 天前'
  }

  function duration(seconds) {
    if (seconds === null || seconds === undefined) return '—'
    var value = Number(seconds)
    if (!isFinite(value)) return '—'
    if (value < 60) return Math.round(value) + ' 秒'
    if (value < 3600) return Math.round(value / 60) + ' 分钟'
    return (Math.round((value / 3600) * 10) / 10) + ' 小时'
  }

  function bytes(value) {
    var size = Number(value) || 0
    if (size < 1024) return size + ' B'
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
    if (size < 1024 * 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB'
    return (size / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  }

  function badge(text, tone) {
    return '<span class="badge ' + (tone || 'neutral') + '">' + esc(text) + '</span>'
  }

  function modeBadge(mode) {
    return mode === 'local' ? badge('local · 弱审计', 'weak') : badge('managed', 'info')
  }

  function evidenceBadge(evidence) {
    if (evidence === 'weak') return badge('弱证据', 'weak')
    return badge('强证据', 'strong')
  }

  function gradeBadge(session) {
    if (session.mode === 'local') return badge('弱投影 · 不可信', 'weak')
    if (session.auditGrade === 'weak') return badge('弱证据', 'weak')
    return badge('强审计', 'strong')
  }

  function weightTone(weight) {
    return weight === 'high' ? 'danger' : weight === 'medium' ? 'warn' : 'neutral'
  }

  function roleBadge(role) {
    var tone = role === 'owner' ? 'info' : role === 'admin' ? 'ok' : role === 'member' ? 'neutral' : 'neutral'
    return badge(role, tone)
  }

  function resultBadge(result) {
    if (result === 'success' || result === 'allowed') return badge(result === 'success' ? '成功' : '放行', 'ok')
    if (result === 'denied') return badge('拒绝', 'danger')
    return badge('失败', 'warn')
  }

  function bar(value, max, tone) {
    var ratio = max > 0 ? Math.min(1, Number(value) / Number(max)) : 0
    var width = Math.max(0, Math.round(ratio * 1000) / 10)
    return (
      '<div class="bar"><span class="' +
      (tone || (ratio > 0.9 ? 'danger' : ratio > 0.7 ? 'warn' : 'ok')) +
      '" style="width:' +
      width +
      '%"></span></div>'
    )
  }

  function stat(label, value, sub, tone) {
    return (
      '<div class="stat ' +
      (tone || '') +
      '"><div class="label">' +
      esc(label) +
      '</div><div class="value">' +
      value +
      '</div><div class="sub">' +
      (sub || '') +
      '</div></div>'
    )
  }

  function card(title, desc, body, actions) {
    return (
      '<section class="card"><div class="card-head"><div class="grow"><div class="t">' +
      esc(title) +
      '</div>' +
      (desc ? '<div class="d">' + esc(desc) + '</div>' : '') +
      '</div>' +
      (actions ? '<div class="btn-group">' + actions + '</div>' : '') +
      '</div><div class="card-body">' +
      body +
      '</div></section>'
    )
  }

  function cardPlain(title, desc, body, actions) {
    return (
      '<section class="card"><div class="card-head"><div class="grow"><div class="t">' +
      esc(title) +
      '</div>' +
      (desc ? '<div class="d">' + esc(desc) + '</div>' : '') +
      '</div>' +
      (actions ? '<div class="btn-group">' + actions + '</div>' : '') +
      '</div><div class="card-body tight">' +
      body +
      '</div></section>'
    )
  }

  function table(headers, rows, options) {
    options = options || {}
    if (!rows || rows.length === 0) {
      return (
        '<div class="empty"><b>' +
        esc(options.emptyTitle || '暂无数据') +
        '</b><p>' +
        esc(options.emptyText || '') +
        '</p>' +
        (options.emptyAction || '') +
        '</div>'
      )
    }
    var head = headers
      .map(function (item) {
        return typeof item === 'string' ? '<th>' + esc(item) + '</th>' : '<th>' + esc(item.label) + '</th>'
      })
      .join('')
    var body = rows
      .map(function (row) {
        var attrs = row.attrs ? ' ' + row.attrs : ''
        return '<tr' + attrs + '>' + row.cells.map(function (cell) {
          return '<td>' + (cell === undefined || cell === null ? '—' : cell) + '</td>'
        }).join('') + '</tr>'
      })
      .join('')
    return (
      '<div class="table-wrap"><table class="data"><thead><tr>' +
      head +
      '</tr></thead><tbody>' +
      body +
      '</tbody></table></div>'
    )
  }

  function kv(pairs) {
    return (
      '<dl class="kv">' +
      pairs
        .map(function (pair) {
          return '<dt>' + esc(pair[0]) + '</dt><dd>' + (pair[1] || '—') + '</dd>'
        })
        .join('') +
      '</dl>'
    )
  }

  function pageHead(title, sub, actions) {
    return (
      '<div class="page-head"><div class="titles"><h1>' +
      esc(title) +
      '</h1><p>' +
      esc(sub) +
      '</p></div>' +
      (actions ? '<div class="actions">' + actions + '</div>' : '') +
      '</div>'
    )
  }

  function emptyBlock(title, text, action) {
    return (
      '<div class="empty"><b>' +
      esc(title) +
      '</b><p>' +
      esc(text) +
      '</p>' +
      (action || '') +
      '</div>'
    )
  }

  function routeMeta(id) {
    for (var i = 0; i < ROUTES.length; i += 1) if (ROUTES[i].id === id) return ROUTES[i]
    return ROUTES[0]
  }

  function routeFromHash() {
    var raw = String(location.hash || '').replace(/^#\/?/, '')
    for (var i = 0; i < ROUTES.length; i += 1) if (ROUTES[i].id === raw) return raw
    return 'overview'
  }

  // ── API ────────────────────────────────────────────────────────────────

  function ApiError(message, status, code, detail) {
    var error = new Error(message)
    error.status = status
    error.code = code
    error.detail = detail
    return error
  }

  async function api(path, options) {
    options = options || {}
    var headers = { accept: 'application/json' }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (state.token) headers.authorization = 'Bearer ' + state.token
    var response = await fetch(API + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    })
    var text = await response.text()
    var data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch (error) {
        data = { error: { message: text } }
      }
    }
    if (!response.ok) {
      if (response.status === 401 && !options.noAuth) handleUnauthorized()
      var payload = data && data.error ? data.error : {}
      throw ApiError(payload.message || response.statusText || '请求失败', response.status, payload.code || 'HTTP_' + response.status, payload.detail)
    }
    return data
  }

  function handleUnauthorized() {
    sessionStorage.removeItem(TOKEN_KEY)
    state.token = null
    state.me = null
    state.shellReady = false
    renderLogin('登录已失效，请重新输入管理令牌。')
  }

  function toast(message, kind) {
    var root = $('#toast-root')
    if (!root) return
    var el = document.createElement('div')
    el.className = 'toast ' + (kind || 'ok')
    el.innerHTML = '<span class="tag">' + (kind === 'err' ? '失败' : '完成') + '</span><div>' + esc(message) + '</div>'
    root.appendChild(el)
    setTimeout(function () {
      el.style.opacity = '0'
      el.style.transform = 'translateY(4px)'
      el.style.transition = 'opacity .18s ease, transform .18s ease'
      setTimeout(function () { el.remove() }, 200)
    }, 3600)
  }

  function fail(error) {
    var message = error && error.message ? error.message : String(error)
    if (error && error.code) message = error.code + ' · ' + message
    toast(message, 'err')
  }

  // ── 登录 ────────────────────────────────────────────────────────────────

  function renderLogin(message) {
    state.shellReady = false
    var meta = state.meta || {}
    var accounts = meta.devAccounts || []
    var points = (meta.boundary || [
      '策略在控制面单点执法，管理台不提供绕过审批的通道。',
      'local 会话只展示弱投影，并明确标注不可信。',
      '所有监管操作留痕，审计只追加不可改。'
    ])
      .slice(0, 3)
      .map(function (text) {
        return '<div><span class="dot"></span><span>' + esc(text) + '</span></div>'
      })
      .join('')
    var devBlock = accounts.length
      ? '<div class="hint">开发模式演示令牌（仅本地；设置 <code>POBUDDY_ADMIN_TOKEN</code> 后自动关闭）<div class="dev-tokens">' +
        accounts
          .map(function (account) {
            return (
              '<button type="button" class="dev-token" data-token="' +
              esc(account.token) +
              '"><span>' +
              esc(account.name) +
              ' · ' +
              esc(account.role) +
              '</span><code>' +
              esc(account.token) +
              '</code></button>'
            )
          })
          .join('') +
        '</div></div>'
      : '<div class="hint">使用企业 OIDC 派发的管理令牌。令牌不存在于 URL、LocalStorage 或日志中。</div>'

    $('#app').innerHTML =
      '<div class="login">' +
      '<aside class="login-aside">' +
      '<div><div class="brand-mark"><span class="mark">P</span><span class="word">POBUDDY / DSH</span></div>' +
      '<h1>脑集中，手分布。<br/>治理在服务端闭环。</h1>' +
      '<p>管理台只读观察会话投影，负责策略、配额、审计与审批；不提供编辑 transcript、伪造租约或绕过审批的能力。</p>' +
      '<div class="login-points">' +
      points +
      '</div></div>' +
      '<footer>单提交线 · 强/弱证据分离 · 凭证不出网关</footer>' +
      '</aside>' +
      '<main class="login-main"><div class="login-card">' +
      '<div class="split between"><h2>管理控制台</h2>' + badge('v' + esc(meta.version || '0.1.0'), 'neutral') + '</div>' +
      '<div class="sub">DSH ' + esc(meta.dshVersion || '0.3.0-rc.4') + ' · 内网部署</div>' +
      '<form id="login-form"><div class="field"><label for="token">管理令牌</label>' +
      '<input id="token" name="token" type="password" autocomplete="current-password" placeholder="pb_… 或 break-glass token" required /></div>' +
      (message ? '<div class="alert critical"><span class="icon">!</span><div class="body"><b>无法登录</b><p>' + esc(message) + '</p></div></div>' : '') +
      '<button class="btn primary" type="submit" style="justify-content:center;padding:9px">进入管理台</button></form>' +
      devBlock +
      '</div></main></div>'

    var form = $('#login-form')
    form.addEventListener('submit', function (event) {
      event.preventDefault()
      var token = $('#token').value.trim()
      if (!token) return
      doLogin(token).catch(function (error) {
        renderLogin((error && error.message) || '令牌无效')
      })
    })
    Array.prototype.forEach.call(document.querySelectorAll('[data-token]'), function (button) {
      button.addEventListener('click', function () {
        $('#token').value = button.getAttribute('data-token')
        $('#token').focus()
      })
    })
  }

  async function doLogin(token) {
    var result = await api('/auth/login', { method: 'POST', body: { token: token }, noAuth: true })
    state.token = token
    state.me = { principal: result.principal, permissions: result.permissions, boundary: result.boundary }
    state.meta = Object.assign({}, state.meta, { devTokens: result.devTokens })
    sessionStorage.setItem(TOKEN_KEY, token)
    state.cache = {}
    state.shellReady = false
    ensureShell()
    if (!location.hash) location.hash = '#/overview'
    await renderRoute()
  }

  // ── 壳层 ────────────────────────────────────────────────────────────────

  function ensureShell() {
    if (!state.me) return
    if (state.shellReady) return
    var groups = []
    ROUTES.forEach(function (route) {
      var group = groups[groups.length - 1]
      if (!group || group.name !== route.group) groups.push({ name: route.group, items: [route] })
      else group.items.push(route)
    })
    var nav = groups
      .map(function (group) {
        return (
          '<div class="nav-group">' + esc(group.name) + '</div>' +
          group.items
            .map(function (route) {
              return (
                '<a href="#/' +
                route.id +
                '" data-route="' +
                route.id +
                '"><span class="glyph">' +
                route.short +
                '</span><span>' +
                esc(route.label) +
                '</span></a>'
              )
            })
            .join('')
        )
      })
      .join('')
    var principal = state.me.principal
    $('#app').innerHTML =
      '<div class="shell">' +
      '<aside class="sidebar"><div class="brand"><span class="mark">P</span><div><span class="name">POBUDDY</span><span class="ver">企业 Agent 管控台</span></div></div>' +
      '<nav class="nav">' + nav + '</nav>' +
      '<div class="sidebar-foot">单提交线 · 强/弱证据分离<br/>审计 append-only，不提供删除入口。</div></aside>' +
      '<div class="main"><header class="topbar">' +
      '<div class="crumb"><span class="title" id="page-title">治理概览</span><span class="sub" id="page-sub"></span></div>' +
      '<div class="spacer"></div>' +
      '<span class="env-badge" id="env-badge"><span class="dot"></span><span id="env-text">DSH ' + esc((state.meta && state.meta.dshVersion) || '') + '</span></span>' +
      '<div class="user-chip"><span class="avatar">' + esc(principal.name.slice(0, 1)) + '</span><span class="who"><b>' + esc(principal.name) + '</b><span>' + esc(principal.role) + (principal.breakGlass ? ' · break-glass' : '') + '</span></span>' +
      '<button class="btn ghost sm" data-action="logout" title="退出">退出</button></div>' +
      '</header><div class="content" id="content"></div></div></div>'
    state.shellReady = true
    markActiveNav(state.route)
  }

  function markActiveNav(route) {
    Array.prototype.forEach.call(document.querySelectorAll('.nav a[data-route]'), function (link) {
      link.classList.toggle('active', link.getAttribute('data-route') === route)
    })
  }

  function updateTopbar(meta) {
    var title = $('#page-title')
    var sub = $('#page-sub')
    if (title) title.textContent = meta.title
    if (sub) sub.textContent = meta.sub
  }

  function updateEnv() {
    var badgeEl = $('#env-badge')
    var textEl = $('#env-text')
    if (!badgeEl || !textEl) return
    var degraded = state.degraded
    badgeEl.className = 'env-badge' + (degraded === 'read-only' ? ' danger' : degraded === 'degraded' ? ' warn' : '')
    textEl.textContent =
      (degraded === 'normal' ? '正常运行' : degraded === 'read-only' ? '只读降级' : '降级运行') +
      ' · DSH ' +
      ((state.meta && state.meta.dshVersion) || '')
  }

  // ── 路由渲染 ────────────────────────────────────────────────────────────

  function skeleton() {
    return '<div class="loading"><div class="skeleton"></div><div class="skeleton" style="height:220px"></div><div class="skeleton" style="height:120px"></div></div>'
  }

  async function renderRoute() {
    if (!state.me) return
    var route = routeFromHash()
    state.route = route
    markActiveNav(route)
    var meta = routeMeta(route)
    updateTopbar(meta)
    var content = $('#content')
    if (!content) return
    content.innerHTML = skeleton()
    try {
      var data = await loadRoute(route)
      if (state.route !== route) return
      state.cache[route] = data
      if (route === 'overview' && data && data.degraded) {
        state.degraded = data.degraded
        updateEnv()
      }
      content.innerHTML = viewFor(route, data)
    } catch (error) {
      if (state.route !== route) return
      content.innerHTML =
        '<div class="error-box"><h3>加载失败</h3><p>' +
        esc((error && error.code ? error.code + ' · ' : '') + (error && error.message ? error.message : String(error))) +
        '</p><div style="margin-top:12px"><button class="btn" data-action="refresh">重试</button></div></div>'
    }
  }

  async function loadRoute(route) {
    if (route === 'overview') return api('/overview')
    if (route === 'org') return { members: await api('/members'), devices: await api('/devices') }
    if (route === 'workers') return api('/workers')
    if (route === 'capabilities') return api('/capabilities')
    if (route === 'connectors') return api('/connectors')
    if (route === 'experts') return api('/experts')
    if (route === 'policies') return api('/policies')
    if (route === 'gateway') {
      var gateway = await api('/gateway')
      var reconciliation = await api('/reconciliation')
      return { gateway: gateway, reconciliation: reconciliation }
    }
    if (route === 'sessions') return api('/sessions' + queryString(state.sessionFilters))
    if (route === 'audit') {
      var audit = await api('/audit' + queryString(Object.assign({ limit: '100' }, state.auditFilters)))
      var compliance = await api('/reports/compliance')
      var exportsList = await api('/audit/exports')
      return { audit: audit, compliance: compliance, exports: exportsList.exports, filters: state.auditFilters }
    }
    if (route === 'resources') {
      var resourceData = await api('/resources')
      var skillCatalog = await api('/skills')
      return Object.assign({}, resourceData, { skillCatalog: skillCatalog })
    }
    if (route === 'approvals') return { approvals: await api('/approvals'), artifacts: await api('/artifacts') }
    if (route === 'system') return api('/system')
    if (route === 'boundary') return api('/boundary')
    throw new Error('unknown route ' + route)
  }

  function queryString(params) {
    var parts = []
    Object.keys(params || {}).forEach(function (key) {
      var value = params[key]
      if (value === undefined || value === null || value === '' || value === false) return
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value === true ? '1' : value))
    })
    return parts.length ? '?' + parts.join('&') : ''
  }

  function viewFor(route, data) {
    if (route === 'overview') return viewOverview(data)
    if (route === 'org') return viewOrg(data)
    if (route === 'workers') return viewWorkers(data)
    if (route === 'capabilities') return viewCapabilities(data)
    if (route === 'connectors') return viewConnectors(data)
    if (route === 'experts') return viewExperts(data)
    if (route === 'policies') return viewPolicies(data)
    if (route === 'gateway') return viewGateway(data)
    if (route === 'sessions') return viewSessions(data)
    if (route === 'audit') return viewAudit(data)
    if (route === 'resources') return viewResources(data)
    if (route === 'approvals') return viewApprovals(data)
    if (route === 'system') return viewSystem(data)
    if (route === 'boundary') return viewBoundary(data)
    return ''
  }

  // ── 概览 ────────────────────────────────────────────────────────────────

  function viewOverview(d) {
    var s = d.sessions || {}
    var k = d.khs || {}
    var w = d.workers || {}
    var a = d.approvals || {}
    var quotaMax = 0
    ;(d.quotas || []).forEach(function (q) {
      if (q.utilization > quotaMax) quotaMax = q.utilization
    })
    var highRatio = s.managed ? (s.highCompliance || 0) / s.managed : 0
    var alerts = d.alerts || []
    var alertHtml = alerts.length
      ? alerts
          .map(function (alert) {
            return (
              '<div class="alert ' +
              (alert.severity === 'critical' ? 'critical' : alert.severity === 'warning' ? 'warning' : 'info') +
              '"><span class="icon">' +
              (alert.severity === 'critical' ? '!' : alert.severity === 'warning' ? '!' : 'i') +
              '</span><div class="body"><b>' +
              esc(alert.title) +
              '</b><p>' +
              esc(alert.detail) +
              '</p></div><a class="link" href="' +
              esc(alert.link) +
              '">查看</a></div>'
            )
          })
          .join('<div style="height:6px"></div>')
      : '<div class="alert info"><span class="icon">i</span><div class="body"><b>没有未处理告警</b><p>KHS、租约、worker 契约与 egress 探测均未触发阈值。</p></div></div>'

    var poolRows = (w.pools || [])
      .map(function (pool) {
        return (
          '<div style="padding:9px 0;border-bottom:1px solid #eef1f6"><div class="split between" style="margin-bottom:5px">' +
          '<span><b>' + esc(pool.name) + '</b> <span class="muted small">' + esc(pool.kind) + '</span></span>' +
          '<span class="muted small num">' + n(pool.used) + ' / ' + n(pool.capacity) + ' 槽 · 队列 ' + n(pool.queue) + '</span>' +
          '</div>' + bar(pool.used, pool.capacity, pool.draining ? 'warn' : '') + '</div>'
        )
      })
      .join('')

    var quotaRows = (d.quotas || [])
      .map(function (q) {
        return (
          '<div class="bar-row" style="margin:9px 0"><span class="label">' +
          esc(q.scope + ':' + q.subject) +
          '</span>' + bar(q.utilization, 1, q.utilization > 0.8 ? 'danger' : '') +
          '<span class="value">' + pct(q.utilization) + '</span></div>'
        )
      })
      .join('')

    var consumerRows = (d.topConsumers || []).map(function (item) {
      return { cells: [esc(item.name), '<span class="mono">' + esc(item.owner) + '</span>', '<span class="num">' + n(item.tokens) + '</span>', '<span class="num">' + n(item.requests) + '</span>'] }
    })

    var providerRows = (d.providers && d.providers.total ? d.providers.total : 0)
      ? []
      : []
    var latest = d.contracts && d.contracts.latest

    return (
      pageHead('治理概览', '强管控闭环：会话单事实源、策略服务端执法、审计为架构副产品。', '<button class="btn" data-action="refresh">刷新</button>') +
      (d.degraded !== 'normal'
        ? '<div class="alert critical" style="margin-bottom:14px"><span class="icon">!</span><div class="body"><b>控制面处于' +
          (d.degraded === 'read-only' ? '只读降级' : '降级') +
          '</b><p>只读模式下新建会话与提交输入会被拒绝（ADMIN_READ_ONLY）。处理路径见「系统与运维」。</p></div><a class="link" href="#/system">前往处理</a></div>'
        : '') +
      '<div class="grid grid-6" style="margin-bottom:14px">' +
      stat('活跃会话', n(s.active) + '<small>/ ' + n(s.total) + '</small>', 'managed ' + n(s.managed) + ' · local ' + n(s.local)) +
      stat('KHS 健康', k.healthy ? badge('正常', 'ok') : badge('只读', 'danger'), '活跃内核 ' + n(k.activeSessions) + ' / ' + n(k.maxActiveSessions)) +
      stat('Worker 池', n(w.accepting) + '<small>/ ' + n(w.online) + ' 可接单</small>', '排队会话 ' + n(w.queue) + ' · 契约阻止 ' + n(w.contractBlocked)) +
      stat('审批积压', n(a.pending), a.oldestAgeSeconds === null || a.oldestAgeSeconds === undefined ? '暂无待审批' : '最老 ' + duration(a.oldestAgeSeconds), a.pending > 0 ? 'warn' : '') +
      stat('高合规占比', s.managed ? pct(highRatio) : '—', '已标注 ' + n(s.highCompliance) + ' 个会话') +
      stat('配额压力', quotaMax > 0 ? pct(quotaMax) : '0%', n((d.quotas || []).length) + ' 条配额策略', quotaMax > 0.8 ? 'warn' : '') +
      '</div>' +
      '<div class="grid grid-main">' +
      '<div class="stack">' +
      card('会话与审计等级', 'managed 强审计 / local 弱投影 / 不可信数量', '<div class="stack" style="gap:10px">' +
        '<div class="bar-row"><span class="label">managed 强审计</span>' + bar(s.managed, s.total, 'ok') + '<span class="value">' + n(s.managed) + '</span></div>' +
        '<div class="bar-row"><span class="label">local 弱投影</span>' + bar(s.local, s.total, 'warn') + '<span class="value">' + n(s.local) + '</span></div>' +
        '<div class="bar-row"><span class="label">不可信投影</span>' + bar((d.auditGrades || {}).untrusted, s.total, 'danger') + '<span class="value">' + n((d.auditGrades || {}).untrusted) + '</span></div>' +
        '<div class="banner weak" style="margin-top:4px">弱证据不可当强证据使用：local 会话只展示元数据，不声称内容审计闭环。</div></div>') +
      card('执行池容量', '容量、使用与排队（连接即状态）', poolRows || emptyBlock('暂无执行池', '在「执行端与 Worker」中登记池与 worker。')) +
      card('配额消耗', '按策略维度（org / member / model）', quotaRows || emptyBlock('暂无配额策略', '在「模型网关与配额」中设置配额。')) +
      cardPlain('高用量成员', '按会话累计 token（含输入/输出）', table(['成员', 'ID', 'Tokens', '请求'], consumerRows, { emptyTitle: '暂无用量', emptyText: '完成一次 turn 后此处出现累计用量。' })) +
      '</div>' +
      '<div class="stack">' +
      card('告警与处置', '可跳转对应详情', alertHtml) +
      card('契约与 Provider', '升级闸门与凭证状态', kv([
        ['DSH 当前版本', '<span class="mono">' + esc(d.dshVersion) + '</span>'],
        ['最近契约测试', latest ? badge(latest.status === 'passed' ? '通过' : latest.status === 'failed' ? '失败' : '运行中', latest.status === 'passed' ? 'ok' : 'danger') + ' <span class="muted small">' + esc(latest.candidateVersion) + '</span>' : '—'],
        ['升级状态', d.contracts && d.contracts.blocked ? badge('已阻止', 'danger') : badge('未阻止', 'ok')],
        ['Provider 异常', n((d.providers || {}).unhealthy) + ' / ' + n((d.providers || {}).total)],
        ['Egress 24h 拒绝', n((d.egress || {}).denied24h)]
      ]) + '<div class="btn-group" style="margin-top:12px"><a class="btn sm" href="#/system">契约与升级</a><a class="btn sm" href="#/gateway">模型网关</a><a class="btn sm" href="#/audit">审计查询</a></div>') +
      card('管理台边界', '只读监管，不替代成员操作', '<div class="small muted" style="line-height:1.75">管理台可只读查看 managed 会话投影，但不能替成员提交输入、编辑 transcript、伪造租约或替审批人放行。所有监管操作都会生成审计事件。</div><div style="margin-top:10px"><a class="btn sm" href="#/boundary">查看完整边界</a></div>') +
      '</div></div>'
    )
  }

  // ── 组织与设备 ──────────────────────────────────────────────────────────

  function viewOrg(d) {
    var members = (d.members && d.members.members) || []
    var identity = (d.members && d.members.identity) || {}
    var devices = (d.devices && d.devices.devices) || []
    var enrollments = (d.devices && d.devices.enrollments) || []
    var versions = (d.devices && d.devices.versions) || {}
    var shownDevices = state.deviceVersion
      ? devices.filter(function (device) { return device.version === state.deviceVersion })
      : devices
    var active = members.filter(function (m) { return m.status === 'active' }).length
    var admins = members.filter(function (m) { return m.role === 'admin' || m.role === 'owner' }).length
    var memberRows = members.map(function (member) {
      return {
        cells: [
          '<div class="cell-main">' + esc(member.name) + '</div><div class="cell-sub">' + esc(member.email) + '</div>',
          roleBadge(member.role),
          member.status === 'active' ? badge('启用', 'ok') : badge('停用', 'neutral'),
          member.lastLoginAt ? esc(ago(member.lastLoginAt)) : '<span class="muted">从未登录</span>',
          member.hasToken ? '<span class="mono small">' + esc(member.tokenHint || '') + '</span>' : '<span class="muted small">无本地令牌</span>',
          '<button class="btn sm" data-action="edit-member" data-id="' + esc(member.id) + '">编辑</button>'
        ]
      }
    })
    var deviceRows = shownDevices.map(function (device) {
      return {
        cells: [
          '<div class="cell-main">' + esc(device.name) + '</div><div class="cell-sub">' + esc(device.kind) + ' · ' + esc(device.os || '') + '</div>',
          device.status === 'online' ? badge('在线', 'ok') : device.status === 'revoked' ? badge('已吊销', 'danger') : badge('离线', 'neutral'),
          '<span class="mono small">' + esc(device.version) + '</span>',
          esc(device.memberName || device.memberId),
          device.lastSeenAt ? esc(ago(device.lastSeenAt)) : '—',
          '<span class="mono small">' + esc(device.certificateFingerprint || '—') + '</span>',
          device.status === 'revoked'
            ? '<span class="muted small">强制下线</span>'
            : '<button class="btn sm danger" data-action="revoke-device" data-id="' + esc(device.id) + '" data-name="' + esc(device.name) + '">吊销</button>'
        ]
      }
    })
    var enrollmentRows = enrollments.map(function (item) {
      return {
        cells: [
          '<span class="mono">' + esc(item.code) + '</span>',
          esc(item.memberId),
          esc(item.name),
          esc(item.kind),
          item.status === 'pending' ? badge('待审批', 'warn') : item.status === 'approved' ? badge('已批准', 'ok') : item.status === 'denied' ? badge('已拒绝', 'danger') : badge('已过期', 'neutral'),
          esc(fmt(item.expiresAt)),
          item.status === 'pending'
            ? '<div class="btn-group"><button class="btn sm" data-action="approve-enrollment" data-code="' + esc(item.code) + '">批准</button><button class="btn sm danger" data-action="deny-enrollment" data-code="' + esc(item.code) + '">拒绝</button></div>'
            : '—'
        ]
      }
    })
    var versionChips = Object.keys(versions)
      .sort()
      .map(function (version) {
        return '<span class="chip">' + esc(version) + '<b>' + n(versions[version]) + '</b></span>'
      })
      .join('')
    var versionOptions = Object.keys(versions)
      .sort()
      .map(function (version) {
        return '<option value="' + esc(version) + '"' + (state.deviceVersion === version ? ' selected' : '') + '>' + esc(version) + '</option>'
      })
      .join('')

    return (
      pageHead('组织、成员与设备', '角色变更与设备吊销全部审计；身份配置不显示密钥明文。', '<button class="btn" data-action="edit-identity">身份与会话策略</button><button class="btn primary" data-action="add-member">新增成员</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('成员', n(members.length), '启用 ' + n(active)) +
      stat('管理员', n(admins), 'owner + admin') +
      stat('在线设备', n((d.devices && d.devices.online) || 0), '共 ' + n(devices.length) + ' 台') +
      stat('待审批授权码', n(enrollments.filter(function (e) { return e.status === 'pending' }).length), '30 分钟内有效') +
      '</div>' +
      '<div class="grid grid-main">' +
      cardPlain('成员与角色', 'role 变更写入审计；最后一名 owner 不可降级', table(['成员', '角色', '状态', '最后登录', '本地令牌', ''], memberRows, { emptyTitle: '暂无成员' }), '<button class="btn sm" data-action="add-member">新增</button>') +
      '<div class="stack">' +
      card('身份与登录策略', 'OIDC 客户端密钥只显示“已配置”', kv([
        ['OIDC Issuer', '<span class="mono small">' + esc(identity.oidcIssuer || '—') + '</span>'],
        ['Client ID', '<span class="mono small">' + esc(identity.oidcClientId || '—') + '</span>'],
        ['Client Secret', identity.oidcClientSecretSet ? badge('已配置（不可见）', 'ok') : badge('未配置', 'warn')],
        ['允许域', '<div class="chips">' + (identity.allowedEmailDomains || []).map(function (domain) { return '<span class="chip">' + esc(domain) + '</span>' }).join('') + '</div>'],
        ['MFA', identity.mfaRequired ? badge('强制', 'ok') : badge('未强制', 'warn')],
        ['登录方式', identity.passwordLoginEnabled ? '本地密码 + OIDC' : '仅 OIDC'],
        ['会话 TTL', n(identity.sessionTtlMinutes) + ' 分钟']
      ]) + '<div class="banner weak" style="margin-top:12px">管理台只保存配置状态；密钥由 Vault 托管，不进入台账与接口响应。</div>') +
      card('版本碎片', '按设备版本聚合，便于定位滞后执行端', versionChips || '<span class="muted small">暂无设备</span>') +
      '</div></div>' +
      '<div style="height:14px"></div>' +
      cardPlain('设备与准入', state.deviceVersion ? '当前只看版本 ' + state.deviceVersion + '（' + shownDevices.length + ' 台）' : '吊销后设备强制下线；重新接入必须重新审批', table(['设备', '状态', '版本', '绑定成员', '最后在线', '证书指纹', '操作'], deviceRows, {
        emptyTitle: '暂无设备',
        emptyText: '批准授权码后会生成设备台账。',
        emptyAction: '<div style="margin-top:12px"><button class="btn primary sm" data-action="enroll-device">生成设备授权码</button></div>'
      }), '<form id="device-filter" class="inline-form"><div class="field small-field"><select name="version"><option value="">全部版本</option>' + versionOptions + '</select></div><button class="btn sm" type="submit">筛选</button></form>') +
      '<div style="height:14px"></div>' +
      cardPlain('设备授权码', '一次性授权码，30 分钟过期', table(['授权码', '成员', '设备名', '类型', '状态', '过期时间', ''], enrollmentRows, { emptyTitle: '暂无授权码', emptyText: '生成授权码后在此审批。' }))
    )
  }

  // ── Worker ──────────────────────────────────────────────────────────────

  function viewWorkers(d) {
    var workers = d.workers || []
    var pools = d.pools || []
    var waiting = d.waiting || []
    var accepting = workers.filter(function (w) { return w.canAccept }).length
    var blocked = workers.filter(function (w) { return w.contractStatus !== 'passed' }).length
    var poolCards = pools
      .map(function (pool) {
        return (
          '<section class="card"><div class="card-head"><div class="grow"><div class="t">' + esc(pool.name) + ' <span class="muted small">' + esc(pool.kind) + '</span></div>' +
          '<div class="d">公平性 ' + esc(pool.fairness) + ' · 排队上限 ' + n(pool.queueLimit) + ' · 超时 ' + duration(pool.queueTimeoutSeconds) + '</div></div>' +
          (pool.draining ? badge('drain 中', 'warn') : badge('接单中', 'ok')) + '</div>' +
          '<div class="card-body"><div class="split between small" style="margin-bottom:6px"><span class="muted">容量 ' + n(pool.used) + ' / ' + n(pool.capacity) + '</span><span class="muted">在线 ' + n(pool.onlineWorkers) + ' / ' + n(pool.workers) + '</span></div>' +
          bar(pool.used, pool.capacity, pool.draining ? 'warn' : '') +
          '<div class="chips" style="margin-top:10px">' +
          (pool.egressAllowlist && pool.egressAllowlist.length
            ? pool.egressAllowlist.map(function (host) { return '<span class="chip">' + esc(host) + '</span>' }).join('')
            : '<span class="chip">无 egress 白名单</span>') +
          (pool.imagePolicy ? '<span class="chip">镜像 ' + esc(pool.imagePolicy) + '</span>' : '') +
          '</div>' +
          '<div class="btn-group" style="margin-top:12px"><button class="btn sm" data-action="edit-pool" data-id="' + esc(pool.id) + '">编辑</button>' +
          '<button class="btn sm ' + (pool.draining ? '' : 'danger') + '" data-action="toggle-pool-drain" data-id="' + esc(pool.id) + '" data-drain="' + (pool.draining ? 'false' : 'true') + '">' + (pool.draining ? '恢复接单' : '暂停接单') + '</button></div>' +
          '</div></section>'
        )
      })
      .join('')
    var workerRows = workers.map(function (worker) {
      return {
        cells: [
          '<div class="cell-main">' + esc(worker.name) + '</div><div class="cell-sub mono">' + esc(worker.id) + '</div>',
          esc(worker.kind) + '<div class="cell-sub">' + esc(worker.poolId) + '</div>',
          worker.status === 'online' ? badge('在线', 'ok') : worker.status === 'draining' ? badge('drain 中', 'warn') : badge('离线', 'neutral'),
          worker.contractStatus === 'passed' ? badge('通过', 'ok') : worker.contractStatus === 'failed' ? badge('失败', 'danger') : badge('待测', 'warn'),
          '<span class="num">' + n(worker.used) + ' / ' + n(worker.capacity) + '</span><div class="cell-sub">pending ' + n(worker.pendingCalls) + ' · 租约 ' + n(worker.leases) + '</div>',
          '<span class="mono small">' + esc(worker.version) + '</span><div class="cell-sub">' + esc(worker.dshVersion) + '</div>',
          worker.lastHeartbeatAt ? esc(ago(worker.lastHeartbeatAt)) : '—',
          '<div class="cell-sub">' + esc(worker.contractNote || '') + '</div>',
          '<div class="btn-group">' +
            (worker.status === 'online'
              ? '<button class="btn sm" data-action="drain-worker" data-id="' + esc(worker.id) + '">drain</button>'
              : worker.status === 'draining'
                ? '<button class="btn sm" data-action="resume-worker" data-id="' + esc(worker.id) + '">恢复</button>'
                : '') +
            '<button class="btn sm danger" data-action="decommission-worker" data-id="' + esc(worker.id) + '" data-name="' + esc(worker.name) + '">下线</button>' +
            '</div>'
        ]
      }
    })
    var waitingRows = waiting.map(function (item) {
      return {
        cells: [
          '<span class="mono">' + esc(item.sessionId) + '</span>',
          esc(item.owner),
          esc(item.reason),
          esc(item.targetPool || '—'),
          'generation ' + n(item.pendingTasks.generation) + ' · tool ' + n(item.pendingTasks.tool)
        ]
      }
    })

    return (
      pageHead('执行端与 Worker 池', '连接即状态、断连即下线；契约未通过或加载 kernel 包一律禁止接单。', '<button class="btn" data-action="add-pool">新建执行池</button><button class="btn primary" data-action="register-worker">登记 Worker</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('Worker 总数', n(workers.length), '在线 ' + n(workers.filter(function (w) { return w.status === 'online' }).length)) +
      stat('可接单', n(accepting), '契约通过且未 drain') +
      stat('契约阻止', n(blocked), blocked > 0 ? '失败/待测禁止接单' : '全部通过', blocked > 0 ? 'warn' : '') +
      stat('等待队列', n(waiting.length), 'waiting_worker 会话') +
      '</div>' +
      '<div class="grid grid-2" style="margin-bottom:14px">' + (poolCards || emptyBlock('暂无执行池', '先创建桌面/容器/SSH 池。')) + '</div>' +
      cardPlain('Worker 注册表', '标签、能力、容量、契约与心跳', table(['Worker', '类型 / 池', '状态', '契约', '容量', '版本', '心跳', '接单判定', ''], workerRows, {
        emptyTitle: '暂无 Worker',
        emptyText: '瘦执行端应主动外连注册；当前台账支持手工登记用于联调。'
      })) +
      '<div style="height:14px"></div>' +
      cardPlain('waiting_worker 会话', '不静默改派；原因与目标池可见', table(['会话', 'Owner', '原因', '目标池', '任务'], waitingRows, {
        emptyTitle: '没有等待中的会话',
        emptyText: '只有出现无法路由的 tool task 时才会进入等待队列。'
      })) +
      '<div class="banner weak" style="margin-top:14px">drain 完成前不可下线：pending call 或租约未释放时 decommission 会被拒绝并留痕。</div>'
    )
  }

  // ── 能力与路由 ──────────────────────────────────────────────────────────

  function viewCapabilities(d) {
    var capabilities = d.capabilities || []
    var members = d.members || []
    var pools = d.pools || []
    var tools = d.tools || []
    var unregisteredTools = d.unregisteredTools || []
    var counts = { trusted: 0, code: 0, device: 0 }
    capabilities.forEach(function (cap) {
      counts[cap.trustLevel] = (counts[cap.trustLevel] || 0) + 1
    })
    var rows = capabilities.map(function (cap) {
      return {
        cells: [
          '<div class="cell-main mono">' + esc(cap.name) + '</div><div class="cell-sub">v' + esc(cap.version) + '</div>',
          cap.trustLevel === 'trusted' ? badge('trusted', 'ok') : cap.trustLevel === 'code' ? badge('code', 'warn') : badge('device', 'info'),
          cap.enabled ? badge('启用', 'ok') : badge('禁用', 'danger'),
          '<div class="chips">' + (cap.allowedPools.length ? cap.allowedPools.map(function (pool) { return '<span class="chip">' + esc(pool) + '</span>' }).join('') : '<span class="chip">—</span>') + '</div>',
          cap.allowDesktop ? badge('桌面', 'neutral') : '',
          cap.allowSsh ? badge('SSH', 'neutral') : '',
          esc(cap.denyReason || '—'),
          '<button class="btn sm" data-action="edit-capability" data-name="' + esc(cap.name) + '">编辑</button>'
        ]
      }
    })
    var sim = state.simResult
    var simHtml = sim
      ? '<div class="stack" style="gap:10px"><div class="split between"><b>' + (sim.result.allowed ? badge('允许', 'ok') : badge('拒绝', 'danger')) + ' <span class="mono small">' + esc(sim.input.capability) + '</span></div><span class="muted small">策略版本 v' + n(sim.result.policyVersion) + '</span></div>' +
        '<div class="small">' + esc(sim.result.reason) + '</div>' +
        kv([['目标', sim.result.target.kind === 'none' ? '—' : esc(sim.result.target.kind) + ' · ' + esc(sim.result.target.workerId || sim.result.target.poolId || '')], ['上下文', esc(sim.input.mode) + ' / ' + esc(sim.input.complianceTier) + ' / ' + esc(sim.input.pool || '默认池')]]) +
        '<div class="chips">' + sim.result.decisions.map(function (check) { return '<span class="chip">' + (check.ok ? '✓ ' : '✕ ') + esc(check.check) + '</span>' }).join('') + '</div>' +
        '<div class="small muted">' + sim.result.decisions.map(function (check) { return esc(check.check + ': ' + check.detail) }).join('<br/>') + '</div></div>'
      : '<div class="muted small">输入能力与会话上下文，预览路由结果与拒绝原因。模拟不改变任何会话状态，但会写入审计。</div>'

    var alignment = tools.length === 0
      ? '<div class="banner weak"><span>当前部署未登记任何工具（<span class="mono">POBUDDY_TOOLS</span> 为空）：会话无法声明工具。先部署侧登记（<span class="mono">POBUDDY_TOOLS</span> 或连接器），再回到本页登记能力。</span></div>'
      : unregisteredTools.length === 0
        ? '<div class="banner strong"><span>部署工具 ' + n(tools.length) + ' 个，均已在治理侧登记能力。</span></div>'
        : '<div class="banner danger"><span>部署侧已登记但治理侧缺能力：' + unregisteredTools.map(function (tool) { return '<span class="mono">' + esc(tool) + '</span>' }).join('、') +
          '。会话声明这些工具后，执行会按 <span class="mono">CAPABILITY_NOT_REGISTERED</span> fail-closed 拒绝；部署目录里没有的工具则更早一步，创建会话就报 <span class="mono">unknown tools</span>。修复：在「登记能力」为每个工具补一条 <span class="mono">trusted</span> 记录，或从部署侧移除该工具。</span></div>'

    return (
      pageHead('能力注册表与路由', '路由 = 能力信任级别 × 放置标签，均为服务端策略，永远不是模型参数。', '<button class="btn primary" data-action="add-capability">登记能力</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('能力总数', n(capabilities.length), '部署工具 ' + n(tools.length) + ' · 未登记能力 ' + n(unregisteredTools.length)) +
      stat('trusted', n(counts.trusted), '进程内强审计') +
      stat('code', n(counts.code), '沙箱容器') +
      stat('device', n(counts.device), '桌面 / 无头 / SSH') +
      '</div>' +
      '<div style="margin-bottom:14px">' + alignment + '</div>' +
      cardPlain('能力清单', '版本、信任级别、放置标签与拒绝原因', table(['能力', '信任级别', '状态', '允许放置', '桌面', 'SSH', '拒绝原因', ''], rows, {
        emptyTitle: '暂无能力',
        emptyText: '未登记的能力一律拒绝，不会隐式回退到任意执行端。'
      })) +
      '<div style="height:14px"></div>' +
      '<div class="grid grid-main">' +
      card('路由模拟', '输入能力 + 会话上下文，预览放置与拒绝原因', '<form id="simulate-form" class="stack" style="gap:10px">' +
        '<div class="field"><label>能力</label><select name="capability">' + capabilities.map(function (cap) { return '<option value="' + esc(cap.name) + '">' + esc(cap.name) + ' · ' + esc(cap.trustLevel) + '</option>' }).join('') + '</select></div>' +
        '<div class="form-grid two" style="gap:10px">' +
        '<div class="field"><label>执行模式</label><select name="mode"><option value="managed">managed</option><option value="local">local（弱审计）</option></select></div>' +
        '<div class="field"><label>合规档位</label><select name="complianceTier"><option value="standard">standard</option><option value="high">high（强制容器/禁桌面）</option></select></div>' +
        '<div class="field"><label>放置池</label><select name="pool"><option value="">默认池</option>' + pools.map(function (pool) { return '<option value="' + esc(pool.id) + '">' + esc(pool.name) + ' · ' + esc(pool.kind) + '</option>' }).join('') + '</select></div>' +
        '<div class="field"><label>桌面归属</label><select name="desktop"><option value="">不限定</option>' + members.map(function (m) { return '<option value="' + esc(m.id) + '">' + esc(m.name) + '</option>' }).join('') + '</select></div>' +
        '</div><button class="btn primary" type="submit">运行模拟</button></form>') +
      card('模拟结果', '策略版本与逐条检查', simHtml) +
      '</div>' +
      '<div class="banner weak" style="margin-top:14px">高合规：device 能力不允许桌面/SSH/local 承接；code 强制容器 + egress 白名单；trusted 在控制面进程内执行并保留强审计。</div>'
    )
  }

  // ── 连接器 / MCP ────────────────────────────────────────────────────────

  function connectorStatusBadge(connected, status) {
    if (connected) return badge('已连接', 'ok')
    if (status === 'error') return badge('连接错误', 'danger')
    return badge('未连接', 'neutral')
  }

  function connectorScope(connector) {
    var visibility = connector.visibility || {}
    if (visibility.allMembers) return badge('全员', 'info')
    var names = (visibility.memberIds || []).map(function (id) { return connectorMemberName(id) })
    var teams = (visibility.teamIds || []).length
    var parts = []
    if (names.length) parts.push(names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 人' : ''))
    if (teams) parts.push(teams + ' 个团队')
    return parts.length ? '<span class="small">' + esc(parts.join(' · ')) + '</span>' : badge('未授权', 'warn')
  }

  function viewConnectors(d) {
    var connectors = d.connectors || []
    var connectedCount = 0
    var toolCount = 0
    var disabledCount = 0
    connectors.forEach(function (connector) {
      if (connector.connected) connectedCount += 1
      if (!connector.enabled) disabledCount += 1
      toolCount += connector.toolCount || 0
    })
    var canWrite = connectorWritable()
    var createButton = '<button class="btn primary" data-action="connector-create">登记连接器</button>'
    var rows = connectors.map(function (connector) {
      var toggle = connector.connected
        ? '<button class="btn sm" data-action="connector-disconnect" data-id="' + esc(connector.id) + '" data-name="' + esc(connector.name) + '">断开</button>'
        : '<button class="btn sm" data-action="connector-connect" data-id="' + esc(connector.id) + '" data-name="' + esc(connector.name) + '">连接</button>'
      var secretButton = canWrite
        ? '<button class="btn sm" data-action="connector-secret" data-id="' + esc(connector.id) + '">凭证</button>'
        : ''
      var probeTone = String(connector.lastProbeResult || '').indexOf('ok') === 0
      return {
        cells: [
          '<div class="cell-main">' + esc(connector.name) + (connector.enabled ? '' : ' ' + badge('停用', 'danger')) + '</div>' +
            '<div class="cell-sub mono">' + esc(connector.serverName) + ' · ' + esc(connector.id) + '</div>',
          (connector.transport === 'stdio' ? badge('stdio', 'neutral') : badge('HTTP', 'info')) +
            '<div class="cell-sub mono">' + esc(mid(connector.transport === 'stdio' ? connector.command || '—' : connector.url || '—', 30)) + '</div>',
          connectorStatusBadge(connector.connected, connector.status),
          '<span class="num">' + n(connector.toolCount) + '</span><div class="cell-sub muted">共 ' + n((connector.tools || []).length) + '</div>',
          connectorScope(connector),
          connector.credentialHint
            ? '<span class="mono small">' + esc(connector.credentialHint) + '</span><div class="cell-sub muted">' + (connector.credentialUpdatedAt ? ago(connector.credentialUpdatedAt) : '') + '</div>'
            : badge('未配置', 'warn'),
          connector.lastProbeAt
            ? (probeTone ? badge('通过', 'ok') : badge('失败', 'danger')) + '<div class="cell-sub muted">' + ago(connector.lastProbeAt) + '</div>'
            : '<span class="muted">—</span>',
          '<div class="btn-group">' +
            '<button class="btn sm" data-action="connector-probe" data-id="' + esc(connector.id) + '">测试</button>' +
            toggle +
            secretButton +
            '<button class="btn sm" data-action="connector-detail" data-id="' + esc(connector.id) + '">详情</button>' +
            '</div>'
        ]
      }
    })
    return (
      pageHead(
        '连接器 / MCP',
        '外部工具经 MCP 接入：命名空间映射、凭证只写不读、连接生命周期与成员授权都由服务端执法。',
        (canWrite ? createButton : '') + '<button class="btn" data-action="refresh">刷新</button>'
      ) +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('连接器', n(connectors.length), 'stdio 与 streamable-http') +
      stat('已连接', n(connectedCount), '断开后调用返回结构化失败') +
      stat('可用工具', n(toolCount), '模型可见名 mcp__&lt;server&gt;__&lt;tool&gt;') +
      stat('已停用', n(disabledCount), '停用即 fail-closed') +
      '</div>' +
      cardPlain('连接器清单', '状态、工具数、授权范围与最近探测；凭证明文不出服务端', table(['连接器', '传输', '状态', '工具', '授权', '凭证', '最近探测', ''], rows, {
        emptyTitle: '暂无连接器',
        emptyText: '登记 MCP server 后先录入凭证、测试连接，再连接以登记工具能力。',
        emptyAction: canWrite ? '<div style="margin-top:12px"><button class="btn primary sm" data-action="connector-create">登记连接器</button></div>' : ''
      })) +
      '<div style="height:14px"></div>' +
      card(
        '安全边界',
        '凭证明文只存在于 SecretStore；管理台、端侧与审计只出现末 4 位提示。',
        '<div class="small muted" style="line-height:1.8">stdio 命令必须命中部署白名单 <span class="mono">POBUDDY_MCP_ALLOWED_COMMANDS</span>（逗号分隔，缺省只允许 <span class="mono">node</span>），<span class="mono">cwd</span> 必须是绝对路径；streamable-http 只接受 <span class="mono">https://</span> 或本机回环地址。停用、吊销或删除连接器会先断开底层连接，再把对应工具能力置为禁用。</div>'
      ) +
      '<div class="banner weak" style="margin-top:14px">工具级令牌按调用签发、60 秒内一次性消费；审计只记录 tokenId，不记录令牌本身。成员在端侧断开只影响本人，下一次工具受理即按 CONNECTOR_NOT_AUTHORIZED 拒绝。</div>'
    )
  }

  // ── 专家 / 自定义 Agent ─────────────────────────────────────────────────

  function expertStatusBadge(status) {
    if (status === 'published') return badge('已发布', 'ok')
    if (status === 'draft') return badge('草稿', 'warn')
    return badge('已下架', 'neutral')
  }

  function expertScope(expert, members) {
    var visibility = expert.visibility || {}
    if (visibility.allMembers) return badge('全员', 'info')
    var names = (visibility.memberIds || []).map(function (id) {
      var found = findById(members, id)
      return found ? found.name : id
    })
    var teams = (visibility.teamIds || []).length
    var parts = []
    if (names.length) parts.push(names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 人' : ''))
    if (teams) parts.push(teams + ' 个团队')
    return parts.length ? '<span class="small">' + esc(parts.join(' · ')) + '</span>' : badge('未授权', 'warn')
  }

  function expertWritable() {
    var permissions = (state.me && state.me.permissions) || []
    return permissions.indexOf('experts:write') !== -1
  }

  function expertPublishable() {
    var permissions = (state.me && state.me.permissions) || []
    return permissions.indexOf('experts:publish') !== -1
  }

  function viewExperts(d) {
    var experts = d.experts || []
    var members = d.members || []
    var stats = d.stats || {}
    var canWrite = expertWritable()
    var canPublish = expertPublishable()
    var createButton = canWrite
      ? '<button class="btn primary" data-action="expert-create">创建专家</button>'
      : ''
    var rows = experts.map(function (expert) {
      var config = expert.config || {}
      var versions = expert.versions || []
      var actions =
        '<div class="btn-group">' +
        '<button class="btn sm" data-action="expert-detail" data-id="' + esc(expert.id) + '">详情</button>' +
        (canPublish && expert.status !== 'offline'
          ? '<button class="btn sm" data-action="expert-publish" data-id="' + esc(expert.id) + '">发布</button>'
          : '') +
        (canWrite && expert.status === 'draft'
          ? '<button class="btn sm" data-action="expert-edit" data-id="' + esc(expert.id) + '">编辑</button>'
          : '') +
        (canPublish && expert.status === 'published'
          ? '<button class="btn sm danger" data-action="expert-offline" data-id="' + esc(expert.id) + '" data-name="' + esc(expert.displayName) + '">下架</button>'
          : '') +
        (canWrite
          ? '<button class="btn sm" data-action="expert-visibility" data-id="' + esc(expert.id) + '">授权</button>' +
            '<button class="btn sm" data-action="expert-order" data-id="' + esc(expert.id) + '">排序</button>'
          : '') +
        (canWrite && expert.status === 'draft' && versions.length === 0
          ? '<button class="btn sm danger" data-action="expert-delete" data-id="' + esc(expert.id) + '" data-name="' + esc(expert.displayName) + '">删除</button>'
          : '') +
        '</div>'
      return {
        cells: [
          '<div class="cell-main">' + esc(expert.displayName) + (expert.featured ? ' ' + badge('推荐', 'info') : '') + '</div>' +
            '<div class="cell-sub mono">' + esc(expert.name) + ' · ' + esc(expert.id) + '</div>',
          esc(expert.category || '—') +
            '<div class="cell-sub small">' + esc((expert.tags || []).join(' · ') || '无标签') + '</div>',
          expertStatusBadge(expert.status) + '<div class="cell-sub small">' + esc(expert.ownerName || expert.ownerId) + '</div>',
          '<span class="mono">v' + esc(expert.publishedVersion || expert.version) + '</span>' +
            '<div class="cell-sub small">历史 ' + n(versions.length) + ' 个</div>',
          esc(expert.modelDisplayName || config.modelId || '—') +
            '<div class="cell-sub small">技能 ' + n((config.skills || []).length) + ' · 工具 ' + n((config.tools || []).length) + ' · 知识 ' + n((config.knowledge || []).length) + '</div>',
          expertScope(expert, members),
          '<span class="num">' + n(expert.sessionCount) + '</span><div class="cell-sub small">' + n(expert.uniqueMemberCount) + ' 人用过</div>',
          actions
        ]
      }
    })
    return (
      pageHead(
        '专家 / 自定义 Agent',
        '专家 = 系统提示 + 模型 + 工具/技能/知识绑定；发布生成不可变版本，会话创建时锁定版本。',
        createButton + '<button class="btn" data-action="refresh">刷新</button>'
      ) +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('专家', n(stats.total || experts.length), '草稿 ' + n(stats.draft) + ' · 已下架 ' + n(stats.offline)) +
      stat('已发布', n(stats.published), '仅已发布且授权的专家进入广场') +
      stat('会话绑定', n(stats.sessions), '每次创建会话累加') +
      stat('领域', n((d.categories || []).length), (d.categories || []).slice(0, 3).join(' · ') || '—') +
      '</div>' +
      cardPlain('专家清单', '版本快照、绑定资源、授权范围与使用量', table(['专家', '领域', '状态', '版本', '绑定', '授权', '使用', ''], rows, {
        emptyTitle: '暂无专家',
        emptyText: '创建专家后先保存草稿，再发布并授权；未发布或未授权的专家不会进入端侧广场。',
        emptyAction: canWrite ? '<div style="margin-top:12px"><button class="btn primary sm" data-action="expert-create">创建专家</button></div>' : ''
      })) +
      '<div style="height:14px"></div>' +
      card(
        '生命周期与安全边界',
        '发布即冻结；下架只影响新会话；端侧不返回他人系统提示与授权名单。',
        '<div class="small muted" style="line-height:1.8">草稿可自由编辑，已发布专家修改配置必须发布新版本（原地覆盖会返回 <span class="mono">ADMIN_CONFLICT</span>）。会话 Document 记录 <span class="mono">expert.id + version</span>，升级与下架不改变已有会话。绑定技能必须是已发布且成员被授权的技能；绑定工具必须命中部署工具目录。删除只允许从未发布过的草稿。</div>'
      ) +
      '<div class="banner weak" style="margin-top:14px">使用统计按会话创建累加（<span class="mono">expert.bind</span> 审计）；越权使用、下架后创建等拒绝都会写 <span class="mono">expert.use</span> denied 审计。</div>'
    )
  }

  // ── 策略 ────────────────────────────────────────────────────────────────

  function viewPolicies(d) {
    var policies = d.policies || {}
    var members = d.members || []
    var memberName = function (id) {
      var found = members.filter(function (m) { return m.id === id })[0]
      return found ? found.name : id
    }
    var rules = policies.dlp || []
    var approval = policies.approval || {}
    var routing = policies.routing || {}
    var egress = policies.egress || {}
    var personal = policies.personal || {}
    var high = routing.highCompliance || {}
    var versions = d.versions || []
    var dlpRows = rules.map(function (rule) {
      return {
        cells: [
          '<div class="cell-main">' + esc(rule.name) + '</div><div class="cell-sub mono">' + esc(rule.id) + '</div>',
          rule.scope === 'context-pre' ? badge('上下文前置', 'info') : badge('工具输出', 'neutral'),
          '<span class="mono small">' + esc(rule.pattern) + '</span>',
          rule.action === 'block' ? badge('阻断', 'danger') : badge('脱敏', 'warn'),
          badge(rule.severity, weightTone(rule.severity)),
          rule.enabled ? badge('启用', 'ok') : badge('停用', 'neutral'),
          rule.falsePositiveAppeal ? badge('可申诉', 'info') : '—',
          '<div class="btn-group"><button class="btn sm" data-action="edit-dlp" data-id="' + esc(rule.id) + '">编辑</button>' +
          '<button class="btn sm" data-action="toggle-dlp" data-id="' + esc(rule.id) + '" data-enabled="' + (rule.enabled ? 'false' : 'true') + '">' + (rule.enabled ? '停用' : '启用') + '</button>' +
          '<button class="btn sm danger" data-action="delete-dlp" data-id="' + esc(rule.id) + '" data-name="' + esc(rule.name) + '">删除</button></div>'
        ]
      }
    })
    var versionRows = versions.map(function (version) {
      return {
        cells: [
          '<span class="mono">v' + n(version.version) + '</span>' + (version.active ? ' ' + badge('生效中', 'ok') : ''),
          '<span class="mono small">' + esc(String(version.checksum || '').slice(0, 16)) + '…</span>',
          esc(version.message),
          esc(version.createdBy),
          esc(fmt(version.createdAt)),
          version.active ? '—' : '<button class="btn sm" data-action="rollback-policy" data-version="' + n(version.version) + '">回滚到此版本</button>'
        ]
      }
    })

    return (
      pageHead('策略与 PEP', '策略变更即生成不可变版本；审批超时与未登记能力都 fail-closed。', '<button class="btn" data-action="test-dlp">DLP 试跑</button><button class="btn primary" data-action="add-dlp">新增 DLP 规则</button>') +
      cardPlain('DLP / 注入规则', '上下文前置拦截与工具输出脱敏', table(['规则', '作用域', '模式', '动作', '级别', '状态', '申诉', ''], dlpRows, {
        emptyTitle: '暂无 DLP 规则',
        emptyText: '没有规则时内容原样进入上下文；建议至少配置私钥与注入语句阻断。'
      })) +
      '<div style="height:14px"></div>' +
      '<div class="grid grid-2">' +
      card('工具审批策略', '审批人、代理人与超时 fail-closed', kv([
        ['启用', approval.enabled ? badge('是', 'ok') : badge('否', 'danger')],
        ['需审批信任级别', '<div class="chips">' + (approval.requireFor || []).map(function (level) { return '<span class="chip">' + esc(level) + '</span>' }).join('') + '</div>'],
        ['工具模式', '<div class="chips">' + (approval.toolPatterns || []).map(function (pattern) { return '<span class="chip">' + esc(pattern) + '</span>' }).join('') + '</div>'],
        ['审批人', (approval.approvers || []).map(memberName).join('、') || '—'],
        ['代理人', Object.keys(approval.delegates || {}).map(function (id) { return esc(memberName(id) + ' → ' + (approval.delegates[id] || []).map(memberName).join('、')) }).join('；') || '—'],
        ['超时', duration(approval.timeoutSeconds) + ' · ' + (approval.timeoutAction === 'deny' ? badge('拒绝', 'danger') : badge('放行', 'danger'))]
      ]), '<button class="btn sm" data-action="edit-approval">编辑</button>') +
      card('路由策略', '高合规档位与 fail-closed', kv([
        ['fail-closed', routing.failClosed ? badge('强制', 'ok') : badge('关闭', 'danger')],
        ['默认拒绝', routing.defaultDeny ? badge('是', 'ok') : badge('否', 'danger')],
        ['高合规强制容器', high.forceContainer ? badge('是', 'ok') : badge('否', 'warn')],
        ['高合规 egress 白名单', high.egressAllowlist ? badge('强制', 'ok') : badge('否', 'warn')],
        ['允许桌面承接', high.allowDesktop ? badge('是', 'warn') : badge('否', 'ok')],
        ['允许 SSH 承接', high.allowSsh ? badge('是', 'warn') : badge('否', 'ok')],
        ['允许 local', high.allowLocal ? badge('是', 'danger') : badge('否', 'ok')]
      ]), '<button class="btn sm" data-action="edit-routing">编辑</button>') +
      card('出网策略', '容器强制白名单；设备类仅审批 + 审计', kv([
        ['容器模式', badge(egress.containerMode || 'allowlist', 'ok')],
        ['设备模式', badge(egress.deviceMode || 'approval-audit', 'warn')],
        ['设备网络边界', egress.deviceBoundaryEnforced ? badge('强制', 'ok') : badge('不承诺强制', 'warn')],
        ['容器白名单', '<div class="chips">' + (egress.containerAllowlist || []).map(function (host) { return '<span class="chip">' + esc(host) + '</span>' }).join('') + '</div>']
      ]) + '<form id="egress-probe" class="inline-form" style="margin-top:12px"><div class="field"><label>探测目标主机</label><input name="host" placeholder="registry.npmjs.org" required /></div><button class="btn sm" type="submit">探测</button></form>', '<button class="btn sm" data-action="edit-egress">编辑</button>') +
      card('个人模式治理', '默认关闭；开启需白名单与显式确认', kv([
        ['全局开关', personal.enabled ? badge('开启', 'warn') : badge('关闭', 'ok')],
        ['白名单', (personal.allowedMembers || []).map(memberName).join('、') || '<span class="muted">空（等于无人可用）</span>'],
        ['要求本人设备', personal.requiresOwnDevice ? badge('是', 'ok') : badge('否', 'warn')],
        ['审计等级', badge('local = 弱投影', 'weak')]
      ]), '<button class="btn sm" data-action="edit-personal">编辑</button>') +
      '</div>' +
      '<div style="height:14px"></div>' +
      cardPlain('策略版本与生效', '每次变更生成版本；回滚也生成新版本并审计', table(['版本', '校验和', '说明', '操作人', '时间', ''], versionRows, {
        emptyTitle: '暂无策略版本'
      }))
    )
  }

  // ── 网关与配额 ──────────────────────────────────────────────────────────

  var GATEWAY_TABS = [
    { id: 'models', label: '模型配置' },
    { id: 'quotas', label: '配额' },
    { id: 'usage', label: '用量与对账' },
    { id: 'settings', label: '留档与凭证' }
  ]

  function activeGatewayTab() {
    for (var i = 0; i < GATEWAY_TABS.length; i += 1) {
      if (GATEWAY_TABS[i].id === state.gatewayTab) return state.gatewayTab
    }
    return 'models'
  }

  function tabBar(items, active, action) {
    return (
      '<div class="tabs">' +
      items
        .map(function (item) {
          return (
            '<button type="button"' +
            (item.id === active ? ' class="active"' : '') +
            ' data-action="' +
            esc(action) +
            '" data-id="' +
            esc(item.id) +
            '">' +
            esc(item.label) +
            '</button>'
          )
        })
        .join('') +
      '</div>'
    )
  }

  function viewGateway(d) {
    var gateway = d.gateway || {}
    var active = activeGatewayTab()
    var headActions =
      active === 'models'
        ? '<button class="btn" data-action="model-preview">按成员预览</button><button class="btn primary" data-action="create-model">新建模型配置</button>'
        : active === 'quotas'
          ? '<button class="btn" data-action="check-quota">配额预演</button><button class="btn primary" data-action="edit-quota">新增配额</button>'
          : active === 'usage'
            ? '<button class="btn" data-action="report-usage">上报网关计数</button>'
            : '<button class="btn" data-action="edit-archive">留档设置</button>'

    return (
      pageHead('模型网关与配额', '模型字段与 Provider 接入合并为一个对象维护；配额、用量与留档分 Tab 呈现。密钥只写不读。', headActions) +
      tabBar(GATEWAY_TABS, active, 'gateway-tab') +
      '<div class="stack">' +
      (active === 'models'
        ? gatewayModelsTab(gateway)
        : active === 'quotas'
          ? gatewayQuotasTab(gateway)
          : active === 'usage'
            ? gatewayUsageTab(d)
            : gatewaySettingsTab(gateway)) +
      '</div>'
    )
  }

  /** 模型配置 Tab：模型目录与 Provider 合并成一张表，一行一个可编辑对象。 */
  function gatewayModelsTab(gateway) {
    var providers = gateway.providers || []
    var models = gateway.models || []
    var readyCount = providers.filter(function (provider) { return provider.ready }).length
    var enabledModels = models.filter(function (model) { return model.status === 'enabled' })
    var unauthorized = models.filter(function (model) {
      return !(model.visibility && model.visibility.allMembers) && !((model.visibility && model.visibility.memberIds) || []).length
    }).length

    var rows = models.map(function (model) {
      var provider = findById(providers, model.providerId)
      var visibility = model.visibility || { allMembers: false, memberIds: [] }
      var visibilityText = visibility.allMembers
        ? '全员可见'
        : (visibility.memberIds || []).length > 0
          ? '指定 ' + n(visibility.memberIds.length) + ' 人'
          : '未授权'
      var visibilityBadge = visibility.allMembers ? badge(visibilityText, 'ok') : visibilityText === '未授权' ? badge(visibilityText, 'warn') : badge(visibilityText, 'neutral')
      var capability = [model.supportsTools ? '工具' : null, model.supportsReasoning ? '推理' : null, model.supportsVision ? '视觉' : null].filter(Boolean)
      var providerCell = provider
        ? '<div class="cell-main">' + esc(provider.name) + '</div>' +
          '<div class="cell-sub mono" title="' + esc(provider.baseUrl) + '">' + esc(mid(provider.baseUrl || '—', 32)) + '</div>' +
          '<div class="cell-sub">' + (provider.apiKeyHint ? '<span class="mono small">' + esc(provider.apiKeyHint) + '</span>' : badge('未配置密钥', 'warn')) + '</div>'
        : badge('接入缺失', 'danger')
      var statusCell =
        (model.status === 'enabled' ? badge('启用', 'ok') : model.status === 'deprecated' ? badge('弃用', 'warn') : badge('停用', 'neutral')) +
        (provider ? ' ' + (provider.status === 'enabled' ? badge('接入启用', 'ok') : badge('接入停用', 'neutral')) : '')
      var readyCell = model.ready
        ? badge('就绪', 'ok')
        : '<span title="' + esc(model.readyNote) + '">' + badge(model.readyNote || '未就绪', 'warn') + '</span>'
      var healthCell = provider
        ? '<span title="' + esc(provider.lastError || '') + '">' +
          (provider.health === 'ok' ? badge('ok', 'ok') : provider.health === 'degraded' ? badge('异常', 'danger') : badge('未检查', 'neutral')) +
          '</span>' +
          '<div class="cell-sub">' + (provider.lastCheckedAt ? esc(ago(provider.lastCheckedAt)) : '—') + '</div>'
        : '<span class="muted">—</span>'
      var modelButtons =
        '<button class="btn sm" data-action="edit-model" data-id="' + esc(model.id) + '">编辑</button>' +
        '<button class="btn sm" data-action="model-visibility" data-id="' + esc(model.id) + '">可见性</button>' +
        '<button class="btn sm" data-action="model-status" data-id="' + esc(model.id) + '">状态</button>'
      var providerButtons = provider
        ? '<button class="btn sm" data-action="test-provider" data-id="' + esc(provider.id) + '">测试</button>' +
          '<button class="btn sm" data-action="rotate-secret" data-id="' + esc(provider.id) + '">密钥</button>' +
          '<button class="btn sm" data-action="toggle-provider" data-id="' + esc(provider.id) + '" data-status="' + esc(provider.status) + '">' + (provider.status === 'enabled' ? '停用接入' : '恢复接入') + '</button>'
        : ''
      return {
        cells: [
          '<div class="cell-main mono">' + esc(model.id) + '</div><div class="cell-sub">' + esc(model.displayName) + '</div>',
          '<span class="mono small">' + esc(model.modelId || model.id) + '</span>',
          providerCell,
          '<span class="num">' + n(model.contextWindow) + '</span><div class="cell-sub">最大 ' + n(model.maxOutputTokens) + ' · 默认 ' + n(model.defaultMaxTokens) + '</div>',
          capability.length ? '<div class="chips">' + capability.map(function (item) { return '<span class="chip">' + esc(item) + '</span>' }).join('') + '</div>' : '<span class="muted">—</span>',
          visibilityBadge,
          statusCell,
          readyCell + '<div class="cell-sub">' + healthCell + '</div>',
          '<div class="btn-group">' + modelButtons + providerButtons + '</div>'
        ]
      }
    })

    return (
      '<div class="grid grid-2">' +
      stat('Provider 接入', n(providers.length), '就绪 ' + n(readyCount) + ' / ' + n(providers.length)) +
      stat('模型配置', n(models.length), '启用 ' + n(enabledModels.length) + ' · 未授权 ' + n(unauthorized)) +
      '</div>' +
      cardPlain('模型配置', '一行即一个对象：模型字段与 Provider 接入在同一表单编辑；接入未就绪时其模型不可用', table(['模型', 'API 模型 ID', 'Provider', '上下文 / 输出', '能力', '可见性', '状态', '就绪 / 健康', ''], rows, {
        emptyTitle: '暂无模型配置',
        emptyText: '新建模型配置时可直接填写 Provider 接入地址与密钥。',
        emptyAction: '<div style="margin-top:12px"><button class="btn sm primary" data-action="create-model">新建模型配置</button></div>'
      }), '<button class="btn sm" data-action="create-model">新建</button>')
    )
  }

  /** 配额 Tab：只放策略本身，用量在「用量与对账」Tab。 */
  function gatewayQuotasTab(gateway) {
    var quotas = gateway.quotas || []
    var rows = quotas.map(function (quota) {
      return {
        cells: [
          badge(quota.scope, 'neutral') + ' <span class="mono">' + esc(quota.subject) + '</span>' + (quota.orphan ? ' ' + badge(quota.orphanNote || '孤儿配额', 'warn') : ''),
          '<span class="num">' + n(quota.tokensPerMinute) + '</span>',
          '<span class="num">' + n(quota.tokensPerDay) + '</span>',
          '<span class="num">' + n(quota.concurrency) + ' / ' + n(quota.requestsPerSecond) + ' rps</span>',
          quota.onExceed === 'reject-429' ? badge('429 拒绝', 'danger') : badge('排队', 'warn'),
          '<div class="btn-group">' +
            '<button class="btn sm" data-action="edit-quota" data-id="' + esc(quota.id) + '">编辑</button>' +
            '<button class="btn sm danger" data-action="delete-quota" data-id="' + esc(quota.id) + '">删除</button>' +
          '</div>'
        ]
      }
    })

    return cardPlain('配额策略', 'org / member / session / model 维度；未配置时默认放行，超限返回 429，不伪装上下文溢出', table(['范围', 'Tokens/分', 'Tokens/日', '并发 / 速率', '超限行为', ''], rows, {
      emptyTitle: '暂无配额策略',
      emptyText: '未配置配额时默认放行。',
      emptyAction: '<div style="margin-top:12px"><button class="btn sm primary" data-action="edit-quota">新增配额</button></div>'
    }), '<button class="btn sm" data-action="edit-quota">新增</button>')
  }

  /** 用量 Tab：配额窗口用量与运行时/网关对账。 */
  function gatewayUsageTab(d) {
    var gateway = d.gateway || {}
    var quotas = gateway.quotas || []
    var reconciliation = d.reconciliation || { rows: [] }
    var alerts = (reconciliation.rows || []).filter(function (row) { return row.alert })

    var usageRows = quotas.map(function (quota) {
      var usage = quota.usage || {}
      return {
        cells: [
          badge(quota.scope, 'neutral') + ' <span class="mono">' + esc(quota.subject) + '</span>',
          '<span class="num">' + n(usage.tokensToday) + '</span><div class="cell-sub">日上限 ' + n(quota.tokensPerDay) + '</div>',
          '<span class="num">' + n(usage.tokensInWindow) + '</span><div class="cell-sub">分上限 ' + n(quota.tokensPerMinute) + '</div>',
          '<span class="num">' + n(usage.requests) + '</span>',
          '<div style="min-width:110px">' + bar(usage.utilization, 1, usage.utilization > 0.8 ? 'danger' : '') + '<div class="cell-sub">' + pct(usage.utilization) + ' / 日</div></div>'
        ]
      }
    })

    var reconRows = (reconciliation.rows || []).map(function (row) {
      return {
        cells: [
          '<span class="mono">' + esc(row.model) + '</span>',
          '<span class="num">' + n(row.runtimeTokens) + '</span>',
          '<span class="num">' + n(row.gatewayTokens) + '</span>',
          '<span class="num">' + n(row.diff) + '</span>',
          row.alert ? badge(row.diffPct + '% 超阈值', 'danger') : badge(row.diffPct + '%', 'ok'),
          row.reportedAt ? esc(ago(row.reportedAt)) : '—'
        ]
      }
    })

    return (
      '<div class="grid grid-2">' +
      stat('对账告警', n(alerts.length), '网关计数 vs 运行时上报', alerts.length > 0 ? 'warn' : '') +
      stat('配额窗口', n(quotas.length), '按日 / 按分滚动，不持久化') +
      '</div>' +
      cardPlain('配额用量', '只读投影：完成一次 turn 后累计，不在此扣减', table(['范围', '今日 Tokens', '窗口 Tokens', '请求', '利用率'], usageRows, {
        emptyTitle: '暂无用量',
        emptyText: '配置配额并完成一次 turn 后出现累计用量。'
      })) +
      cardPlain('用量对账', '差异超阈值告警，不静默吞掉', table(['模型', 'Runtime', 'Gateway', '差值', '判定', '上报时间'], reconRows, {
        emptyTitle: '暂无对账数据',
        emptyText: '网关计数通过「上报网关计数」写入；差异超过阈值会告警。'
      }), '<button class="btn sm" data-action="report-usage">上报网关计数</button>')
    )
  }

  /** 留档与凭证 Tab：与模型清单无关的治理设置。 */
  function gatewaySettingsTab(gateway) {
    var archive = gateway.archivePolicy || {}
    return (
      '<div class="grid grid-main">' +
      card('内容留档', '仅元数据 / 内容留档；加密位置', kv([
        ['模式', archive.mode === 'content' ? badge('内容留档', 'warn') : badge('仅元数据', 'ok')],
        ['存储', '<span class="mono small">' + esc(archive.storage) + '</span>'],
        ['位置', '<span class="mono small">' + esc(archive.location) + '</span>']
      ]) + '<div class="banner weak" style="margin-top:10px">留档内容不进入审计表；审计只记录事件与摘要。</div>', '<button class="btn sm" data-action="edit-archive">编辑</button>') +
      card('凭证边界', 'provider key 只在网关进程使用', kv([
        ['密钥存储', badge(gateway.secretStore === 'encrypted-file' ? '加密文件' : '内存（重启丢失）', gateway.secretStore === 'encrypted-file' ? 'ok' : 'warn')],
        ['网关地址', '<span class="mono small">' + esc(gateway.gatewayUrl || '未配置') + '</span>'],
        ['展示规则', '<span class="small">只显示末 4 位</span>']
      ]) + '<div class="banner weak" style="margin-top:10px">管理台不读取、不回显密钥明文；轮换后旧密钥立即失效。</div>') +
      '</div>'
    )
  }

  // ── 会话监管 ────────────────────────────────────────────────────────────

  function viewSessions(d) {
    var sessions = d.sessions || []
    var counts = d.counts || {}
    var f = state.sessionFilters
    var rows = sessions.map(function (session) {
      return {
        attrs: 'class="row-click" data-action="session-open" data-id="' + esc(session.sessionId) + '"',
        cells: [
          '<div class="cell-main mono">' + esc(session.sessionId) + '</div><div class="cell-sub">' + esc(session.ownerName) + ' · ' + esc(session.owner) + '</div>',
          modeBadge(session.mode),
          '<span class="mono small">' + esc(session.model) + '</span><div class="cell-sub">' + esc(session.status) + '</div>',
          session.complianceTier === 'high' ? badge('high', 'danger') : badge('standard', 'neutral'),
          gradeBadge(session),
          '<span class="num">' + n(session.headSeq) + '</span>',
          '<span class="num">' + n(session.pendingTasks.total) + '</span><div class="cell-sub">gen ' + n(session.pendingTasks.generation) + ' · tool ' + n(session.pendingTasks.tool) + '</div>',
          session.lease ? '<span class="mono small">' + esc(session.lease.owner) + '</span><div class="cell-sub">epoch ' + n(session.lease.epoch) + (session.lease.active ? '' : ' · 已过期') + '</div>' : '<span class="muted">—</span>',
          n(session.readonlyShares),
          esc(ago(session.updatedAt)),
          '<button class="btn sm" data-action="session-open" data-id="' + esc(session.sessionId) + '">查看</button>'
        ]
      }
    })

    return (
      pageHead('会话监管', '管理台只读投影；不能提交输入、编辑 transcript 或绕过写租约。', '<button class="btn" data-action="refresh">刷新</button>') +
      '<div class="chips" style="margin-bottom:12px">' +
      '<span class="chip">全部<b>' + n(counts.total) + '</b></span>' +
      '<span class="chip">managed<b>' + n(counts.managed) + '</b></span>' +
      '<span class="chip">local<b>' + n(counts.local) + '</b></span>' +
      '<span class="chip">高合规<b>' + n(counts.highCompliance) + '</b></span>' +
      '<span class="chip">等待<b>' + n(counts.waiting) + '</b></span>' +
      '<span class="chip">归档<b>' + n(counts.archived) + '</b></span>' +
      '</div>' +
      card('过滤', '按执行模式、审计等级、合规与等待状态筛选', '<form id="session-filter" class="inline-form">' +
        '<div class="field"><label>关键字</label><input name="q" value="' + esc(f.q || '') + '" placeholder="会话 / owner / 模型" /></div>' +
        '<div class="field small-field"><label>执行模式</label><select name="mode"><option value="">全部</option><option value="managed"' + (f.mode === 'managed' ? ' selected' : '') + '>managed</option><option value="local"' + (f.mode === 'local' ? ' selected' : '') + '>local</option></select></div>' +
        '<div class="field small-field"><label>状态</label><select name="status"><option value="">全部</option><option value="active"' + (f.status === 'active' ? ' selected' : '') + '>active</option><option value="idle"' + (f.status === 'idle' ? ' selected' : '') + '>idle</option><option value="archived"' + (f.status === 'archived' ? ' selected' : '') + '>archived</option></select></div>' +
        '<div class="field small-field"><label>审计等级</label><select name="auditGrade"><option value="">全部</option><option value="strong"' + (f.auditGrade === 'strong' ? ' selected' : '') + '>强</option><option value="weak"' + (f.auditGrade === 'weak' ? ' selected' : '') + '>弱</option></select></div>' +
        '<div class="field small-field"><label>合规</label><select name="compliance"><option value="">全部</option><option value="standard"' + (f.compliance === 'standard' ? ' selected' : '') + '>standard</option><option value="high"' + (f.compliance === 'high' ? ' selected' : '') + '>high</option></select></div>' +
        '<label class="check"><input type="checkbox" name="waiting"' + (f.waiting ? ' checked' : '') + '/>仅等待</label>' +
        '<label class="check"><input type="checkbox" name="readonly"' + (f.readonly ? ' checked' : '') + '/>有分享</label>' +
        '<button class="btn primary" type="submit">应用</button><button class="btn ghost" type="button" data-action="clear-session-filters">清空</button>' +
        '</form>') +
      '<div style="height:14px"></div>' +
      cardPlain('会话列表', 'managed 强审计；local 与会话内容只做弱投影', table(['会话', '模式', '模型', '合规', '审计等级', 'Head', 'Pending', '写租约', '分享', '更新', ''], rows, {
        emptyTitle: '暂无会话',
        emptyText: '通过控制面 POST /sessions 创建会话后，这里会出现只读监管视图。',
        emptyAction: '<div style="margin-top:12px"><a class="btn sm" href="#/boundary">查看管理台边界</a></div>'
      })) +
      '<div class="banner weak" style="margin-top:14px">local 会话：控制面只有元数据与弱投影，内容不落控制面，审计等级明确标注为不可信。</div>'
    )
  }

  async function openSession(id) {
    var pair = await Promise.all([
      api('/sessions/' + encodeURIComponent(id)),
      api('/sessions/' + encodeURIComponent(id) + '/projection?limit=200')
    ])
    var handle = openModal({
      title: '会话 ' + id,
      description: '只读投影 · 监管操作全部审计',
      size: 'xl',
      body: sessionPanelHtml(pair[0], pair[1]),
      footer: '<button class="btn" data-close>关闭</button>'
    })
    handle.backdrop.setAttribute('data-session-id', id)
  }

  function sessionPanelHtml(detail, projection) {
    var session = detail.session || {}
    var doc = detail.document || {}
    var lease = session.lease
    var tasks = detail.pendingTasks || []
    var shares = detail.shares || []
    var takeovers = detail.takeovers || []
    var mounts = detail.mounts || []
    var taskRows = tasks.map(function (task) {
      return { cells: ['<span class="mono small">' + esc(task.id) + '</span>', esc(task.kind), esc(task.status), n(task.attempts) + ' / ' + n(task.maxAttempts), esc(task.tool || '—'), esc(ago(task.updatedAt))] }
    })
    var shareRows = shares.map(function (share) {
      return {
        cells: [
          '<span class="mono small">' + esc(share.id) + '</span>',
          share.revokedAt ? badge('已撤销', 'neutral') : badge('有效', 'ok'),
          esc(share.watermark),
          esc(fmt(share.expiresAt)),
          '<button class="btn sm danger" data-action="revoke-share" data-session="' + esc(session.sessionId) + '" data-share="' + esc(share.id) + '">撤销</button>'
        ]
      }
    })
    var entries = (projection.entries || []).map(function (entry) {
      return {
        cells: [
          '<span class="mono small">#' + n(entry.seq) + '</span>',
          '<span class="mono small">' + esc(entry.type) + '</span>',
          '<div class="small">' + esc(entry.text || entry.summary || entry.reason || '') + '</div>',
          esc(fmt(entry.at))
        ]
      }
    })
    var takeoverSteps = takeovers.length
      ? takeovers.map(function (event) {
          return '<div class="step"><span class="dot"></span><div><div class="what">' + esc(event.summary) + '</div><div class="when">' + esc(event.actor.name) + ' · ' + esc(fmt(event.at)) + '</div></div></div>'
        }).join('')
      : '<div class="muted small">暂无接管记录。接管事件由控制面 watcher 上报后写入审计。</div>'

    return (
      (session.mode === 'local'
        ? '<div class="banner weak" style="margin-bottom:12px">local 会话 · 弱投影：控制面只有元数据，内容不在控制面留档，不可作为强证据。</div>'
        : '<div class="banner strong" style="margin-bottom:12px">managed 会话 · 强审计：以下投影已剥离本地绝对路径与原始 payload。</div>') +
      '<div class="split between" style="margin-bottom:12px"><div class="chips">' + modeBadge(session.mode) + gradeBadge(session) + (session.complianceTier === 'high' ? badge('高合规', 'danger') : badge('standard', 'neutral')) + badge(session.status, 'neutral') + '</div>' +
      '<div class="btn-group"><button class="btn sm danger" data-action="stop-session" data-id="' + esc(session.sessionId) + '">强制停止</button><button class="btn sm danger" data-action="archive-session" data-id="' + esc(session.sessionId) + '">归档</button><button class="btn sm" data-action="annotate-session" data-id="' + esc(session.sessionId) + '">标注</button><button class="btn sm" data-action="revoke-tokens" data-id="' + esc(session.sessionId) + '">吊销会话令牌</button></div></div>' +
      '<div class="grid grid-2" style="margin-bottom:12px">' +
      '<div class="card"><div class="card-head"><div class="t">元数据</div></div><div class="card-body">' +
      kv([
        ['Owner', esc(session.ownerName) + ' <span class="mono small">' + esc(session.owner) + '</span>'],
        ['模型', '<span class="mono small">' + esc(doc.model) + '</span>'],
        ['工作目录', '<span class="mono small">' + esc(doc.cwdMasked) + '</span>'],
        ['HeadSeq', n(session.headSeq)],
        ['用量', n((session.usage || {}).inputTokens) + ' in / ' + n((session.usage || {}).outputTokens) + ' out · ' + n((session.usage || {}).requests) + ' 请求'],
        ['合规', esc(session.complianceTier) + (session.tags && session.tags.length ? ' · ' + esc(session.tags.join(', ')) : '')],
        ['分享 / 挂载', n(session.readonlyShares) + ' / ' + n(mounts.length)],
        ['更新时间', esc(fmt(session.updatedAt))]
      ]) + '</div></div>' +
      '<div class="card"><div class="card-head"><div class="grow"><div class="t">写租约</div><div class="d">最后 commit_seq = HeadSeq；旧纪元提交被拒绝</div></div>' + (lease && lease.active ? badge('活跃', 'ok') : badge('无活跃租约', 'neutral')) + '</div><div class="card-body">' +
      (lease
        ? kv([['持有者', '<span class="mono small">' + esc(lease.owner) + '</span>'], ['Epoch', n(lease.epoch)], ['过期', esc(fmt(lease.expiresAt)) + ' · ' + (lease.active ? duration((lease.expiresAt - Date.now()) / 1000) + ' 后' : '已过期')]])
        : '<div class="muted small">内核未持有写权（可能空闲或被逐出）。</div>') +
      '<div class="banner weak" style="margin-top:10px">管理台不提供绕过租约直接写或伪造 epoch 的入口。</div></div></div>' +
      '</div>' +
      '<div class="grid grid-2" style="margin-bottom:12px">' +
      '<div class="card"><div class="card-head"><div class="t">Pending 任务</div></div><div class="card-body tight">' + table(['任务', '类型', '状态', '尝试', '工具', '更新'], taskRows, { emptyTitle: '无未终结任务', emptyText: '崩溃续跑会从此处扫描。' }) + '</div></div>' +
      '<div class="card"><div class="card-head"><div class="t">分享记录</div></div><div class="card-body tight">' + table(['分享', '状态', '水印', '过期', ''], shareRows, { emptyTitle: '暂无分享', emptyText: '分享由协作服务上报，管理台只撤销与留痕。' }) +
      '<div style="padding:12px"><button class="btn sm" data-action="report-share" data-id="' + esc(session.sessionId) + '">登记外部分享（对账）</button></div></div></div>' +
      '</div>' +
      '<div class="card" style="margin-bottom:12px"><div class="card-head"><div class="grow"><div class="t">只读投影</div><div class="d">' + esc(projection.warning || '本地路径、原始 payload 已剥离；结果摘要截断。') + '</div></div>' + (projection.truncated ? badge('尾部窗口截断', 'warn') : badge('完整窗口', 'ok')) + '</div><div class="card-body tight">' +
      table(['Seq', '类型', '内容摘要', '时间'], entries, { emptyTitle: projection.grade === 'weak' ? '弱投影不返回内容' : '暂无条目', emptyText: projection.grade === 'weak' ? 'local 会话内容不在控制面留档。' : '提交输入后会出现条目。' }) +
      '</div></div>' +
      '<div class="card"><div class="card-head"><div class="t">接管审计</div></div><div class="card-body"><div class="timeline">' + takeoverSteps + '</div><div style="margin-top:12px"><button class="btn sm" data-action="report-takeover" data-id="' + esc(session.sessionId) + '">上报接管事件（对账）</button></div></div></div>'
    )
  }

  // ── 审计 ────────────────────────────────────────────────────────────────

  function viewAudit(d) {
    var audit = d.audit || {}
    var events = audit.events || []
    var compliance = d.compliance || {}
    var exportsList = d.exports || []
    var f = state.auditFilters
    var rows = events.map(function (event) {
      return {
        attrs: 'class="row-click" data-action="audit-open" data-id="' + esc(event.id) + '"',
        cells: [
          '<span class="mono small">' + esc(fmt(event.at)) + '</span>',
          esc(event.actor.name) + '<div class="cell-sub">' + esc(event.actor.role) + '</div>',
          '<span class="mono small">' + esc(event.action) + '</span>',
          esc(event.targetType) + (event.targetId ? '<div class="cell-sub mono">' + esc(event.targetId) + '</div>' : ''),
          resultBadge(event.result),
          evidenceBadge(event.evidence),
          '<div class="small">' + esc(event.summary) + '</div>'
        ]
      }
    })
    var exportRows = exportsList.map(function (item) {
      return {
        cells: [
          '<span class="mono small">' + esc(item.id) + '</span>',
          esc(fmt(item.createdAt)),
          esc(item.createdBy),
          '<span class="num">' + n(item.count) + '</span>',
          '<span class="mono small">' + esc(JSON.stringify(item.filters || {})) + '</span>',
          '<button class="btn sm" data-action="download-export" data-id="' + esc(item.id) + '">下载 NDJSON</button>'
        ]
      }
    })
    var egressRows = ((compliance.egress || {}).targets || []).map(function (target) {
      return { cells: [esc(fmt(target.at)), '<span class="mono small">' + esc(target.host) + '</span>', esc(target.summary)] }
    })

    return (
      pageHead('审计与合规', 'append-only；强证据与弱证据逐条标注，导出本身也审计。', '<button class="btn" data-action="approval-chain">审批链还原</button><button class="btn primary" data-action="new-export">导出当前筛选</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('审计事件', n(audit.total), '当前筛选结果') +
      stat('高合规会话', n((compliance.sessions || {}).highCompliance), 'managed ' + n((compliance.sessions || {}).managed)) +
      stat('容器执行占比', (compliance.execution || {}).containerRatio === null ? '—' : pct(((compliance.execution || {}).containerRatio || 0) / 100), '高合规调用 ' + n((compliance.execution || {}).highApprovals), 'warn') +
      stat('Egress 拒绝', n((compliance.egress || {}).denials), '探测 ' + n((compliance.egress || {}).probes) + ' 次', (compliance.egress || {}).denials ? 'warn' : '') +
      '</div>' +
      card('查询', '按来源/actor/action/target/会话/时间/结果过滤', '<form id="audit-filter" class="inline-form">' +
        '<div class="field"><label>action 包含</label><input name="action" value="' + esc(f.action || '') + '" placeholder="approval / session. / egress" /></div>' +
        '<div class="field"><label>actor</label><input name="actor" value="' + esc(f.actor || '') + '" placeholder="成员 ID 或姓名" /></div>' +
        '<div class="field"><label>会话</label><input name="sessionId" value="' + esc(f.sessionId || '') + '" placeholder="sess-…" /></div>' +
        '<div class="field small-field"><label>来源</label><select name="source"><option value="">全部</option>' + ['admin-api', 'control-plane', 'pep', 'egress', 'system'].map(function (source) { return '<option value="' + source + '"' + (f.source === source ? ' selected' : '') + '>' + source + '</option>' }).join('') + '</select></div>' +
        '<div class="field small-field"><label>结果</label><select name="result"><option value="">全部</option>' + ['success', 'failure', 'allowed', 'denied'].map(function (result) { return '<option value="' + result + '"' + (f.result === result ? ' selected' : '') + '>' + result + '</option>' }).join('') + '</select></div>' +
        '<div class="field small-field"><label>证据</label><select name="evidence"><option value="">全部</option><option value="strong"' + (f.evidence === 'strong' ? ' selected' : '') + '>强</option><option value="weak"' + (f.evidence === 'weak' ? ' selected' : '') + '>弱</option></select></div>' +
        '<button class="btn primary" type="submit">查询</button><button class="btn ghost" type="button" data-action="clear-audit-filters">清空</button>' +
        '</form>') +
      '<div style="height:14px"></div>' +
      cardPlain('审计事件', '点击行查看参数摘要与原始 detail（凭证明文永不入库）', table(['时间', 'Actor', 'Action', 'Target', '结果', '证据', '摘要'], rows, {
        emptyTitle: '没有匹配的审计事件',
        emptyText: '调整筛选条件；或先执行一次监管/策略操作。'
      })) +
      '<div style="height:14px"></div>' +
      '<div class="grid grid-main">' +
      '<div class="stack">' +
      cardPlain('导出任务', 'SIEM NDJSON；导出本身审计', table(['导出', '时间', '操作人', '条数', '筛选', ''], exportRows, {
        emptyTitle: '暂无导出',
        emptyText: '点击右上角「导出当前筛选」创建任务。'
      })) +
      cardPlain('高合规与出网报告', '容器执行占比来自审批台账，不以弱证据推算', (compliance.execution || {}).highApprovals
        ? kv([
            ['高合规调用', n((compliance.execution || {}).highApprovals)],
            ['容器执行', n((compliance.execution || {}).containerExecutions)],
            ['设备执行', n((compliance.execution || {}).deviceExecutions)],
            ['容器占比', (compliance.execution || {}).containerRatio === null ? '—' : pct(((compliance.execution || {}).containerRatio || 0) / 100)]
          ])
        : '<div class="muted small">暂无高合规工具调用记录。执行 target 由 PEP 上报后计入占比。</div>') +
      '</div>' +
      '<div class="stack">' +
      card('Egress 拒绝目标', '最近 20 条', table(['时间', '目标', '摘要'], egressRows, { emptyTitle: '暂无拒绝', emptyText: '在「策略与 PEP」中执行出网探测可产生记录。' })) +
      card('审批链还原', '任意 callId 可还原谁、何时、参数摘要、结果摘要', '<div class="small muted" style="line-height:1.75">审批请求与决策来自审批台账；工具调用与结果摘要由 PEP 上报后写入审计。链完整性会显式标注，缺失时不会假装闭环。</div><div style="margin-top:10px"><button class="btn sm" data-action="approval-chain">输入 callId 查询</button></div>') +
      '</div></div>'
    )
  }

  // ── 共享资源 ────────────────────────────────────────────────────────────

  function viewResources(d) {
    var resources = d.resources || []
    var mounts = d.mounts || []
    var policy = d.mountPolicy || {}
    var catalog = d.skillCatalog || {}
    var skills = catalog.skills || []
    var skillStats = catalog.stats || {}
    var otherResources = resources.filter(function (resource) { return resource.kind !== 'skill' })

    var skillRows = skills.map(function (skill) {
      var latest = skill.latestVersion || skill.version
      var loads = skill.stats && skill.stats.loads ? skill.stats.loads : 0
      return {
        cells: [
          '<div class="cell-main">' + esc(skill.displayName || skill.name) + '</div><div class="cell-sub mono">' + esc(skill.name) + ' · ' + esc(skill.id) + '</div>',
          '<span class="mono">v' + esc(skill.version) + '</span>' + (latest !== skill.version ? '<div class="cell-sub">最新 v' + esc(latest) + '</div>' : ''),
          skill.status === 'published' ? badge('已发布', 'ok') : skill.status === 'draft' ? badge('草稿', 'warn') : badge('已下线', 'neutral'),
          (skill.verified === true ? badge('已验证', 'ok') : badge('待校验', 'warn')) + '<div class="cell-sub mono" title="' + esc(skill.checksum) + '">' + esc(String(skill.checksum || '').slice(0, 12)) + '</div>',
          n(skill.authorizedMemberCount) + '<div class="cell-sub">' + n(skill.contentBytes) + ' B</div>',
          n(skill.mountCount),
          n(loads),
          '<div class="btn-group"><button class="btn sm" data-action="skill-detail" data-id="' + esc(skill.id) + '">详情</button><button class="btn sm" data-action="verify-skill" data-id="' + esc(skill.id) + '">校验</button><button class="btn sm" data-action="publish-skill-version" data-id="' + esc(skill.id) + '">发版</button><button class="btn sm" data-action="rollback-skill" data-id="' + esc(skill.id) + '">回滚</button><button class="btn sm" data-action="edit-skill" data-id="' + esc(skill.id) + '">编辑</button></div>'
        ]
      }
    })

    var rows = otherResources.map(function (resource) {
      return {
        cells: [
          '<div class="cell-main">' + esc(resource.name) + '</div><div class="cell-sub mono">' + esc(resource.id) + '</div>',
          resource.kind === 'knowledge' ? badge('知识库', 'neutral') : badge('提示词', 'warn'),
          '<span class="mono">v' + esc(resource.version) + '</span>',
          resource.status === 'published' ? badge('已发布', 'ok') : badge('已下线', 'neutral'),
          '<span class="mono small">' + esc(resource.checksum) + '</span>',
          n(resource.mountCount),
          '<div class="btn-group"><button class="btn sm" data-action="upgrade-resource" data-id="' + esc(resource.id) + '">升级</button><button class="btn sm" data-action="edit-resource" data-id="' + esc(resource.id) + '">编辑</button></div>'
        ]
      }
    })
    var mountRows = mounts.map(function (mount) {
      return {
        cells: [
          esc(mount.resourceName || mount.resourceId),
          '<span class="mono small">' + esc(mount.sessionId) + '</span>',
          '<span class="mono small">v' + esc(mount.version) + '</span>',
          mount.mode === 'locked' ? badge('锁定版本', 'ok') : badge('follow-latest', 'warn'),
          esc(fmt(mount.mountedAt))
        ]
      }
    })

    return (
      pageHead('共享资源治理', '默认锁定版本；升级不静默热生效，受影响会话必须先确认。', '<button class="btn" data-action="report-mount">登记会话挂载</button><button class="btn" data-action="add-resource">登记知识库/提示词</button><button class="btn primary" data-action="add-skill">登记技能包</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('资源', n(skills.length + otherResources.length), '技能包 ' + n(skills.length) + ' / 其他 ' + n(otherResources.length)) +
      stat('技能已验证', n(skillStats.verified || 0) + ' / ' + n(skills.length), '内容存储 ' + (catalog.contentStoreKind || '—')) +
      stat('挂载引用', n(mounts.length), '锁定 ' + n(mounts.filter(function (m) { return m.mode === 'locked' }).length)) +
      stat('技能加载', n(skillStats.loads || 0), '累计模型加载次数') +
      '</div>' +
      cardPlain('技能包台账', '正文按内容寻址存储；加载时重算校验和并验签，篡改不会静默通过。', table(['技能', '版本', '状态', '校验', '授权/内容', '挂载', '加载', ''], skillRows, {
        emptyTitle: '暂无技能包',
        emptyText: '登记 SKILL.md 后才能挂载到会话；脚本类技能默认拒绝发布。'
      }), '<button class="btn sm" data-action="add-skill">登记技能包</button>') +
      '<div style="height:14px"></div>' +
      cardPlain('其他资源', '知识库与提示词沿用通用升级流程', table(['资源', '类型', '版本', '状态', '校验和', '引用', ''], rows, {
        emptyTitle: '暂无其他资源',
        emptyText: '知识库与提示词按通用资源登记。'
      }), '<button class="btn sm" data-action="add-resource">登记</button>') +
      '<div style="height:14px"></div>' +
      '<div class="grid grid-main">' +
      cardPlain('挂载引用', '会话引用资源版本可追溯', table(['资源', '会话', '版本', '模式', '挂载时间'], mountRows, {
        emptyTitle: '暂无挂载',
        emptyText: '挂载关系由资源注册中心上报；管理台只做治理与对账。'
      })) +
      card('挂载策略', '默认锁定版本，升级需显式确认', kv([
        ['默认锁定版本', policy.lockVersionByDefault ? badge('是', 'ok') : badge('否', 'warn')],
        ['允许 follow-latest', policy.allowFollowLatest ? badge('允许', 'warn') : badge('禁止', 'ok')],
        ['允许范围', badge(policy.allowedScopes || 'org', 'info')]
      ]) + '<div class="banner weak" style="margin-top:10px">升级会生成审计 entry；锁定版本的会话不随升级改变。</div>', '<button class="btn sm" data-action="edit-mount-policy">编辑</button>') +
      '</div>'
    )
  }

  // ── 审批与产物 ──────────────────────────────────────────────────────────

  function viewApprovals(d) {
    var approvals = (d.approvals && d.approvals.approvals) || []
    var counts = (d.approvals && d.approvals.counts) || {}
    var artifacts = (d.artifacts && d.artifacts.artifacts) || []
    var artifactCounts = (d.artifacts && d.artifacts.counts) || {}
    var artifactPolicy = (d.artifacts && d.artifacts.policy) || {}
    var cleanupTasks = (d.artifacts && d.artifacts.cleanupTasks) || []
    var artifactStore = (d.artifacts && d.artifacts.store) || null
    var artifactStoreError = (d.artifacts && d.artifacts.storeError) || null
    var storeArtifacts = (d.artifacts && d.artifacts.storeArtifacts) || null
    var pending = approvals.filter(function (a) { return a.status === 'pending' })
    var rows = approvals.map(function (approval) {
      return {
        cells: [
          '<div class="cell-main mono">' + esc(approval.tool) + '</div><div class="cell-sub">' + esc(approval.callId) + '</div>',
          '<span class="mono small">' + esc(approval.sessionId) + '</span><div class="cell-sub">' + esc(approval.requesterName) + '</div>',
          badge(approval.trustLevel, approval.trustLevel === 'device' ? 'warn' : 'neutral') + (approval.highCompliance ? ' ' + badge('高合规', 'danger') : ''),
          '<span class="mono small">' + esc(approval.paramsDigest) + '</span><div class="cell-sub">' + esc(approval.paramsSummary).slice(0, 90) + '</div>',
          approval.status === 'pending' ? badge('待审批', 'warn') : approval.status === 'approved' ? badge('通过', 'ok') : approval.status === 'denied' ? badge('拒绝', 'danger') : badge('超时', 'danger'),
          duration(approval.ageSeconds) + '<div class="cell-sub">' + (approval.expired ? '已超时' : 'expire ' + fmt(approval.expiresAt)) + '</div>',
          approval.status === 'pending'
            ? '<div class="btn-group"><button class="btn sm" data-action="approve-approval" data-id="' + esc(approval.id) + '">通过</button><button class="btn sm danger" data-action="deny-approval" data-id="' + esc(approval.id) + '">拒绝</button></div>'
            : '<span class="muted small">' + esc(approval.decidedBy || '—') + '</span>'
        ]
      }
    })
    var artifactRows = artifacts.map(function (artifact) {
      return {
        cells: [
          '<span class="mono small">' + esc(artifact.id) + '</span>',
          '<span class="mono small">' + esc(artifact.sessionId) + '</span>',
          esc(artifact.mime),
          '<span class="num">' + bytes(artifact.size) + '</span>',
          artifact.status === 'available' ? badge('可用', 'ok') : artifact.status === 'expired' ? badge('过期', 'warn') : badge('已删除', 'neutral'),
          esc(fmt(artifact.expiresAt))
        ]
      }
    })
    var cleanupRows = cleanupTasks.map(function (task) {
      return {
        cells: [
          esc(fmt(task.createdAt)),
          esc(task.kind),
          task.dryRun ? badge('演练', 'warn') : badge('执行', 'ok'),
          n(task.removed) + (task.storeRemoved === undefined ? '' : '<div class="cell-sub">store ' + n(task.storeRemoved) + '</div>'),
          bytes(task.freedBytes) + (task.storeFreedBytes === undefined ? '' : '<div class="cell-sub">store ' + bytes(task.storeFreedBytes) + '</div>'),
          esc(task.actor)
        ]
      }
    })
    var storeHtml = artifactStore === null
      ? '<div class="muted small">' + (artifactStoreError === null
        ? '未接线 Artifact Store：只展示治理台账，清理不回收到对象存储。'
        : 'Store 读取失败：' + esc(artifactStoreError) + '。台账仍可查看，清理会记录失败原因。') + '</div>'
      : kv([
        ['记录总数', n(artifactStore.count)],
        ['可用 / 过期 / 删除', n(artifactStore.available) + ' / ' + n(artifactStore.expired) + ' / ' + n(artifactStore.deleted)],
        ['可用字节', bytes(artifactStore.bytes)],
        ['台账可用', n(artifactCounts.available) + ' 个 · ' + bytes(artifactCounts.bytes)]
      ]) + (artifactStoreError === null ? '' : '<div class="small muted" style="margin-top:8px">读取告警：' + esc(artifactStoreError) + '</div>') +
        (storeArtifacts === null
          ? ''
          : storeArtifacts.length === 0
            ? '<div class="small muted" style="margin-top:10px">Store 内暂无产物。</div>'
            : '<div class="small muted" style="margin-top:10px">最近产物（最多 20 条，只读元数据）</div>' +
              storeArtifacts.map(function (item) {
                var status = item.status === 'available' ? badge('可用', 'ok') : item.status === 'expired' ? badge('过期', 'warn') : badge('已删除', 'neutral')
                return '<div class="split between" style="padding:6px 0;border-top:1px solid var(--border)">' +
                  '<span class="small">' + esc(item.name) + '<div class="cell-sub mono">' + esc(item.id) + '</div></span>' +
                  '<span class="small muted">' + bytes(item.size) + ' · ' + status + '</span></div>'
              }).join(''))

    return (
      pageHead('审批与产物治理', '未审批调用不执行；审批超时 fail-closed，产物走旁路存储。', '<button class="btn" data-action="sweep-approvals">扫描超时</button><button class="btn primary" data-action="report-approval">登记审批请求</button>') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('待审批', n(counts.pending), '超时自动拒绝') +
      stat('已通过', n(counts.approved), '决策全部审计') +
      stat('已拒绝', n(counts.denied), '含超时') +
      stat('产物占用', bytes(artifactStore === null ? artifactCounts.bytes : artifactStore.bytes), artifactStore === null ? '台账可用 ' + n(artifactCounts.available) + ' 个' : 'Store 可用 ' + n(artifactStore.available) + ' 个') +
      '</div>' +
      cardPlain('审批队列', '谁、何时、参数摘要、结果摘要与审批链', table(['工具 / callId', '会话 / 发起人', '信任级别', '参数摘要', '状态', '时长 / 超时', ''], rows, {
        emptyTitle: '审批队列为空',
        emptyText: '工具调用被策略拦截时，PEP 会登记审批请求；管理台负责决策与留痕。',
        emptyAction: '<div style="margin-top:12px"><button class="btn sm" data-action="report-approval">登记一条（联调）</button></div>'
      }), '<a class="btn sm" href="#/policies">审批策略</a>') +
      '<div style="height:14px"></div>' +
      '<div class="grid grid-main">' +
      cardPlain('Artifact Store 台账', '治理域登记的产物元数据；内容不进台账', table(['产物', '会话', 'MIME', '大小', '状态', '过期'], artifactRows, {
        emptyTitle: '暂无台账记录',
        emptyText: 'Office/tool 产物在 Store 内直接落库；本表只含显式登记项，实况看右侧 Store。'
      }), '<button class="btn sm" data-action="report-artifact">登记产物</button>') +
      '<div class="stack">' +
      card('Artifact Store 实况', 'Store stats()：记录、可用占用与过期回收对账', storeHtml) +
      card('保留与令牌策略', '保留期、配额、预签名 TTL、鉴权代理', kv([
        ['保留期', n(artifactPolicy.retentionDays) + ' 天'],
        ['存储配额', n(artifactPolicy.quotaGiB) + ' GiB'],
        ['预签名 TTL', duration(artifactPolicy.presignedTtlSeconds)],
        ['鉴权代理', artifactPolicy.authProxy ? badge('开启', 'ok') : badge('关闭', 'danger')]
      ]), '<button class="btn sm" data-action="edit-artifact-policy">编辑</button>') +
      card('清理任务', '过期产物与归档会话；执行清理同时回收 Store 对象', '<div class="btn-group" style="margin-bottom:10px"><button class="btn sm" data-action="cleanup-artifacts">演练过期产物</button><button class="btn sm danger" data-action="cleanup-artifacts-apply">执行清理</button><button class="btn sm ghost" data-action="cleanup-sessions">统计归档会话</button></div>' +
        table(['时间', '类型', '模式', '台账', '台账释放', '操作人'], cleanupRows, { emptyTitle: '暂无清理记录' })) +
      '</div></div>'
    )
  }

  // ── 系统 ────────────────────────────────────────────────────────────────

  function viewSystem(d) {
    var system = d.state || {}
    var khs = d.khs || {}
    var tests = d.contractTests || []
    var settings = d.settings || {}
    var testRows = tests.map(function (test) {
      return {
        cells: [
          '<span class="mono">' + esc(test.candidateVersion) + '</span><div class="cell-sub">from ' + esc(test.dshVersion) + '</div>',
          test.status === 'passed' ? badge('通过', 'ok') : test.status === 'failed' ? badge('失败', 'danger') : badge('运行中', 'warn'),
          '<div class="small">' + (test.checks || []).map(function (check) { return (check.ok ? '✓ ' : '✕ ') + esc(check.name) }).join(' · ') + '</div>',
          esc(fmt(test.finishedAt)),
          test.upgradedAt ? badge('已升级', 'ok') : test.status === 'passed' ? '<button class="btn sm" data-action="upgrade-dsh" data-id="' + esc(test.id) + '">升级到该版本</button>' : '<span class="muted small">阻止升级</span>'
        ]
      }
    })

    return (
      pageHead('系统与运维', '降级状态会真正拦截写入；契约测试失败阻止升级。', '<button class="btn" data-action="run-contract">运行契约测试</button><button class="btn primary" data-action="edit-settings">系统设置</button>') +
      (system.degraded !== 'normal'
        ? '<div class="alert ' + (system.degraded === 'read-only' ? 'critical' : 'warning') + '" style="margin-bottom:14px"><span class="icon">!</span><div class="body"><b>当前：' + esc(system.degraded) + '</b><p>' + esc(d.degradedEffect) + '</p></div></div>'
        : '') +
      '<div class="grid grid-4" style="margin-bottom:14px">' +
      stat('实例', '<span class="mono" style="font-size:16px">' + esc(khs.instanceId) + '</span>', 'shards ' + n(khs.shards)) +
      stat('活跃会话内核', n(khs.activeSessions) + '<small>/ ' + n(khs.maxActiveSessions) + '</small>', 'LRU 逐出无损') +
      stat('降级状态', system.degraded === 'normal' ? badge('正常', 'ok') : system.degraded === 'read-only' ? badge('只读', 'danger') : badge('降级', 'warn'), d.degradedEffect) +
      stat('DSH 版本', '<span class="mono" style="font-size:17px">' + esc(system.dshVersion) + '</span>', '升级必须契约通过') +
      '</div>' +
      '<div class="grid grid-main">' +
      '<div class="stack">' +
      cardPlain('契约测试与升级闸门', 'DSH 版本锁定；失败阻止升级', table(['候选版本', '结果', '检查项', '完成时间', ''], testRows, {
        emptyTitle: '暂无契约测试',
        emptyText: '升级前必须运行依赖面、会话回放、凭证隔离与 attach 续传测试。'
      }), '<button class="btn sm" data-action="run-contract">运行</button>') +
      card('KHS 实例', '分片与接管状态', kv([
        ['实例', '<span class="mono small">' + esc(khs.instanceId) + '</span>'],
        ['分片', n(khs.shards)],
        ['活跃内核', n(khs.activeSessions) + ' / ' + n(khs.maxActiveSessions)],
        ['逐出', esc(khs.evictions || '—')],
        ['接管审计', n(khs.takeovers)],
        ['说明', esc(khs.note || '—')]
      ])) +
      '</div>' +
      '<div class="stack">' +
      card('故障降级', '只读模式拒绝新建会话与提交', '<div class="stack" style="gap:10px">' +
        '<div class="banner ' + (system.degraded === 'normal' ? 'strong' : 'weak') + '">' + esc(d.degradedEffect) + '</div>' +
        '<div class="field"><label>目标状态</label><select id="degraded-select"><option value="normal"' + (system.degraded === 'normal' ? ' selected' : '') + '>normal</option><option value="degraded"' + (system.degraded === 'degraded' ? ' selected' : '') + '>degraded（允许写入）</option><option value="read-only"' + (system.degraded === 'read-only' ? ' selected' : '') + '>read-only（拒绝写入）</option></select></div>' +
        '<button class="btn danger" data-action="apply-degraded">应用降级状态</button>' +
        '<div class="small muted">降级切换会写审计；只读状态下 attach 的 submit / cancel 同样会失败。</div></div>') +
      card('系统设置', '通知模板、审计保留、Worker 预算、功能开关', kv([
        ['审计保留', n(settings.auditRetentionDays) + ' 天'],
        ['Worker 预算', '¥' + (Number(settings.workerBudgetCents || 0) / 100).toFixed(2)],
        ['会话队列上限', n(settings.sessionQueueLimit)],
        ['对账阈值', n(settings.reconciliationThresholdPct) + '%'],
        ['功能开关', '<div class="chips">' + Object.keys(settings.featureFlags || {}).map(function (key) { return '<span class="chip">' + esc(key) + '<b>' + (settings.featureFlags[key] ? 'on' : 'off') + '</b></span>' }).join('') + '</div>']
      ]), '<button class="btn sm" data-action="edit-settings">编辑</button>') +
      card('权限边界', '管理台能做什么、不能做什么', '<div class="small muted" style="line-height:1.8">不显示凭证明文；不提供绕过审批、编辑 transcript、伪造租约、直接写提交线的能力。所有监管操作都生成审计事件。</div><div style="margin-top:10px"><a class="btn sm" href="#/boundary">查看边界</a></div>') +
      '</div></div>'
    )
  }

  function viewBoundary(d) {
    var boundary = d.boundary || []
    var denied = d.denied || []
    return (
      pageHead('管理台权限边界', '这些限制是产品约束，不是“暂未实现”。', '') +
      '<div class="grid grid-main">' +
      '<div class="stack">' +
      card('硬边界', '任何角色都不能突破', '<div class="stack" style="gap:10px">' + boundary.map(function (text, index) {
        return '<div class="alert info"><span class="icon">' + (index + 1) + '</span><div class="body"><p>' + esc(text) + '</p></div></div>'
      }).join('') + '</div>') +
      card('被拒绝的路由', '尝试即留痕', table(['端点'], denied.map(function (route) { return { cells: ['<span class="mono small">' + esc(route) + '</span>'] } }), { emptyTitle: '无' })) +
      '</div>' +
      '<div class="stack">' +
      card('凭证边界', 'provider / MCP 密钥不可见', '<div class="small" style="line-height:1.85">' + esc(d.credentials) + '</div><div class="banner weak" style="margin-top:10px">OIDC 客户端密钥只暴露“已配置”；provider 健康检查走网关 /healthz，不读取密钥。</div>') +
      card('监管操作与审计', '所有写操作都落 append-only 审计', kv([
        ['强制停止', badge('审计', 'ok')],
        ['归档', badge('审计', 'ok')],
        ['撤权 / 吊销令牌', badge('审计', 'ok')],
        ['策略变更 / 回滚', badge('审计', 'ok')],
        ['资源升级', badge('审计', 'ok')],
        ['审批决策', badge('审计', 'ok')],
        ['导出审计', badge('审计', 'ok')]
      ])) +
      card('只读投影', '证据等级不混淆', '<div class="small muted" style="line-height:1.85">managed 会话投影会剥离本地绝对路径与原始 payload；local 会话只返回元数据与弱投影，并明确标注“不可信”。管理台不提供“把弱证据当强证据”的开关。</div>') +
      '</div></div>'
    )
  }

  // ── 模态与表单 ──────────────────────────────────────────────────────────

  function openModal(spec) {
    var backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop'
    backdrop.innerHTML =
      '<div class="modal ' +
      (spec.size || '') +
      '" role="dialog" aria-modal="true"><div class="modal-head"><div class="titles"><h3>' +
      esc(spec.title || '') +
      '</h3>' +
      (spec.description ? '<p>' + esc(spec.description) + '</p>' : '') +
      '</div><button class="modal-close" data-close aria-label="关闭">×</button></div>' +
      '<div class="modal-body" data-body>' +
      (spec.body || '') +
      '</div>' +
      (spec.footer ? '<div class="modal-foot">' + spec.footer + '</div>' : '') +
      '</div>'
    document.body.appendChild(backdrop)
    var handle = {
      backdrop: backdrop,
      body: $('[data-body]', backdrop),
      close: function () {
        backdrop.remove()
      }
    }
    backdrop.addEventListener('click', function (event) {
      if (event.target === backdrop) handle.close()
    })
    Array.prototype.forEach.call(backdrop.querySelectorAll('[data-close]'), function (button) {
      button.addEventListener('click', function () {
        handle.close()
      })
    })
    document.addEventListener('keydown', function onKey(event) {
      if (event.key === 'Escape') {
        handle.close()
        document.removeEventListener('keydown', onKey)
      }
    })
    var first = backdrop.querySelector('input, select, textarea, button')
    if (first) setTimeout(function () { first.focus() }, 30)
    return handle
  }

  /** 条件字段：值不匹配时整组隐藏，也不参与提交值收集。 */
  function whenAttr(field) {
    return field.when ? ' data-when="' + esc(field.when.field) + '=' + esc(field.when.equals) + '"' : ''
  }

  function fieldHtml(field) {
    var id = 'f-' + field.name
    var value = field.value === undefined || field.value === null ? '' : String(field.value)
    var label = '<label for="' + id + '">' + esc(field.label || field.name) + '</label>'
    var help = field.help ? '<div class="help">' + esc(field.help) + '</div>' : ''
    if (field.type === 'section') {
      return '<div class="field section span-2"><span>' + esc(field.label) + '</span>' + help + '</div>'
    }
    if (field.type === 'textarea' || field.type === 'json') {
      return '<div class="field ' + (field.span ? 'span-2' : '') + '"' + whenAttr(field) + '>' + label + '<textarea id="' + id + '" name="' + esc(field.name) + '" rows="' + (field.rows || 4) + '" placeholder="' + esc(field.placeholder || '') + '">' + esc(value) + '</textarea>' + help + '</div>'
    }
    if (field.type === 'select') {
      return '<div class="field ' + (field.span ? 'span-2' : '') + '"' + whenAttr(field) + '>' + label + '<select id="' + id + '" name="' + esc(field.name) + '"' + (field.disabled ? ' disabled' : '') + '>' + (field.options || []).map(function (option) {
        var optionValue = typeof option === 'string' ? option : option.value
        var optionLabel = typeof option === 'string' ? option : option.label
        return '<option value="' + esc(optionValue) + '"' + (String(optionValue) === value ? ' selected' : '') + '>' + esc(optionLabel) + '</option>'
      }).join('') + '</select>' + help + '</div>'
    }
    if (field.type === 'checkbox') {
      return '<label class="check ' + (field.span ? 'span-2' : '') + '"' + whenAttr(field) + '><input type="checkbox" name="' + esc(field.name) + '"' + (field.value ? ' checked' : '') + '/><span>' + esc(field.label) + '</span></label>'
    }
    if (field.type === 'checks') {
      return '<div class="field span-2"' + whenAttr(field) + '><label>' + esc(field.label) + '</label><div class="check-grid">' + (field.options || []).map(function (option) {
        var optionValue = typeof option === 'string' ? option : option.value
        var optionLabel = typeof option === 'string' ? option : option.label
        var checked = Array.isArray(field.value) && field.value.indexOf(optionValue) !== -1
        return '<label class="check"><input type="checkbox" name="' + esc(field.name) + '" value="' + esc(optionValue) + '"' + (checked ? ' checked' : '') + '/><span>' + esc(optionLabel) + '</span></label>'
      }).join('') + '</div>' + help + '</div>'
    }
    var type = field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : field.type === 'email' ? 'email' : 'text'
    var computedAttr = typeof field.compute === 'function' ? ' data-compute="' + esc(field.name) + '"' : ''
    var defaultAttr = typeof field.defaultTo === 'function' ? ' data-default-to="' + esc(field.name) + '"' : ''
    return '<div class="field ' + (field.span ? 'span-2' : '') + '"' + whenAttr(field) + '>' + label + '<input id="' + id + '" name="' + esc(field.name) + '" type="' + type + '" value="' + esc(value) + '" placeholder="' + esc(field.placeholder || '') + '"' + (field.min !== undefined ? ' min="' + field.min + '"' : '') + (field.max !== undefined ? ' max="' + field.max + '"' : '') + (field.step !== undefined ? ' step="' + field.step + '"' : '') + (field.disabled ? ' disabled' : '') + computedAttr + defaultAttr + ' />' + help + '</div>'
  }

  function openForm(spec) {
    return new Promise(function (resolve) {
      var gridClass = spec.two ? 'form-grid two' : 'form-grid'
      var formHtml = '<form id="modal-form" class="' + gridClass + '">' + (spec.fields || []).map(fieldHtml).join('') + '</form>'
      var handle = openModal({
        title: spec.title,
        description: spec.description,
        size: spec.size,
        body: formHtml,
        footer: '<button class="btn" data-cancel>取消</button><button class="btn ' + (spec.danger ? 'danger' : 'primary') + '" type="submit" form="modal-form">' + esc(spec.submitLabel || '保存') + '</button>'
      })
      var form = $('#modal-form', handle.backdrop)
      var cancel = handle.backdrop.querySelector('[data-cancel]')
      if (cancel) cancel.addEventListener('click', function () {
        handle.close()
        resolve(null)
      })
      var conditionalNodes = Array.prototype.slice.call(form.querySelectorAll('[data-when]'))
      var syncConditional = function () {
        conditionalNodes.forEach(function (node) {
          var parts = String(node.getAttribute('data-when')).split('=')
          var source = form.querySelector('[name="' + parts[0] + '"]')
          var visible = !source || String(source.value) === parts[1]
          node.style.display = visible ? '' : 'none'
        })
      }
      if (conditionalNodes.length > 0) {
        form.addEventListener('change', syncConditional)
        syncConditional()
      }
      var computedFields = (spec.fields || []).filter(function (field) {
        return typeof field.compute === 'function' || typeof field.defaultTo === 'function'
      })
      if (computedFields.length > 0) {
        var readFormValues = function () {
          var values = {}
          Array.prototype.forEach.call(form.querySelectorAll('[name]'), function (input) {
            values[input.name] = input.type === 'checkbox' ? input.checked : input.value
          })
          return values
        }
        var dirty = {}
        computedFields.forEach(function (field) {
          if (typeof field.defaultTo !== 'function') return
          var node = form.querySelector('[data-default-to="' + field.name + '"]')
          if (node) node.addEventListener('input', function () { dirty[field.name] = true })
        })
        var syncComputed = function () {
          var values = readFormValues()
          computedFields.forEach(function (field) {
            var selector = typeof field.compute === 'function'
              ? '[data-compute="' + field.name + '"]'
              : '[data-default-to="' + field.name + '"]'
            var node = form.querySelector(selector)
            if (!node) return
            if (typeof field.compute === 'function') node.value = field.compute(values)
            else if (!dirty[field.name]) node.value = field.defaultTo(values)
          })
        }
        form.addEventListener('input', syncComputed)
        form.addEventListener('change', syncComputed)
        syncComputed()
      }
      form.addEventListener('submit', function (event) {
        event.preventDefault()
        var values = {}
        var fields = spec.fields || []
        try {
          fields.forEach(function (field) {
            if (field.type === 'checks') {
              values[field.name] = Array.prototype.map.call(
                form.querySelectorAll('input[name="' + field.name + '"]:checked'),
                function (input) { return input.value }
              )
              return
            }
            var input = form.querySelector('[name="' + field.name + '"]')
            if (!input) return
            var conditional = input.closest ? input.closest('[data-when]') : null
            if (conditional && conditional.style.display === 'none') return
            if (field.type === 'checkbox') {
              values[field.name] = input.checked
              return
            }
            if (field.type === 'number') {
              values[field.name] = input.value === '' ? undefined : Number(input.value)
              return
            }
            if (field.type === 'comma') {
              values[field.name] = input.value.split(',').map(function (item) { return item.trim() }).filter(Boolean)
              return
            }
            if (field.type === 'json') {
              values[field.name] = input.value.trim() === '' ? undefined : JSON.parse(input.value)
              return
            }
            values[field.name] = input.value
            if (field.required && String(values[field.name]).trim() === '') throw new Error(field.label + ' 不能为空')
          })
        } catch (error) {
          toast(error.message, 'err')
          return
        }
        handle.close()
        resolve(values)
      })
    })
  }

  function confirmDialog(spec) {
    return new Promise(function (resolve) {
      var handle = openModal({
        title: spec.title,
        description: spec.description,
        body: '<div class="small" style="line-height:1.8">' + (spec.message || '') + '</div>' + (spec.warning ? '<div class="alert ' + (spec.danger ? 'critical' : 'warning') + '" style="margin-top:12px"><span class="icon">!</span><div class="body"><p>' + esc(spec.warning) + '</p></div></div>' : ''),
        footer: '<button class="btn" data-cancel>取消</button><button class="btn ' + (spec.danger ? 'danger' : 'primary') + '" data-ok>' + esc(spec.confirmLabel || '确认') + '</button>'
      })
      handle.backdrop.querySelector('[data-cancel]').addEventListener('click', function () {
        handle.close()
        resolve(false)
      })
      handle.backdrop.querySelector('[data-ok]').addEventListener('click', function () {
        handle.close()
        resolve(true)
      })
    })
  }

  function detailPanel(title, description, bodyHtml, size) {
    return openModal({ title: title, description: description, body: bodyHtml, size: size || 'lg', footer: '<button class="btn" data-close>关闭</button>' })
  }

  // ── 动作 ────────────────────────────────────────────────────────────────

  function findById(list, id) {
    for (var i = 0; i < (list || []).length; i += 1) if (list[i].id === id) return list[i]
    return null
  }

  var ACTIONS = {}

  ACTIONS.refresh = function () {
    return renderRoute()
  }

  ACTIONS.logout = async function () {
    try {
      await api('/auth/logout', { method: 'POST' })
    } catch (error) {
      // 忽略登出审计失败，客户端仍然清理令牌。
    }
    sessionStorage.removeItem(TOKEN_KEY)
    state.token = null
    state.me = null
    state.shellReady = false
    renderLogin()
  }

  ACTIONS['clear-session-filters'] = function () {
    state.sessionFilters = {}
    return renderRoute()
  }

  ACTIONS['clear-audit-filters'] = function () {
    state.auditFilters = {}
    return renderRoute()
  }

  // 成员
  ACTIONS['add-member'] = async function () {
    var values = await openForm({
      title: '新增成员',
      description: '令牌只显示一次；不写入审计、不进入任何响应。',
      fields: [
        { name: 'name', label: '姓名', required: true },
        { name: 'email', label: '邮箱', type: 'email', required: true },
        { name: 'role', label: '角色', type: 'select', options: ['viewer', 'member', 'admin', 'owner'], value: 'member', help: '只有 owner 能授予 owner。' }
      ]
    })
    if (!values) return
    var result = await api('/members', { method: 'POST', body: values })
    detailPanel('成员已创建', '请立即把令牌交给本人；关闭后不可再次查看。', kv([
      ['成员', esc(result.member.name) + ' <span class="mono small">' + esc(result.member.id) + '</span>'],
      ['角色', roleBadge(result.member.role)],
      ['一次性令牌', '<pre class="code" style="margin-top:6px">' + esc(result.token) + '</pre>']
    ]), 'lg')
    toast('成员已创建')
    return renderRoute()
  }

  ACTIONS['edit-member'] = async function (element) {
    var data = state.cache[state.route] || {}
    var members = (data.members && data.members.members) || []
    var member = findById(members, element.dataset.id)
    if (!member) return
    var values = await openForm({
      title: '编辑成员 ' + member.name,
      description: '角色变更与启停用都会写审计；最后一名 owner 不可降级。',
      fields: [
        { name: 'role', label: '角色', type: 'select', options: ['viewer', 'member', 'admin', 'owner'], value: member.role },
        { name: 'status', label: '状态', type: 'select', options: [{ value: 'active', label: '启用' }, { value: 'disabled', label: '停用' }], value: member.status }
      ]
    })
    if (!values) return
    await api('/members/' + encodeURIComponent(member.id), { method: 'PATCH', body: values })
    toast('成员已更新')
    return renderRoute()
  }

  ACTIONS['edit-identity'] = async function () {
    var data = state.cache[state.route] || {}
    var identity = (data.members && data.members.identity) || {}
    var values = await openForm({
      title: '身份与登录策略',
      description: '只保存配置状态；OIDC 客户端密钥由 Vault 托管，不经过管理台。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'oidcIssuer', label: 'OIDC Issuer', value: identity.oidcIssuer, span: true },
        { name: 'oidcClientId', label: 'Client ID', value: identity.oidcClientId },
        { name: 'redirectUri', label: 'Redirect URI', value: identity.redirectUri },
        { name: 'oidcClientSecretSet', label: 'Vault 中已配置客户端密钥', type: 'checkbox', value: identity.oidcClientSecretSet, span: true },
        { name: 'allowedEmailDomains', label: '允许邮箱域（逗号分隔）', type: 'comma', value: (identity.allowedEmailDomains || []).join(','), span: true },
        { name: 'mfaRequired', label: '强制 MFA', type: 'checkbox', value: identity.mfaRequired },
        { name: 'passwordLoginEnabled', label: '允许本地密码登录', type: 'checkbox', value: identity.passwordLoginEnabled },
        { name: 'sessionTtlMinutes', label: '会话 TTL（分钟）', type: 'number', value: identity.sessionTtlMinutes, min: 5 }
      ]
    })
    if (!values) return
    await api('/identity', { method: 'PUT', body: values })
    toast('身份策略已更新')
    return renderRoute()
  }

  // 设备
  ACTIONS['enroll-device'] = async function () {
    var data = state.cache[state.route] || {}
    var members = (data.members && data.members.members) || []
    if (members.length === 0) return toast('没有可用成员', 'err')
    var values = await openForm({
      title: '生成设备授权码',
      description: '授权码 30 分钟有效；批准后才生成设备证书台账。',
      fields: [
        { name: 'memberId', label: '绑定成员', type: 'select', options: members.map(function (m) { return { value: m.id, label: m.name + ' · ' + m.role } }) },
        { name: 'name', label: '设备名', required: true, placeholder: '例如：陈可的 MacBook Pro' },
        { name: 'kind', label: '设备类型', type: 'select', options: [{ value: 'desktop', label: '桌面执行端' }, { value: 'headless', label: '无头 worker' }, { value: 'ssh', label: 'SSH 主机' }] }
      ]
    })
    if (!values) return
    var result = await api('/devices/enrollments', { method: 'POST', body: values })
    detailPanel('设备授权码', '把授权码交给设备持有人，在设备端完成注册后回到这里批准。', kv([
      ['授权码', '<span class="mono" style="font-size:16px">' + esc(result.code) + '</span>'],
      ['成员', esc(result.memberId)],
      ['设备', esc(result.name) + ' · ' + esc(result.kind)],
      ['过期', esc(fmt(result.expiresAt))]
    ]), 'lg')
    return renderRoute()
  }

  ACTIONS['approve-enrollment'] = async function (element) {
    var ok = await confirmDialog({ title: '批准设备接入', message: '批准后生成设备台账；设备首次连接即上线。', confirmLabel: '批准' })
    if (!ok) return
    await api('/devices/enrollments/' + encodeURIComponent(element.dataset.code) + '/approve', { method: 'POST' })
    toast('设备已批准')
    return renderRoute()
  }

  ACTIONS['deny-enrollment'] = async function (element) {
    var ok = await confirmDialog({ title: '拒绝设备接入', message: '授权码将被标记为已拒绝。', danger: true, confirmLabel: '拒绝' })
    if (!ok) return
    await api('/devices/enrollments/' + encodeURIComponent(element.dataset.code) + '/deny', { method: 'POST' })
    toast('已拒绝')
    return renderRoute()
  }

  ACTIONS['revoke-device'] = async function (element) {
    var ok = await confirmDialog({
      title: '吊销设备 ' + (element.dataset.name || ''),
      message: '吊销后设备强制下线，证书失效。',
      warning: '重新接入必须重新走授权码审批。',
      danger: true,
      confirmLabel: '吊销'
    })
    if (!ok) return
    await api('/devices/' + encodeURIComponent(element.dataset.id) + '/revoke', { method: 'POST' })
    toast('设备已吊销')
    return renderRoute()
  }

  // Worker / Pool
  ACTIONS['register-worker'] = async function () {
    var data = state.cache[state.route] || {}
    var pools = data.pools || []
    if (pools.length === 0) return toast('请先创建执行池', 'err')
    var values = await openForm({
      title: '登记 Worker',
      description: '生产环境应由 worker 主动外连注册；此入口用于联调与台账修复。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'name', label: '名称', required: true },
        { name: 'kind', label: '类型', type: 'select', options: [{ value: 'desktop', label: '桌面' }, { value: 'headless', label: '无头' }, { value: 'ssh', label: 'SSH' }, { value: 'container', label: '容器' }] },
        { name: 'poolId', label: '池', type: 'select', options: pools.map(function (pool) { return { value: pool.id, label: pool.name + ' · ' + pool.kind } }) },
        { name: 'capacity', label: '并发槽位', type: 'number', value: 1, min: 1 },
        { name: 'tags', label: '标签（逗号分隔）', type: 'comma', span: true, placeholder: 'macos, cn-east, user:u-chen' },
        { name: 'capabilities', label: '能力命名空间（逗号分隔）', type: 'comma', span: true, placeholder: 'fs.*, browser.*' },
        { name: 'version', label: '版本', value: '0.9.4' },
        { name: 'contractStatus', label: '契约状态', type: 'select', options: ['pending', 'passed', 'failed'] }
      ]
    })
    if (!values) return
    await api('/workers', { method: 'POST', body: values })
    toast('Worker 已登记')
    return renderRoute()
  }

  ACTIONS['drain-worker'] = async function (element) {
    var ok = await confirmDialog({
      title: 'Drain Worker',
      message: 'drain 期间不再接新单；需要等在途调用结束才能下线。',
      confirmLabel: '开始 drain'
    })
    if (!ok) return
    await api('/workers/' + encodeURIComponent(element.dataset.id) + '/drain', { method: 'POST', body: { drain: true } })
    toast('已进入 drain')
    return renderRoute()
  }

  ACTIONS['resume-worker'] = async function (element) {
    await api('/workers/' + encodeURIComponent(element.dataset.id) + '/drain', { method: 'POST', body: { drain: false } })
    toast('已恢复接单')
    return renderRoute()
  }

  ACTIONS['decommission-worker'] = async function (element) {
    var ok = await confirmDialog({
      title: '下线 Worker ' + (element.dataset.name || ''),
      message: '只有在 pending call 与租约全部释放后才允许下线。',
      warning: '若 drain 未完成，服务端会拒绝并写审计。',
      danger: true,
      confirmLabel: '下线'
    })
    if (!ok) return
    await api('/workers/' + encodeURIComponent(element.dataset.id) + '/decommission', { method: 'POST' })
    toast('Worker 已下线')
    return renderRoute()
  }

  ACTIONS['add-pool'] = async function () {
    var values = await openForm({
      title: '新建执行池',
      description: '容量治理：并发上限、排队上限与超时均为管理台可配置项。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'name', label: '名称', required: true },
        { name: 'kind', label: '类型', type: 'select', options: [{ value: 'desktop', label: '桌面' }, { value: 'headless', label: '无头' }, { value: 'ssh', label: 'SSH' }, { value: 'container', label: '容器' }] },
        { name: 'maxConcurrency', label: '并发上限', type: 'number', value: 8, min: 1 },
        { name: 'queueLimit', label: '排队上限', type: 'number', value: 20, min: 0 },
        { name: 'queueTimeoutSeconds', label: '排队超时（秒）', type: 'number', value: 120, min: 10 },
        { name: 'fairness', label: '公平性策略', type: 'select', options: ['quota-first', 'priority-fifo', 'fifo'] },
        { name: 'egressAllowlist', label: 'Egress 白名单（逗号分隔）', type: 'comma', span: true, help: '私网/回环地址会被拒绝。' },
        { name: 'imagePolicy', label: '镜像策略（容器池）', span: true, placeholder: 'registry.internal/agent-sandbox@sha256:…' }
      ]
    })
    if (!values) return
    await api('/pools', { method: 'POST', body: values })
    toast('执行池已创建')
    return renderRoute()
  }

  ACTIONS['edit-pool'] = async function (element) {
    var data = state.cache[state.route] || {}
    var pool = findById(data.pools || [], element.dataset.id)
    if (!pool) return
    var values = await openForm({
      title: '编辑执行池 ' + pool.name,
      size: 'lg',
      two: true,
      fields: [
        { name: 'maxConcurrency', label: '并发上限', type: 'number', value: pool.maxConcurrency, min: 1 },
        { name: 'queueLimit', label: '排队上限', type: 'number', value: pool.queueLimit, min: 0 },
        { name: 'queueTimeoutSeconds', label: '排队超时（秒）', type: 'number', value: pool.queueTimeoutSeconds, min: 10 },
        { name: 'fairness', label: '公平性策略', type: 'select', options: ['quota-first', 'priority-fifo', 'fifo'], value: pool.fairness },
        { name: 'egressAllowlist', label: 'Egress 白名单（逗号分隔）', type: 'comma', value: (pool.egressAllowlist || []).join(','), span: true },
        { name: 'imagePolicy', label: '镜像策略', value: pool.imagePolicy || '', span: true },
        { name: 'recycleAfterCalls', label: '回收阈值（调用数）', type: 'number', value: pool.recycleAfterCalls === null ? '' : pool.recycleAfterCalls }
      ]
    })
    if (!values) return
    if (values.recycleAfterCalls === undefined) values.recycleAfterCalls = null
    await api('/pools/' + encodeURIComponent(pool.id), { method: 'PATCH', body: values })
    toast('执行池已更新')
    return renderRoute()
  }

  ACTIONS['toggle-pool-drain'] = async function (element) {
    var drain = element.dataset.drain === 'true'
    var ok = await confirmDialog({
      title: drain ? '暂停执行池接单' : '恢复执行池接单',
      message: drain ? '暂停后不再接新单，已有调用继续完成。' : '恢复后池重新参与路由。',
      confirmLabel: drain ? '暂停' : '恢复',
      danger: drain
    })
    if (!ok) return
    await api('/pools/' + encodeURIComponent(element.dataset.id), { method: 'PATCH', body: { draining: drain } })
    toast(drain ? '已暂停接单' : '已恢复接单')
    return renderRoute()
  }

  // 能力
  function capabilityFormFields(pools, capability) {
    capability = capability || {}
    return [
      { name: 'name', label: '能力名', value: capability.name || '', required: true, placeholder: 'fs.read / code.run' },
      { name: 'version', label: '版本', value: capability.version || '1.0.0' },
      { name: 'trustLevel', label: '信任级别', type: 'select', options: ['trusted', 'code', 'device'], value: capability.trustLevel || 'device' },
      { name: 'defaultPool', label: '默认放置池', type: 'select', options: [{ value: '', label: '无' }].concat(pools.map(function (pool) { return { value: pool.id, label: pool.name } })), value: capability.defaultPool || '' },
      { name: 'allowedPools', label: '允许放置池', type: 'checks', options: pools.map(function (pool) { return { value: pool.id, label: pool.name + ' · ' + pool.kind } }), value: capability.allowedPools || [], span: true },
      { name: 'allowDesktop', label: '允许桌面执行端', type: 'checkbox', value: capability.allowDesktop === true },
      { name: 'allowSsh', label: '允许 SSH 主机', type: 'checkbox', value: capability.allowSsh === true },
      { name: 'enabled', label: '启用', type: 'checkbox', value: capability.enabled !== false },
      { name: 'denyReason', label: '禁用原因', value: capability.denyReason || '', span: true }
    ]
  }

  ACTIONS['add-capability'] = async function () {
    var data = state.cache[state.route] || {}
    var values = await openForm({
      title: '登记能力',
      description: '新增能力必须显式登记信任级别与允许放置范围，否则不可调用。',
      size: 'lg',
      two: true,
      fields: capabilityFormFields(data.pools || [], null)
    })
    if (!values) return
    if (!values.defaultPool) values.defaultPool = null
    await api('/capabilities', { method: 'POST', body: values })
    toast('能力已登记')
    return renderRoute()
  }

  ACTIONS['edit-capability'] = async function (element) {
    var data = state.cache[state.route] || {}
    var capability = (data.capabilities || []).filter(function (cap) { return cap.name === element.dataset.name })[0]
    if (!capability) return
    var values = await openForm({
      title: '编辑能力 ' + capability.name,
      size: 'lg',
      two: true,
      fields: capabilityFormFields(data.pools || [], capability)
    })
    if (!values) return
    if (!values.defaultPool) values.defaultPool = null
    await api('/capabilities', { method: 'POST', body: values })
    toast('能力已更新')
    return renderRoute()
  }

  // 连接器 / MCP
  function connectorList() {
    var data = state.cache.connectors || {}
    return data.connectors || []
  }

  function connectorById(id) {
    return findById(connectorList(), id)
  }

  function connectorMemberName(id) {
    var data = state.cache.connectors || {}
    var member = findById(data.members || [], id)
    return member ? member.name : id
  }

  function connectorWritable() {
    var permissions = (state.me && state.me.permissions) || []
    return permissions.indexOf('connectors:write') !== -1
  }

  function connectorFormFields(connector) {
    var visibility = (connector && connector.visibility) || { allMembers: false, memberIds: [] }
    var members = (state.cache.connectors || {}).members || []
    return [
      { name: 'name', label: '展示名', required: true, value: connector ? connector.name : '', placeholder: '例如：内部文档 MCP' },
      {
        name: 'serverName',
        label: 'MCP 命名空间',
        required: true,
        disabled: connector !== null,
        value: connector ? connector.serverName : '',
        help: connector ? '创建后不可修改；模型可见名为 mcp__命名空间__工具名。' : '[A-Za-z0-9_-]，1–32 字符；模型可见名为 mcp__命名空间__工具名。'
      },
      {
        name: 'transport',
        label: '传输方式',
        type: 'select',
        options: [{ value: 'stdio', label: 'stdio（本机子进程）' }, { value: 'streamable-http', label: 'streamable-http（远程）' }],
        value: connector ? connector.transport : 'stdio',
        disabled: connector !== null,
        help: connector ? '传输方式不可修改；端点变更会先断开当前连接。' : ''
      },
      { name: 'command', label: '启动命令', required: true, value: connector ? connector.command || '' : '', when: { field: 'transport', equals: 'stdio' }, help: '必须命中部署白名单（POBUDDY_MCP_ALLOWED_COMMANDS，缺省仅 node）。' },
      { name: 'args', label: '启动参数（逗号分隔）', type: 'comma', value: connector ? (connector.args || []).join(',') : '', when: { field: 'transport', equals: 'stdio' } },
      { name: 'cwd', label: '工作目录', value: connector ? connector.cwd || '' : '', when: { field: 'transport', equals: 'stdio' }, help: '可选；必须是绝对路径。' },
      { name: 'url', label: '端点 URL', required: true, value: connector ? connector.url || '' : '', when: { field: 'transport', equals: 'streamable-http' }, help: '只接受 https:// 或本机 http://127.0.0.1|localhost。' },
      {
        name: 'headerNames',
        label: '附加请求头名字（逗号分隔）',
        type: 'comma',
        value: connector ? (connector.headerNames || []).join(',') : '',
        when: { field: 'transport', equals: 'streamable-http' },
        help: '值在「凭证」里录入，只存 SecretStore，快照不落明文。'
      },
      { name: 'toolCallTimeoutMs', label: '单次调用预算（毫秒）', type: 'number', min: 1000, max: 120000, step: 500, value: connector ? connector.toolCallTimeoutMs : 30000, help: '1 000–120 000；超时返回 MCP_TIMEOUT 并取消底层请求。' },
      { name: 'enabled', label: '启用（停用后工具一律 fail-closed）', type: 'checkbox', value: connector ? connector.enabled : true, span: true },
      { name: 'allMembers', label: '全员可用（勾选后忽略下面的成员列表）', type: 'checkbox', value: visibility.allMembers, span: true },
      {
        name: 'memberIds',
        label: '指定成员',
        type: 'checks',
        value: visibility.memberIds || [],
        options: members.map(function (member) { return { value: member.id, label: member.name + ' · ' + member.role } })
      }
    ]
  }

  function connectorBody(connector, values) {
    var body = {
      name: String(values.name || '').trim(),
      toolCallTimeoutMs: values.toolCallTimeoutMs,
      enabled: values.enabled,
      visibility: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: [] }
    }
    if (connector.transport === 'stdio') {
      body.command = String(values.command || '').trim()
      body.args = values.args || []
      body.cwd = String(values.cwd || '').trim() || null
      return body
    }
    body.url = String(values.url || '').trim()
    body.headerNames = values.headerNames || []
    return body
  }

  ACTIONS['connector-create'] = async function () {
    var values = await openForm({
      title: '登记连接器',
      description: '创建后先录入凭证，「测试」只探测工具，「连接」才会登记工具能力。',
      size: 'lg',
      two: true,
      fields: connectorFormFields(null)
    })
    if (!values) return
    var createBody = {
      name: String(values.name || '').trim(),
      serverName: String(values.serverName || '').trim(),
      transport: values.transport,
      toolCallTimeoutMs: values.toolCallTimeoutMs,
      visibility: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: [] }
    }
    if (values.transport === 'stdio') {
      createBody.command = String(values.command || '').trim()
      createBody.args = values.args || []
      createBody.cwd = String(values.cwd || '').trim() || null
    } else {
      createBody.url = String(values.url || '').trim()
      createBody.headerNames = values.headerNames || []
    }
    var created = await api('/connectors', { method: 'POST', body: createBody })
    detailPanel('连接器已登记', '下一步：录入凭证 → 测试连接 → 连接；未授权状态不会向成员暴露。', kv([
      ['连接器', esc(created.name) + ' <span class="mono small">' + esc(created.serverName) + '</span>'],
      ['传输', esc(created.transport)],
      ['状态', connectorStatusBadge(created.connected, created.status)],
      ['授权', connectorScope(created)]
    ]), 'lg')
    return renderRoute()
  }

  ACTIONS['connector-edit'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var values = await openForm({
      title: '编辑连接器 ' + connector.name,
      description: '命名空间与传输方式不可改；端点、参数或启用状态变更会先断开旧连接。',
      size: 'lg',
      two: true,
      fields: connectorFormFields(connector)
    })
    if (!values) return
    await api('/connectors/' + encodeURIComponent(connector.id), { method: 'PATCH', body: connectorBody(connector, values) })
    closeTopModal()
    toast('连接器已更新')
    return renderRoute()
  }

  ACTIONS['connector-secret'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var headersHelp = (connector.headerNames || []).length
      ? '按 JSON 录入请求头值，只保存已声明的名字：' + connector.headerNames.join('、') + '。'
      : '可附加请求头值（JSON 对象）；未声明的请求头名字不会保存。'
    var values = await openForm({
      title: '凭证 · ' + connector.name,
      description: '只写不读：保存后只显示末 4 位提示，明文不进入审计、日志或任何响应。',
      size: 'lg',
      fields: [
        { name: 'token', label: '访问令牌 / 密钥', type: 'password', span: true, placeholder: connector.credentialHint ? '已配置 ' + connector.credentialHint + '，留空表示不变' : '尚未配置' },
        { name: 'headers', label: '请求头值（JSON）', type: 'json', rows: 4, span: true, help: headersHelp }
      ]
    })
    if (!values) return
    var secretBody = {}
    if (values.token) secretBody.token = values.token
    if (values.headers) secretBody.headers = values.headers
    if (Object.keys(secretBody).length === 0) return toast('没有可保存的凭证内容', 'err')
    var result = await api('/connectors/' + encodeURIComponent(connector.id) + '/secret', { method: 'PUT', body: secretBody })
    closeTopModal()
    toast('凭证已保存 ' + (result.credentialHint || ''))
    return renderRoute()
  }

  ACTIONS['connector-probe'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var result = await api('/connectors/' + encodeURIComponent(connector.id) + '/probe', { method: 'POST' })
    var tools = (result.tools || [])
      .map(function (tool) { return '<span class="chip mono">' + esc(tool.name) + '</span>' })
      .join('')
    detailPanel(
      result.ok ? '测试连接通过' : '测试连接失败',
      result.message || '探测不改变连接状态；确认无误后再点「连接」。',
      kv([
        ['工具数', n(result.toolCount)],
        ['耗时', n(result.durationMs) + ' ms'],
        ['server', result.serverInfo ? esc(result.serverInfo.name + ' v' + result.serverInfo.version) : '—']
      ]) +
        '<div class="small muted" style="margin:12px 0 6px">工具命名（mcp__' + esc(connector.serverName) + '__…）</div>' +
        '<div class="chips">' + (tools || '<span class="muted">无</span>') + '</div>',
      'lg'
    )
    return renderRoute()
  }

  ACTIONS['connector-connect'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var result = await api('/connectors/' + encodeURIComponent(connector.id) + '/connect', { method: 'POST' })
    toast('已连接：' + n(result.toolCount) + ' 个工具登记为 trusted 能力')
    return renderRoute()
  }

  ACTIONS['connector-disconnect'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var ok = await confirmDialog({
      title: '断开连接器',
      description: connector.name + ' · ' + connector.serverName,
      message: '断开后工具仍在模型工具集内，但下一次调用立即返回 CONNECTOR_NOT_CONNECTED 并写审计。',
      confirmLabel: '断开'
    })
    if (!ok) return
    await api('/connectors/' + encodeURIComponent(connector.id) + '/disconnect', { method: 'POST' })
    toast('连接器已断开')
    return renderRoute()
  }

  ACTIONS['connector-visibility'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var visibility = connector.visibility || { allMembers: false, memberIds: [] }
    var members = (state.cache.connectors || {}).members || []
    var values = await openForm({
      title: '授权范围 · ' + connector.name,
      description: '未授权成员既看不到连接器，也无法调用其工具；成员在端侧主动断开后同样立即失效。',
      size: 'lg',
      fields: [
        { name: 'allMembers', label: '全员可用（勾选后忽略下面的成员列表）', type: 'checkbox', value: visibility.allMembers, span: true },
        {
          name: 'memberIds',
          label: '指定成员',
          type: 'checks',
          value: visibility.memberIds || [],
          options: members.map(function (member) { return { value: member.id, label: member.name + ' · ' + member.role } })
        }
      ]
    })
    if (!values) return
    if (!values.allMembers && values.memberIds.length === 0) {
      var ok = await confirmDialog({
        title: '取消所有授权',
        message: '保存后该连接器对所有人不可见；已连接的工具调用会返回 CONNECTOR_NOT_AUTHORIZED。',
        warning: '如只是暂停使用，建议改用「编辑 → 停用」。',
        danger: true,
        confirmLabel: '仍然保存'
      })
      if (!ok) return
    }
    await api('/connectors/' + encodeURIComponent(connector.id) + '/visibility', {
      method: 'PUT',
      body: { allMembers: values.allMembers, memberIds: values.memberIds, teamIds: visibility.teamIds || [] }
    })
    closeTopModal()
    toast('授权范围已更新')
    return renderRoute()
  }

  ACTIONS['connector-revoke'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var ok = await confirmDialog({
      title: '吊销连接器',
      description: connector.name + ' · ' + connector.serverName,
      message: '立即断开底层连接、清空凭证并停用连接器；对应工具能力全部下线。',
      warning: '吊销不可恢复：需要重新录入凭证并重新启用后，再连接才会恢复工具。',
      danger: true,
      confirmLabel: '确认吊销'
    })
    if (!ok) return
    await api('/connectors/' + encodeURIComponent(connector.id) + '/revoke', { method: 'POST' })
    closeTopModal()
    toast('连接器已吊销')
    return renderRoute()
  }

  ACTIONS['connector-delete'] = async function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var ok = await confirmDialog({
      title: '删除连接器',
      description: connector.name + ' · ' + connector.serverName,
      message: '先断开连接、撤销工具能力并清空凭证，再删除记录；审计事件保留。',
      warning: '删除后模型可见的 mcp__' + connector.serverName + '__* 工具不再可用，相关会话下一次调用会失败。',
      danger: true,
      confirmLabel: '确认删除'
    })
    if (!ok) return
    await api('/connectors/' + encodeURIComponent(connector.id), { method: 'DELETE' })
    closeTopModal()
    toast('连接器已删除')
    return renderRoute()
  }

  ACTIONS['connector-detail'] = function (element) {
    var connector = connectorById(element.dataset.id)
    if (!connector) return
    var canWrite = connectorWritable()
    var tools = connector.tools || []
    var rows = tools.map(function (tool) {
      return {
        cells: [
          '<div class="cell-main mono small">' + esc(tool.name) + '</div>',
          '<span class="mono small">' + esc(tool.rawName) + '</span>',
          tool.enabled ? badge('启用', 'ok') : badge('停用', 'danger'),
          esc(mid(tool.description || '—', 90))
        ]
      }
    })
    var actions = canWrite
      ? '<div class="btn-group" style="margin-bottom:12px">' +
        '<button class="btn sm" data-action="connector-edit" data-id="' + esc(connector.id) + '">编辑</button>' +
        '<button class="btn sm" data-action="connector-visibility" data-id="' + esc(connector.id) + '">授权</button>' +
        '<button class="btn sm danger" data-action="connector-revoke" data-id="' + esc(connector.id) + '" data-name="' + esc(connector.name) + '">吊销</button>' +
        '<button class="btn sm danger" data-action="connector-delete" data-id="' + esc(connector.id) + '" data-name="' + esc(connector.name) + '">删除</button>' +
        '</div>'
      : ''
    detailPanel(
      connector.name,
      connector.lastError ? '最近错误：' + connector.lastError : '只读详情；凭证明文不出服务端。',
      actions +
        kv([
          ['命名空间', '<span class="mono">' + esc(connector.serverName) + '</span> · <span class="mono small">' + esc(connector.id) + '</span>'],
          ['传输', esc(connector.transport)],
          ['端点', '<span class="mono small">' + esc(connector.transport === 'stdio' ? [connector.command].concat(connector.args || []).join(' ') : connector.url || '—') + '</span>'],
          ['工作目录', connector.cwd ? '<span class="mono small">' + esc(connector.cwd) + '</span>' : '—'],
          ['请求头', (connector.headerNames || []).length ? '<span class="mono small">' + esc(connector.headerNames.join(', ')) + '</span>' : '—'],
          ['状态', connectorStatusBadge(connector.connected, connector.status) + (connector.enabled ? '' : ' ' + badge('停用', 'danger'))],
          ['调用预算', n(connector.toolCallTimeoutMs) + ' ms'],
          ['凭证', connector.credentialHint ? '<span class="mono small">' + esc(connector.credentialHint) + '</span> · ' + ago(connector.credentialUpdatedAt) : badge('未配置', 'warn')],
          ['授权', connectorScope(connector) + '<span class="muted small"> · ' + n(connector.authorizedMemberCount) + ' 名成员</span>'],
          ['最近探测', connector.lastProbeAt ? esc(fmt(connector.lastProbeAt) + ' · ' + (connector.lastProbeResult || '')) : '—'],
          ['已断开成员', (connector.revokedMemberIds || []).length ? esc((connector.revokedMemberIds || []).map(connectorMemberName).join('、')) : '无']
        ]) +
        '<div class="small muted" style="margin:14px 0 6px">工具清单（' + n(tools.length) + '）</div>' +
        table(['模型可见名', '原始名', '状态', '说明'], rows, {
          emptyTitle: '尚无工具',
          emptyText: '先「测试」或「连接」以探测工具清单；探测成功不会登记能力。'
        }),
      'xl'
    )
  }

  // 专家 / 自定义 Agent
  function expertList() {
    var data = state.cache.experts || {}
    return data.experts || []
  }

  function expertById(id) {
    return findById(expertList(), id)
  }

  function expertFormFields(expert, options) {
    options = options || {}
    var data = state.cache.experts || {}
    var config = (expert && expert.config) || {}
    var visibility = (expert && expert.visibility) || { allMembers: false, memberIds: [] }
    var withConfig = options.withConfig !== false
    var fields = [
      { name: 'displayName', label: '展示名', required: true, value: expert ? expert.displayName : '', placeholder: '例如：治安态势分析' },
      {
        name: 'name',
        label: '技术名',
        value: expert ? expert.name : '',
        disabled: expert !== null && expert !== undefined,
        help: '英文 kebab-case；创建后不可修改，留空自动生成。'
      },
      { name: 'category', label: '领域', value: expert ? expert.category : '通用', placeholder: '治安管理 / 案件办理 / 公文文稿' },
      { name: 'tags', label: '标签（逗号分隔）', type: 'comma', value: expert ? (expert.tags || []).join(',') : '' },
      { name: 'description', label: '一句话说明', type: 'textarea', rows: 2, span: true, value: expert ? expert.description : '' },
      { name: 'whenToUse', label: '何时使用', type: 'textarea', rows: 2, span: true, value: expert ? expert.whenToUse : '' }
    ]
    if (expert === null || expert === undefined) {
      fields.push({
        name: 'ownerId',
        label: '归属人',
        type: 'select',
        options: (data.members || []).map(function (member) { return { value: member.id, label: member.name + ' · ' + member.role } }),
        value: (data.members || []).length ? data.members[0].id : ''
      })
    }
    fields.push(
      { name: 'sortOrder', label: '排序（越小越靠前）', type: 'number', min: 0, max: 10000, step: 10, value: expert ? expert.sortOrder : 100 },
      { name: 'featured', label: '广场推荐', type: 'checkbox', value: expert ? expert.featured : false, span: true },
      { name: 'allMembers', label: '全员可用（勾选后忽略下面的成员列表）', type: 'checkbox', value: visibility.allMembers, span: true },
      {
        name: 'memberIds',
        label: '指定成员',
        type: 'checks',
        value: visibility.memberIds || [],
        options: (data.members || []).map(function (member) { return { value: member.id, label: member.name + ' · ' + member.role } })
      },
      {
        name: 'teamIds',
        label: '指定团队',
        type: 'checks',
        value: visibility.teamIds || [],
        options: (data.teams || []).map(function (team) { return { value: team, label: team } })
      }
    )
    if (!withConfig) return fields
    fields.push(
      { name: 'configSection', label: '运行配置（发布时冻结为版本快照）', type: 'section' },
      {
        name: 'modelId',
        label: '绑定模型',
        type: 'select',
        options: (data.models || []).map(function (model) {
          return { value: model.id, label: model.displayName + (model.status === 'enabled' ? '' : '（已停用）') }
        }),
        value: config.modelId || ((data.models || [])[0] ? data.models[0].id : '')
      },
      { name: 'reasoningEffort', label: '推理强度（可选）', value: config.reasoningEffort || '', placeholder: 'low / medium / high' },
      { name: 'systemPrompt', label: '系统提示', type: 'textarea', rows: 6, span: true, required: true, value: config.systemPrompt || '' },
      {
        name: 'tools',
        label: '绑定工具（逗号分隔）',
        type: 'comma',
        value: (config.tools || []).join(','),
        help: '必须命中部署工具目录：' + ((data.toolNames || []).join(', ') || '（当前目录为空）')
      },
      {
        name: 'skills',
        label: '绑定技能（ID，逗号分隔）',
        type: 'comma',
        value: (config.skills || []).join(','),
        help: '只允许已发布技能：' + ((data.skills || []).map(function (skill) { return skill.name + '=' + skill.id }).join(', ') || '（暂无）')
      },
      {
        name: 'knowledge',
        label: '绑定知识库（ID，逗号分隔）',
        type: 'comma',
        value: (config.knowledge || []).join(','),
        help: '只允许已发布资源：' + ((data.knowledge || []).map(function (item) { return item.name + '=' + item.id }).join(', ') || '（暂无）')
      },
      { name: 'greeting', label: '问候语', value: config.greeting || '' },
      { name: 'starters', label: '开场提问（逗号分隔）', type: 'comma', value: (config.starters || []).join(',') }
    )
    return fields
  }

  function expertConfigPayload(values) {
    return {
      modelId: String(values.modelId || ''),
      systemPrompt: String(values.systemPrompt || ''),
      tools: values.tools || [],
      skills: values.skills || [],
      knowledge: values.knowledge || [],
      reasoningEffort: String(values.reasoningEffort || '').trim() || null,
      greeting: String(values.greeting || ''),
      starters: values.starters || []
    }
  }

  ACTIONS['expert-create'] = async function () {
    var values = await openForm({
      title: '创建专家',
      description: '创建后为草稿；发布生成不可变版本，授权后才进入端侧专家广场。',
      size: 'lg',
      two: true,
      fields: expertFormFields(null)
    })
    if (!values) return
    var body = {
      displayName: String(values.displayName || '').trim(),
      category: String(values.category || '').trim() || '通用',
      description: String(values.description || '').trim(),
      whenToUse: String(values.whenToUse || '').trim(),
      tags: values.tags || [],
      sortOrder: values.sortOrder,
      featured: values.featured === true,
      visibility: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: values.teamIds || [] },
      ownerId: values.ownerId,
      config: expertConfigPayload(values)
    }
    if (String(values.name || '').trim().length > 0) body.name = String(values.name).trim()
    var created = await api('/experts', { method: 'POST', body: body })
    detailPanel(
      '专家已创建（草稿）',
      '下一步：确认配置后「发布」，再按需授权成员；未发布不会进入广场。',
      kv([
        ['专家', esc(created.displayName) + ' <span class="mono small">' + esc(created.name) + '</span>'],
        ['状态', expertStatusBadge(created.status)],
        ['模型', esc(created.modelDisplayName || created.config.modelId)],
        ['版本', '<span class="mono">v' + esc(created.version) + '</span> · 尚未发布']
      ]),
      'lg'
    )
    return renderRoute()
  }

  ACTIONS['expert-edit'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var draft = expert.status === 'draft'
    var values = await openForm({
      title: '编辑专家 ' + expert.displayName,
      description: draft ? '草稿可自由修改配置；发布后修改配置必须发布新版本。' : '已发布专家只允许改元数据与授权。',
      size: 'lg',
      two: true,
      fields: expertFormFields(expert, { withConfig: draft })
    })
    if (!values) return
    var body = {
      displayName: String(values.displayName || '').trim(),
      category: String(values.category || '').trim() || '通用',
      description: String(values.description || '').trim(),
      whenToUse: String(values.whenToUse || '').trim(),
      tags: values.tags || [],
      sortOrder: values.sortOrder,
      featured: values.featured === true,
      visibility: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: values.teamIds || [] }
    }
    if (draft) body.config = expertConfigPayload(values)
    await api('/experts/' + encodeURIComponent(expert.id), { method: 'PATCH', body: body })
    closeTopModal()
    toast('专家已更新')
    return renderRoute()
  }

  ACTIONS['expert-publish'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var config = expert.config || {}
    var values = await openForm({
      title: '发布专家 ' + expert.displayName,
      description: '发布冻结当前配置为不可变版本；已有会话继续使用旧版本，新会话使用本次版本。',
      size: 'lg',
      two: true,
      submitLabel: '发布',
      fields: [
        { name: 'version', label: '版本号（留空自动递增）', value: '', placeholder: '1.0.0' },
        { name: 'message', label: '变更说明', value: '', placeholder: '例如：收紧定性口径' },
        { name: 'configSection', label: '本次发布配置', type: 'section' },
        {
          name: 'modelId',
          label: '绑定模型',
          type: 'select',
          options: ((state.cache.experts || {}).models || []).map(function (model) {
            return { value: model.id, label: model.displayName + (model.status === 'enabled' ? '' : '（已停用）') }
          }),
          value: config.modelId || ''
        },
        { name: 'systemPrompt', label: '系统提示', type: 'textarea', rows: 6, span: true, required: true, value: config.systemPrompt || '' },
        { name: 'tools', label: '绑定工具（逗号分隔）', type: 'comma', value: (config.tools || []).join(',') },
        { name: 'skills', label: '绑定技能（ID，逗号分隔）', type: 'comma', value: (config.skills || []).join(',') },
        { name: 'knowledge', label: '绑定知识库（ID，逗号分隔）', type: 'comma', value: (config.knowledge || []).join(',') },
        { name: 'reasoningEffort', label: '推理强度（可选）', value: config.reasoningEffort || '' },
        { name: 'greeting', label: '问候语', value: config.greeting || '' },
        { name: 'starters', label: '开场提问（逗号分隔）', type: 'comma', value: (config.starters || []).join(',') }
      ]
    })
    if (!values) return
    var body = { message: String(values.message || '').trim(), config: expertConfigPayload(values) }
    var version = String(values.version || '').trim()
    if (version.length > 0) body.version = version
    var published = await api('/experts/' + encodeURIComponent(expert.id) + '/publish', { method: 'POST', body: body })
    toast('已发布 v' + published.publishedVersion)
    return renderRoute()
  }

  ACTIONS['expert-offline'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var ok = await confirmDialog({
      title: '下架专家',
      message: '下架后新会话不能选择该专家；已绑定会话继续使用锁定的历史版本。',
      warning: '重新发布会产生新版本号。',
      confirmLabel: '下架',
      danger: true
    })
    if (!ok) return
    await api('/experts/' + encodeURIComponent(expert.id) + '/offline', { method: 'POST' })
    toast('专家已下架')
    return renderRoute()
  }

  ACTIONS['expert-visibility'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var data = state.cache.experts || {}
    var visibility = expert.visibility || {}
    var values = await openForm({
      title: '专家授权 ' + expert.displayName,
      description: '未授权成员在端侧看不到该专家；创建会话会被拒绝并审计。',
      fields: [
        { name: 'allMembers', label: '全员可用', type: 'checkbox', value: visibility.allMembers === true },
        {
          name: 'memberIds',
          label: '指定成员',
          type: 'checks',
          value: visibility.memberIds || [],
          options: (data.members || []).map(function (member) { return { value: member.id, label: member.name + ' · ' + member.role } })
        },
        {
          name: 'teamIds',
          label: '指定团队',
          type: 'checks',
          value: visibility.teamIds || [],
          options: (data.teams || []).map(function (team) { return { value: team, label: team } })
        }
      ]
    })
    if (!values) return
    await api('/experts/' + encodeURIComponent(expert.id) + '/visibility', {
      method: 'PUT',
      body: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: values.teamIds || [] }
    })
    toast('授权已更新')
    return renderRoute()
  }

  ACTIONS['expert-order'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var values = await openForm({
      title: '排序与推荐 ' + expert.displayName,
      description: '广场按推荐优先、排序值升序展示。',
      fields: [
        { name: 'sortOrder', label: '排序值', type: 'number', min: 0, max: 10000, step: 10, value: expert.sortOrder },
        { name: 'featured', label: '广场推荐', type: 'checkbox', value: expert.featured === true }
      ]
    })
    if (!values) return
    await api('/experts/' + encodeURIComponent(expert.id) + '/order', {
      method: 'PUT',
      body: { sortOrder: values.sortOrder, featured: values.featured === true }
    })
    toast('排序已更新')
    return renderRoute()
  }

  ACTIONS['expert-delete'] = async function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var ok = await confirmDialog({
      title: '删除专家草稿',
      message: '只允许删除从未发布过的草稿；删除后不可恢复。',
      confirmLabel: '删除',
      danger: true
    })
    if (!ok) return
    await api('/experts/' + encodeURIComponent(expert.id), { method: 'DELETE' })
    toast('草稿已删除')
    return renderRoute()
  }

  ACTIONS['expert-detail'] = function (element) {
    var expert = expertById(element.dataset.id)
    if (!expert) return
    var config = expert.config || {}
    var versions = expert.versionHistory || []
    var versionRows = versions.map(function (version) {
      return {
        cells: [
          '<span class="mono">v' + esc(version.version) + '</span>' + (version.current ? ' ' + badge('当前', 'ok') : ''),
          esc(version.message || '—'),
          esc(version.modelId),
          n(version.toolCount) + ' 工具 / ' + n(version.skillCount) + ' 技能',
          esc(version.createdBy),
          esc(fmt(version.createdAt))
        ]
      }
    })
    var skillRows = (expert.boundSkills || []).map(function (skill) {
      return { cells: [esc(skill.displayName), '<span class="mono small">' + esc(skill.name) + '</span>', '<span class="mono">v' + esc(skill.version) + '</span>', esc(skill.status || '—')] }
    })
    var knowledgeRows = (expert.boundKnowledge || []).map(function (item) {
      return { cells: [esc(item.displayName), '<span class="mono small">' + esc(item.name) + '</span>', '<span class="mono">v' + esc(item.version) + '</span>', esc(item.status || '—')] }
    })
    detailPanel(
      expert.displayName,
      expert.whenToUse || expert.description || '专家详情；系统提示仅管理端与创建人可见。',
      kv([
        ['技术名', '<span class="mono">' + esc(expert.name) + '</span> · <span class="mono small">' + esc(expert.id) + '</span>'],
        ['状态', expertStatusBadge(expert.status) + ' · 归属 ' + esc(expert.ownerName || expert.ownerId)],
        ['领域 / 标签', esc(expert.category) + ' · ' + esc((expert.tags || []).join('、') || '无标签')],
        ['版本', '<span class="mono">v' + esc(expert.publishedVersion || expert.version) + '</span> · 历史上共 ' + n((expert.versions || []).length) + ' 个'],
        ['模型', esc(expert.modelDisplayName || config.modelId) + (config.reasoningEffort ? ' · ' + esc(config.reasoningEffort) : '')],
        ['授权', expertScope(expert, (state.cache.experts || {}).members || []) + '<span class="muted small"> · ' + n(expert.authorizedMemberCount) + ' 名成员</span>'],
        ['使用', n(expert.sessionCount) + ' 次会话 · ' + n(expert.uniqueMemberCount) + ' 名成员'],
        ['问候语', esc(config.greeting || '—')]
      ]) +
        '<div class="small muted" style="margin:14px 0 6px">系统提示（发布快照）</div>' +
        '<pre class="code-block small" style="white-space:pre-wrap">' + esc(config.systemPrompt || '') + '</pre>' +
        '<div class="small muted" style="margin:14px 0 6px">开场提问</div>' +
        '<div class="chips">' + ((config.starters || []).map(function (text) { return '<span class="chip">' + esc(text) + '</span>' }).join('') || '<span class="muted small">无</span>') + '</div>' +
        '<div class="small muted" style="margin:14px 0 6px">绑定技能（' + n((expert.boundSkills || []).length) + '）</div>' +
        table(['技能', '技术名', '版本', '状态'], skillRows, { emptyTitle: '未绑定技能' }) +
        '<div class="small muted" style="margin:14px 0 6px">绑定知识库（' + n((expert.boundKnowledge || []).length) + '）</div>' +
        table(['资源', '技术名', '版本', '状态'], knowledgeRows, { emptyTitle: '未绑定知识库' }) +
        '<div class="small muted" style="margin:14px 0 6px">版本历史</div>' +
        table(['版本', '说明', '模型', '绑定', '操作人', '时间'], versionRows, { emptyTitle: '尚未发布' }),
      'xl'
    )
  }

  // 策略
  ACTIONS['add-dlp'] = async function () {
    var values = await openForm({
      title: '新增 DLP 规则',
      description: '正则按大小写不敏感编译；保存前会校验。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'name', label: '规则名', required: true },
        { name: 'scope', label: '作用域', type: 'select', options: [{ value: 'context-pre', label: '上下文前置' }, { value: 'tool-output', label: '工具输出' }] },
        { name: 'pattern', label: '正则模式', required: true, span: true, placeholder: '\\bsecret_[A-Za-z0-9]{16}\\b' },
        { name: 'action', label: '动作', type: 'select', options: [{ value: 'block', label: '阻断' }, { value: 'redact', label: '脱敏' }] },
        { name: 'severity', label: '级别', type: 'select', options: ['low', 'medium', 'high'] }
      ]
    })
    if (!values) return
    await api('/policies/dlp', { method: 'POST', body: values })
    toast('规则已新增，策略版本已递增')
    return renderRoute()
  }

  ACTIONS['edit-dlp'] = async function (element) {
    var data = state.cache[state.route] || {}
    var rules = (data.policies && data.policies.dlp) || []
    var rule = findById(rules, element.dataset.id)
    if (!rule) return
    var values = await openForm({
      title: '编辑 DLP 规则',
      size: 'lg',
      two: true,
      fields: [
        { name: 'name', label: '规则名', value: rule.name, required: true },
        { name: 'scope', label: '作用域', type: 'select', options: [{ value: 'context-pre', label: '上下文前置' }, { value: 'tool-output', label: '工具输出' }], value: rule.scope },
        { name: 'pattern', label: '正则模式', value: rule.pattern, required: true, span: true },
        { name: 'action', label: '动作', type: 'select', options: [{ value: 'block', label: '阻断' }, { value: 'redact', label: '脱敏' }], value: rule.action },
        { name: 'severity', label: '级别', type: 'select', options: ['low', 'medium', 'high'], value: rule.severity },
        { name: 'enabled', label: '启用', type: 'checkbox', value: rule.enabled, span: true },
        { name: 'falsePositiveAppeal', label: '允许误报申诉', type: 'checkbox', value: rule.falsePositiveAppeal, span: true }
      ]
    })
    if (!values) return
    await api('/policies/dlp/' + encodeURIComponent(rule.id), { method: 'PATCH', body: values })
    toast('规则已更新')
    return renderRoute()
  }

  ACTIONS['toggle-dlp'] = async function (element) {
    await api('/policies/dlp/' + encodeURIComponent(element.dataset.id), {
      method: 'PATCH',
      body: { enabled: element.dataset.enabled === 'true' }
    })
    toast('规则状态已更新')
    return renderRoute()
  }

  ACTIONS['delete-dlp'] = async function (element) {
    var ok = await confirmDialog({
      title: '删除 DLP 规则 ' + (element.dataset.name || ''),
      message: '删除后规则立即不再生效，历史版本仍可回滚。',
      danger: true,
      confirmLabel: '删除'
    })
    if (!ok) return
    await api('/policies/dlp/' + encodeURIComponent(element.dataset.id), { method: 'DELETE' })
    toast('规则已删除')
    return renderRoute()
  }

  ACTIONS['test-dlp'] = async function () {
    var values = await openForm({
      title: 'DLP 试跑',
      description: '只做本地规则匹配与脱敏预览，不修改策略。',
      size: 'lg',
      fields: [
        { name: 'scope', label: '作用域', type: 'select', options: [{ value: 'context-pre', label: '上下文前置' }, { value: 'tool-output', label: '工具输出' }] },
        { name: 'text', label: '待检测文本', type: 'textarea', rows: 6, required: true, span: true }
      ]
    })
    if (!values) return
    var result = await api('/pep/dlp/test', { method: 'POST', body: values })
    detailPanel('DLP 试跑结果', result.blocked ? '命中阻断规则：内容不得进入模型上下文。' : '未命中阻断规则。', '<div class="stack" style="gap:12px">' +
      '<div class="chips">' + (result.matches.length ? result.matches.map(function (match) { return '<span class="chip">' + esc(match.name) + ' · ' + esc(match.action) + '</span>' }).join('') : '<span class="chip">无命中</span>') + '</div>' +
      (result.blocked ? '<div class="alert critical"><span class="icon">!</span><div class="body"><b>已阻断</b><p>不会进入模型上下文。</p></div></div>' : '') +
      '<pre class="code">' + esc(result.redacted) + '</pre></div>', 'lg')
  }

  ACTIONS['edit-approval'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.policies && data.policies.approval) || {}
    var members = data.members || []
    var values = await openForm({
      title: '编辑工具审批策略',
      description: '超时动作固定为 deny（fail-closed），不可改为放行。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'enabled', label: '启用审批', type: 'checkbox', value: policy.enabled, span: true },
        { name: 'requireFor', label: '需审批信任级别', type: 'checks', options: ['trusted', 'code', 'device'], value: policy.requireFor || [], span: true },
        { name: 'toolPatterns', label: '工具模式（逗号分隔）', type: 'comma', value: (policy.toolPatterns || []).join(','), span: true },
        { name: 'approvers', label: '审批人', type: 'checks', options: members.map(function (m) { return { value: m.id, label: m.name + ' · ' + m.role } }), value: policy.approvers || [], span: true },
        { name: 'delegates', label: '代理人映射（JSON）', type: 'json', value: JSON.stringify(policy.delegates || {}, null, 2), rows: 4, span: true, help: '格式：{"审批人ID":["代理人ID"]}' },
        { name: 'timeoutSeconds', label: '超时（秒）', type: 'number', value: policy.timeoutSeconds, min: 30, span: true }
      ]
    })
    if (!values) return
    await api('/policies/approval', { method: 'PUT', body: values })
    toast('审批策略已更新')
    return renderRoute()
  }

  ACTIONS['edit-routing'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.policies && data.policies.routing) || {}
    var high = policy.highCompliance || {}
    var values = await openForm({
      title: '编辑路由策略',
      description: 'fail-closed 与默认拒绝固定开启；高合规约束直接影响路由模拟与执行。',
      size: 'lg',
      fields: [
        { name: 'forceContainer', label: '高合规强制容器（code 能力）', type: 'checkbox', value: high.forceContainer },
        { name: 'egressAllowlist', label: '高合规强制 egress 白名单', type: 'checkbox', value: high.egressAllowlist },
        { name: 'allowDesktop', label: '高合规允许桌面承接', type: 'checkbox', value: high.allowDesktop },
        { name: 'allowSsh', label: '高合规允许 SSH 承接', type: 'checkbox', value: high.allowSsh },
        { name: 'allowLocal', label: '高合规允许 local 承接', type: 'checkbox', value: high.allowLocal }
      ]
    })
    if (!values) return
    await api('/policies/routing', {
      method: 'PUT',
      body: {
        highCompliance: {
          forceContainer: values.forceContainer,
          egressAllowlist: values.egressAllowlist,
          allowDesktop: values.allowDesktop,
          allowSsh: values.allowSsh,
          allowLocal: values.allowLocal
        }
      }
    })
    toast('路由策略已更新')
    return renderRoute()
  }

  ACTIONS['edit-egress'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.policies && data.policies.egress) || {}
    var values = await openForm({
      title: '编辑出网策略',
      description: '容器强制白名单；私网与回环地址不允许登记。',
      size: 'lg',
      fields: [
        { name: 'containerAllowlist', label: '容器 egress 白名单（逗号分隔）', type: 'comma', value: (policy.containerAllowlist || []).join(','), span: true, help: '支持 *.example.com 通配。' }
      ]
    })
    if (!values) return
    await api('/policies/egress', { method: 'PUT', body: values })
    toast('出网策略已更新')
    return renderRoute()
  }

  ACTIONS['edit-personal'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.policies && data.policies.personal) || {}
    var members = data.members || []
    var values = await openForm({
      title: '个人模式治理',
      description: 'local 模式是例外通道：默认关闭，开启后仅白名单成员可创建。',
      warning: 'local 会话审计完整性低于 managed，管理台会标注为弱投影。',
      size: 'lg',
      danger: false,
      fields: [
        { name: 'enabled', label: '全局启用 local 模式', type: 'checkbox', value: policy.enabled },
        { name: 'requiresOwnDevice', label: '仅允许本人设备', type: 'checkbox', value: policy.requiresOwnDevice },
        { name: 'allowedMembers', label: '白名单成员（空 = 无人可用）', type: 'checks', options: members.map(function (m) { return { value: m.id, label: m.name + ' · ' + m.role } }), value: policy.allowedMembers || [], span: true }
      ]
    })
    if (!values) return
    await api('/policies/personal', { method: 'PUT', body: values })
    toast('个人模式策略已更新')
    return renderRoute()
  }

  ACTIONS['rollback-policy'] = async function (element) {
    var ok = await confirmDialog({
      title: '回滚策略到 v' + element.dataset.version,
      message: '回滚会生成一个新的策略版本，历史版本不会被删除。',
      warning: '回滚动作本身会写审计。',
      confirmLabel: '回滚'
    })
    if (!ok) return
    await api('/policies/versions/' + encodeURIComponent(element.dataset.version) + '/rollback', { method: 'POST' })
    toast('策略已回滚')
    return renderRoute()
  }

  ACTIONS['check-egress'] = async function () {
    var values = await openForm({
      title: '出网探测',
      description: '只做策略判定，不实际发起网络连接。',
      fields: [{ name: 'host', label: '目标主机', required: true, placeholder: 'registry.npmjs.org' }]
    })
    if (!values) return
    var result = await api('/pep/egress/check', { method: 'POST', body: values })
    detailPanel('出网探测结果', result.note, kv([
      ['目标', '<span class="mono">' + esc(result.host) + '</span>'],
      ['判定', result.allowed ? badge('放行', 'ok') : badge('拒绝', 'danger')],
      ['私网/回环', result.privateHost ? badge('是', 'danger') : badge('否', 'ok')],
      ['命中白名单', result.matchedAllowlist ? badge('是', 'ok') : badge('否', 'warn')]
    ]), 'lg')
  }

  // 网关：模型配置（模型目录 + Provider 合并编辑）与管理端 §6
  function gatewayData() {
    return state.cache[state.route] || {}
  }

  function providerList() {
    return (gatewayData().gateway && gatewayData().gateway.providers) || []
  }

  function modelList() {
    return (gatewayData().gateway && gatewayData().gateway.models) || []
  }

  function providerById(providerId) {
    return findById(providerList(), providerId)
  }

  function memberOptions() {
    var members = (gatewayData().gateway && gatewayData().gateway.members) || []
    return members.map(function (member) { return { value: member.id, label: member.name + ' · ' + member.id } })
  }

  ACTIONS['gateway-tab'] = function (element) {
    state.gatewayTab = element.dataset.id
    var data = state.cache[state.route]
    var content = $('#content')
    if (data && content && state.route === 'gateway') {
      content.innerHTML = viewFor('gateway', data)
      return
    }
    return renderRoute()
  }

  /** 目录 ID 由 <providerId>/<model ID> 自动拼接；新建 Provider 时先留空，创建成功后回填。 */
  function composedCatalogId(providerId, modelId) {
    var provider = String(providerId || '').trim()
    var model = String(modelId || '').trim()
    if (!provider || provider === '__new__' || !model) return ''
    return provider + '/' + model
  }

  /**
   * 模型配置 = 模型目录条目 + 其 Provider 接入，一个表单维护。
   * 创建时可选已有 Provider 或就地新建；编辑时直接改所属 Provider 的名称、地址与密钥。
   */
  function modelFormFields(model) {
    var provider = model ? providerById(model.providerId) : null
    var providers = providerList()
    var options = providers
      .filter(function (item) { return item.status === 'enabled' })
      .map(function (item) {
        return { value: item.id, label: item.name + ' · ' + mid(item.baseUrl || '未录入地址', 32) }
      })
    if (!model) options.push({ value: '__new__', label: '新建 Provider…' })

    var fields = [
      { type: 'section', label: '模型' },
      { name: 'modelId', label: '模型 ID（调用 LLM API 时作为 model 传参）', required: true, value: model ? model.modelId || model.id : '', help: '必须是上游 GET /models 返回的 id，而非展示名 name；例如 deepseek-flash' },
      {
        name: 'catalogId',
        label: '目录 ID（自动生成）',
        value: model ? model.id : '',
        disabled: true,
        compute: function (values) {
          return model ? model.id : composedCatalogId(values.providerId, values.modelId)
        },
        help: '由 <providerId>/<model ID> 自动拼接；创建后不可改，会话与审计以此为准'
      },
      {
        name: 'displayName',
        label: '展示名',
        value: model ? model.displayName : '',
        placeholder: '留空则与目录 ID 相同',
        defaultTo: model ? undefined : function (values) {
          return composedCatalogId(values.providerId, values.modelId)
        },
        help: '默认与目录 ID 相同，可按需修改；端侧展示用'
      },
      { name: 'contextWindow', label: '上下文窗口（tokens）', type: 'number', required: true, value: model ? model.contextWindow : 65536, min: 1024, max: 10000000 },
      { name: 'maxOutputTokens', label: '最大输出（tokens）', type: 'number', required: true, value: model ? model.maxOutputTokens : 8192, min: 1 },
      { name: 'defaultMaxTokens', label: '默认输出（tokens）', type: 'number', value: model ? model.defaultMaxTokens : 4096, min: 1 },
      { name: 'supportsTools', label: '支持工具调用', type: 'checkbox', value: model ? model.supportsTools : true },
      { name: 'supportsReasoning', label: '支持推理', type: 'checkbox', value: model ? model.supportsReasoning : false },
      { name: 'supportsVision', label: '支持图片输入（视觉）', type: 'checkbox', value: model ? model.supportsVision === true : false },
      { type: 'section', label: 'Provider 接入' }
    ]

    if (model) {
      fields.push(
        { name: 'providerName', label: 'Provider 名称', required: !!provider, value: provider ? provider.name : '', disabled: !provider },
        { name: 'baseUrl', label: '接入地址', required: !!provider, value: provider ? provider.baseUrl : '', placeholder: 'https://api.deepseek.com/v1', help: '只填到版本前缀；仅 https，回环地址可用 http' },
        { name: 'apiKey', label: 'API Key（留空保持不变）', type: 'password', value: '', span: true, placeholder: provider && provider.apiKeyHint ? provider.apiKeyHint : '未配置，留空则不改', help: '只写不读；保存后仅显示末 4 位' },
        { name: 'timeoutMs', label: '超时（毫秒）', type: 'number', value: provider ? provider.timeoutMs : 120000, min: 30000, max: 600000 },
        { name: 'maxRetries', label: '重试次数', type: 'number', value: provider ? provider.maxRetries : 1, min: 0, max: 3 }
      )
      return fields
    }

    fields.push(
      { name: 'providerId', label: '接入 Provider', type: 'select', options: options, value: options.length > 1 ? options[0].value : '__new__', span: true, help: '选择已有接入直接复用；选「新建 Provider」后填写下面的接入信息' },
      { name: 'providerName', label: 'Provider 名称', required: true, value: '', when: { field: 'providerId', equals: '__new__' } },
      { name: 'baseUrl', label: '接入地址', required: true, value: 'https://api.deepseek.com/v1', when: { field: 'providerId', equals: '__new__' }, help: '仅 https，回环地址可用 http' },
      { name: 'apiKey', label: 'API Key', type: 'password', value: '', span: true, when: { field: 'providerId', equals: '__new__' }, help: '只写不读；可稍后补录' },
      { name: 'timeoutMs', label: '超时（毫秒）', type: 'number', value: 120000, min: 30000, max: 600000, when: { field: 'providerId', equals: '__new__' } },
      { name: 'maxRetries', label: '重试次数', type: 'number', value: 1, min: 0, max: 3, when: { field: 'providerId', equals: '__new__' } }
    )
    return fields
  }

  ACTIONS['create-model'] = async function () {
    var values = await openForm({
      title: '新建模型配置',
      description: '模型字段与 Provider 接入一起保存；新建模型默认不授权任何成员。',
      two: true,
      size: 'lg',
      fields: modelFormFields(null)
    })
    if (!values) return
    var providerId = values.providerId
    var modelId = String(values.modelId || '').trim()
    var maxOutputTokens = Math.min(values.maxOutputTokens, values.contextWindow)
    var defaultMaxTokens = values.defaultMaxTokens
    if (defaultMaxTokens === undefined || defaultMaxTokens > maxOutputTokens) defaultMaxTokens = maxOutputTokens
    if (providerId === '__new__') {
      var providerBody = {
        name: String(values.providerName || '').trim(),
        baseUrl: String(values.baseUrl || '').trim(),
        timeoutMs: values.timeoutMs,
        maxRetries: values.maxRetries
      }
      if (values.apiKey) providerBody.apiKey = values.apiKey
      var created = await api('/providers', { method: 'POST', body: providerBody })
      providerId = created.id
    }
    var catalogId = composedCatalogId(providerId, modelId)
    await api('/models', {
      method: 'POST',
      body: {
        id: catalogId,
        modelId: modelId,
        providerId: providerId,
        displayName: String(values.displayName || '').trim() || catalogId,
        contextWindow: values.contextWindow,
        maxOutputTokens: maxOutputTokens,
        defaultMaxTokens: defaultMaxTokens,
        supportsTools: values.supportsTools,
        supportsReasoning: values.supportsReasoning,
        supportsVision: values.supportsVision === true
      }
    })
    state.gatewayTab = 'models'
    toast('模型配置已创建（默认未授权）')
    return renderRoute()
  }

  ACTIONS['edit-model'] = async function (element) {
    var model = findById(modelList(), element.dataset.id)
    if (!model) return
    var provider = providerById(model.providerId)
    var values = await openForm({
      title: '编辑模型配置 ' + model.id,
      description: '模型字段与 Provider 接入一起保存；接入被多个模型共用时，地址与密钥改动会一并生效。密钥留空表示不修改。',
      two: true,
      size: 'lg',
      fields: modelFormFields(model)
    })
    if (!values) return
    var maxOutputTokens = Math.min(values.maxOutputTokens, values.contextWindow)
    var defaultMaxTokens = values.defaultMaxTokens
    if (defaultMaxTokens === undefined || defaultMaxTokens > maxOutputTokens) defaultMaxTokens = maxOutputTokens
    if (provider) {
      var providerChanged =
        String(values.providerName || '').trim() !== provider.name ||
        String(values.baseUrl || '').trim() !== provider.baseUrl ||
        values.timeoutMs !== provider.timeoutMs ||
        values.maxRetries !== provider.maxRetries
      if (providerChanged) {
        await api('/providers/' + encodeURIComponent(provider.id), {
          method: 'PATCH',
          body: {
            name: String(values.providerName || '').trim(),
            baseUrl: String(values.baseUrl || '').trim(),
            timeoutMs: values.timeoutMs,
            maxRetries: values.maxRetries
          }
        })
      }
      if (values.apiKey && String(values.apiKey).trim().length > 0) {
        await api('/providers/' + encodeURIComponent(provider.id) + '/secret', { method: 'PUT', body: { apiKey: values.apiKey } })
      }
    }
    await api('/models/' + encodeURIComponent(model.id), {
      method: 'PATCH',
      body: {
        modelId: String(values.modelId || '').trim(),
        displayName: String(values.displayName || '').trim(),
        contextWindow: values.contextWindow,
        maxOutputTokens: maxOutputTokens,
        defaultMaxTokens: defaultMaxTokens,
        supportsTools: values.supportsTools,
        supportsReasoning: values.supportsReasoning,
        supportsVision: values.supportsVision === true
      }
    })
    toast('模型配置已更新')
    return renderRoute()
  }

  ACTIONS['rotate-secret'] = async function (element) {
    var provider = findById(providerList(), element.dataset.id)
    if (!provider) return
    var ok = await confirmDialog({
      title: '轮换密钥',
      description: provider.name,
      message: '旧密钥会立即失效，下一次调用使用新密钥。',
      warning: '轮换期间正在进行的请求不受影响，但失败重试会使用新密钥。',
      danger: true,
      confirmLabel: '继续轮换'
    })
    if (!ok) return
    var values = await openForm({
      title: '录入密钥',
      description: '密钥只写不读，保存后仅显示末 4 位。',
      fields: [{ name: 'apiKey', label: 'API Key', type: 'password', required: true, span: true }]
    })
    if (!values) return
    var result = await api('/providers/' + encodeURIComponent(provider.id) + '/secret', { method: 'PUT', body: { apiKey: values.apiKey } })
    toast('密钥已更新（' + (result.apiKeyHint || '已保存') + '）')
    return renderRoute()
  }

  ACTIONS['test-provider'] = async function (element) {
    var result = await api('/providers/' + encodeURIComponent(element.dataset.id) + '/check', { method: 'POST' })
    var detail = result.result || {}
    if (detail.ok) {
      toast('连接正常 · ' + detail.latencyMs + 'ms')
      return renderRoute()
    }
    var resultBadge = detail.category === 'unauthorized'
      ? badge('密钥无效', 'danger')
      : detail.category === 'timeout'
        ? badge('超时', 'danger')
        : detail.category === 'model-id-invalid'
          ? badge('模型 ID 不在上游列表', 'danger')
          : badge('不可达', 'danger')
    var rows = [
      ['结果', resultBadge],
      ['说明', esc(detail.detail || '')],
      ['耗时', n(detail.latencyMs) + 'ms'],
      ['HTTP', detail.status === null ? '—' : String(detail.status)]
    ]
    if (detail.supportedModels && detail.supportedModels.length > 0) {
      rows.push(['可用模型 ID', '<span class="mono small">' + esc(detail.supportedModels.slice(0, 30).join(', ')) + '</span>'])
    }
    detailPanel('测试连接失败', '只做连通性、鉴权与模型 ID 校验，不修改配置。', kv(rows), 'md')
    return renderRoute()
  }

  ACTIONS['toggle-provider'] = async function (element) {
    var provider = findById(providerList(), element.dataset.id)
    if (!provider) return
    var disabling = element.dataset.status === 'enabled'
    if (disabling) {
      var ok = await confirmDialog({
        title: '停用 Provider ' + provider.name,
        message: '停用后其下所有模型立即不可用于新建会话，已有会话下一次提交会被拒绝。',
        warning: '不删除任何配置；恢复后模型按原可见性继续生效。',
        danger: true,
        confirmLabel: '停用'
      })
      if (!ok) return
    }
    var result = await api('/providers/' + encodeURIComponent(provider.id) + '/' + (disabling ? 'disable' : 'enable'), { method: 'POST' })
    if (disabling && result.affectedSessions && result.affectedSessions.length > 0) {
      detailPanel('Provider 已停用', '以下活跃会话的下一次提交会被拒绝。', '<div class="chips">' + result.affectedSessions.map(function (id) { return '<span class="chip mono">' + esc(id) + '</span>' }).join('') + '</div>', 'md')
    } else {
      toast(disabling ? 'Provider 已停用' : 'Provider 已恢复')
    }
    return renderRoute()
  }

  ACTIONS['model-visibility'] = async function (element) {
    var model = findById(modelList(), element.dataset.id)
    if (!model) return
    var visibility = model.visibility || { allMembers: false, memberIds: [] }
    var values = await openForm({
      title: '可见性 · ' + model.id,
      description: '可见性只决定能否选择，不改变模型能力与执行位置。',
      fields: [
        { name: 'allMembers', label: '全员可见（勾选后忽略下面的成员列表）', type: 'checkbox', value: visibility.allMembers, span: true },
        { name: 'memberIds', label: '指定成员', type: 'checks', options: memberOptions(), value: visibility.memberIds || [] }
      ]
    })
    if (!values) return
    if (!values.allMembers && values.memberIds.length === 0) {
      var ok = await confirmDialog({
        title: '取消所有授权',
        message: '保存后该模型对所有人不可见：不影响已有会话，但下一次提交会被拒绝。',
        warning: '如只是暂时停用，建议改用「停用模型」。',
        danger: true,
        confirmLabel: '仍然保存'
      })
      if (!ok) return
    }
    await api('/models/' + encodeURIComponent(model.id) + '/visibility', { method: 'PUT', body: { allMembers: values.allMembers, memberIds: values.memberIds } })
    toast('可见性已更新')
    return renderRoute()
  }

  ACTIONS['model-status'] = async function (element) {
    var model = findById(modelList(), element.dataset.id)
    if (!model) return
    var values = await openForm({
      title: '模型状态 · ' + model.id,
      description: '弃用：已有会话可继续，新建不可选；停用：下一次提交立即被拒绝。',
      fields: [
        { name: 'status', label: '状态', type: 'select', options: [{ value: 'enabled', label: '启用' }, { value: 'deprecated', label: '弃用' }, { value: 'disabled', label: '停用' }], value: model.status, span: true }
      ]
    })
    if (!values) return
    await api('/models/' + encodeURIComponent(model.id) + '/status', { method: 'PUT', body: { status: values.status } })
    toast('模型状态已更新')
    return renderRoute()
  }

  ACTIONS['model-preview'] = async function () {
    var values = await openForm({
      title: '按成员预览可见模型',
      description: '只读核对授权结果，不消耗配额、不写拒绝审计。',
      fields: [{ name: 'memberId', label: '成员', type: 'select', options: memberOptions(), span: true }]
    })
    if (!values) return
    var result = await api('/models/preview', { method: 'POST', body: { memberId: values.memberId } })
    var visible = (result.models || []).map(function (model) { return '<span class="chip">' + esc(model.id) + '</span>' }).join('')
    var hidden = (result.hidden || []).map(function (model) { return '<span class="chip">' + esc(model.id) + ' · ' + esc(model.reason) + '</span>' }).join('')
    detailPanel(
      result.memberName + ' 可见模型',
      '只读预览：管理员不能代替成员提交或试用模型。',
      '<div class="small muted" style="margin-bottom:6px">可见</div><div class="chips">' + (visible || '<span class="muted">无</span>') + '</div>' +
        '<div class="small muted" style="margin:14px 0 6px">不可见</div><div class="chips">' + (hidden || '<span class="muted">无</span>') + '</div>',
      'lg'
    )
  }

  ACTIONS['edit-quota'] = async function (element) {
    var data = state.cache[state.route] || {}
    var quotas = (data.gateway && data.gateway.quotas) || []
    var quota = element && element.dataset && element.dataset.id ? findById(quotas, element.dataset.id) : null
    var members = (state.cache.org && state.cache.org.members && state.cache.org.members.members) || []
    var values = await openForm({
      title: quota ? '编辑配额 ' + quota.scope + ':' + quota.subject : '新增配额',
      description: '未配置配额时默认放行；超限返回 429，不伪装上下文溢出。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'scope', label: '维度', type: 'select', options: ['org', 'member', 'session', 'model'], value: quota ? quota.scope : 'member' },
        { name: 'subject', label: '对象（org 用 *，member 用成员 ID）', value: quota ? quota.subject : '*', required: true },
        { name: 'tokensPerMinute', label: 'Tokens / 分', type: 'number', value: quota ? quota.tokensPerMinute : 30000, min: 1 },
        { name: 'tokensPerDay', label: 'Tokens / 日', type: 'number', value: quota ? quota.tokensPerDay : 800000, min: 1 },
        { name: 'concurrency', label: '并发上限', type: 'number', value: quota ? quota.concurrency : 4, min: 1 },
        { name: 'requestsPerSecond', label: '请求 / 秒', type: 'number', value: quota ? quota.requestsPerSecond : 6, min: 1 },
        { name: 'onExceed', label: '超限行为', type: 'select', options: [{ value: 'reject-429', label: '429 拒绝' }, { value: 'queue', label: '排队' }], value: quota ? quota.onExceed : 'reject-429', span: true }
      ]
    })
    if (!values) return
    await api('/quotas', { method: 'POST', body: values })
    toast('配额已保存')
    return renderRoute()
  }

  ACTIONS['delete-quota'] = async function (element) {
    var data = state.cache[state.route] || {}
    var quotas = (data.gateway && data.gateway.quotas) || []
    var quota = element && element.dataset && element.dataset.id ? findById(quotas, element.dataset.id) : null
    if (!quota) return
    var ok = await confirmDialog({
      title: '删除配额',
      description: quota.scope + ':' + quota.subject,
      message: '删除后该范围不再受限；同一请求会按 session > member > model > org 的次优先策略执行，未配置则默认放行。',
      warning: '网关在下次目录刷新（默认 10 秒）后生效；进程内已累计的窗口用量不会回滚，审计事件保留。',
      danger: true,
      confirmLabel: '确认删除'
    })
    if (!ok) return
    await api('/quotas/' + encodeURIComponent(quota.id), { method: 'DELETE' })
    toast('配额已删除')
    return renderRoute()
  }

  ACTIONS['check-quota'] = async function () {
    var values = await openForm({
      title: '配额判定',
      description: '默认 dry-run 不扣减；勾选 commit 才会记入窗口。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'memberId', label: '成员 ID', required: true, value: 'u-chen' },
        { name: 'sessionId', label: '会话 ID', required: true, value: 'manual-check' },
        { name: 'model', label: '模型', required: true, value: 'prov-deepseek/deepseek-flash' },
        { name: 'tokens', label: '计划 tokens', type: 'number', required: true, value: 1000, min: 1 },
        { name: 'concurrency', label: '当前并发', type: 'number', value: 0, min: 0 },
        { name: 'commit', label: '实际记入窗口', type: 'checkbox', span: true }
      ]
    })
    if (!values) return
    try {
      var result = await api('/quotas/check', { method: 'POST', body: values })
      detailPanel('配额判定', result.decision.reason, kv([
        ['策略', '<span class="mono small">' + esc(result.decision.policyId || '—') + '</span>'],
        ['判定', badge(result.decision.decision, 'ok')],
        ['剩余 tokens', n(result.decision.remainingTokens)]
      ]), 'lg')
    } catch (error) {
      if (error.code === 'QUOTA_EXCEEDED') {
        detailPanel('配额拒绝（429）', '超限返回 429，不伪装上下文溢出。', kv([
          ['原因', esc(error.message)],
          ['重试', duration((error.detail && error.detail.retryAfterSeconds) || 0)],
          ['策略', '<span class="mono small">' + esc((error.detail && error.detail.decision && error.detail.decision.policyId) || '—') + '</span>']
        ]), 'lg')
        return
      }
      throw error
    }
  }

  ACTIONS['report-usage'] = async function () {
    var values = await openForm({
      title: '上报网关计数',
      description: '用于与运行时 usage 对账；差异超过阈值会告警。',
      fields: [
        { name: 'model', label: '模型', required: true, value: 'prov-deepseek/deepseek-flash' },
        { name: 'tokens', label: 'Tokens', type: 'number', required: true, min: 0 },
        { name: 'requests', label: '请求数', type: 'number', required: true, min: 0 }
      ]
    })
    if (!values) return
    await api('/reconciliation/report', { method: 'POST', body: values })
    toast('网关计数已登记')
    return renderRoute()
  }

  ACTIONS['edit-archive'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.gateway && data.gateway.archivePolicy) || {}
    var values = await openForm({
      title: '内容留档策略',
      description: '留档内容不进入审计表；审计只记录事件与摘要。',
      fields: [
        { name: 'mode', label: '模式', type: 'select', options: [{ value: 'metadata', label: '仅元数据' }, { value: 'content', label: '内容留档' }], value: policy.mode },
        { name: 'storage', label: '存储', type: 'select', options: [{ value: 'vault-encrypted', label: 'Vault 加密' }, { value: 'local-encrypted', label: '本地加密' }], value: policy.storage },
        { name: 'location', label: '位置', value: policy.location, span: true }
      ]
    })
    if (!values) return
    await api('/archive-policy', { method: 'PUT', body: values })
    toast('留档策略已更新')
    return renderRoute()
  }

  // 会话
  ACTIONS['session-open'] = async function (element) {
    if (element.tagName === 'TR' && element.dataset.action === 'session-open') {
      // 行点击与行内按钮都不冲突。
    }
    await openSession(element.dataset.id)
  }

  ACTIONS['stop-session'] = async function (element) {
    var ok = await confirmDialog({
      title: '强制停止会话',
      message: '会取消当前 turn；已提交内容不受影响。',
      warning: '操作写入审计；不提供编辑 transcript。',
      danger: true,
      confirmLabel: '停止'
    })
    if (!ok) return
    await api('/sessions/' + encodeURIComponent(element.dataset.id) + '/stop', { method: 'POST' })
    toast('已强制停止')
    closeTopModal()
    return renderRoute()
  }

  ACTIONS['archive-session'] = async function (element) {
    var ok = await confirmDialog({
      title: '归档会话',
      message: '归档后运行时会被释放；会话内容仍按提交线保留。',
      danger: true,
      confirmLabel: '归档'
    })
    if (!ok) return
    await api('/sessions/' + encodeURIComponent(element.dataset.id) + '/archive', { method: 'POST' })
    toast('会话已归档')
    closeTopModal()
    return renderRoute()
  }

  ACTIONS['annotate-session'] = async function (element) {
    var id = element.dataset.id
    var values = await openForm({
      title: '会话标注',
      description: '合规档位影响路由约束；标签用于监管筛选。',
      fields: [
        { name: 'complianceTier', label: '合规档位', type: 'select', options: [{ value: 'standard', label: 'standard' }, { value: 'high', label: 'high（强制容器/禁桌面）' }] },
        { name: 'tags', label: '标签（逗号分隔）', type: 'comma', span: true, placeholder: 'dept:platform, audit:2026Q4' }
      ]
    })
    if (!values) return
    await api('/sessions/' + encodeURIComponent(id) + '/annotation', { method: 'PATCH', body: values })
    toast('标注已更新')
    closeTopModal()
    await openSession(id)
    return renderRoute()
  }

  ACTIONS['revoke-tokens'] = async function (element) {
    var ok = await confirmDialog({
      title: '吊销会话令牌',
      message: '所有已签发的会话级令牌立即失效；分享链接需要重新签发。',
      danger: true,
      confirmLabel: '吊销'
    })
    if (!ok) return
    var result = await api('/sessions/' + encodeURIComponent(element.dataset.id) + '/revoke-tokens', { method: 'POST' })
    toast('令牌已吊销，generation ' + result.generation)
    closeTopModal()
    return renderRoute()
  }

  ACTIONS['revoke-share'] = async function (element) {
    await api('/sessions/' + encodeURIComponent(element.dataset.session) + '/shares/' + encodeURIComponent(element.dataset.share) + '/revoke', { method: 'POST' })
    toast('分享已撤销')
    closeTopModal()
    return renderRoute()
  }

  ACTIONS['report-share'] = async function (element) {
    var values = await openForm({
      title: '登记外部分享（对账）',
      description: '分享由协作服务创建；管理台登记后即可撤销与留痕。',
      fields: [
        { name: 'watermark', label: '水印', value: 'pobuddy-admin' },
        { name: 'expiresInMinutes', label: '有效分钟', type: 'number', value: 60, min: 1 }
      ]
    })
    if (!values) return
    await api('/sessions/' + encodeURIComponent(element.dataset.id) + '/shares', { method: 'POST', body: values })
    toast('分享已登记')
    closeTopModal()
    await openSession(element.dataset.id)
    return renderRoute()
  }

  ACTIONS['report-takeover'] = async function (element) {
    var values = await openForm({
      title: '上报接管事件（对账）',
      description: '控制面 watcher 检测到租约接管后上报；管理台只展示与留痕。',
      fields: [
        { name: 'reason', label: '接管原因', required: true },
        { name: 'direction', label: '方向', type: 'select', options: [{ value: 'inbound', label: '本实例接管' }, { value: 'outbound', label: '让出给其他实例' }] },
        { name: 'workspaceCommit', label: '工作区提交 SHA', placeholder: '可选' }
      ]
    })
    if (!values) return
    await api('/sessions/' + encodeURIComponent(element.dataset.id) + '/takeover', { method: 'POST', body: values })
    toast('接管事件已记录')
    closeTopModal()
    await openSession(element.dataset.id)
    return renderRoute()
  }

  // 审计
  ACTIONS['audit-open'] = function (element) {
    var data = state.cache[state.route] || {}
    var events = (data.audit && data.audit.events) || []
    var event = findById(events, element.dataset.id)
    if (!event) return
    detailPanel('审计事件 ' + event.action, event.summary, '<div class="stack" style="gap:12px">' +
      kv([
        ['时间', esc(fmt(event.at))],
        ['Actor', esc(event.actor.name) + ' · ' + esc(event.actor.id) + ' · ' + esc(event.actor.role)],
        ['来源', esc(event.source)],
        ['目标', esc(event.targetType) + ' · ' + esc(event.targetId || '—')],
        ['会话', esc(event.sessionId || '—')],
        ['结果', resultBadge(event.result)],
        ['证据', evidenceBadge(event.evidence)]
      ]) +
      '<pre class="code">' + esc(JSON.stringify(event.detail, null, 2)) + '</pre></div>', 'lg')
  }

  ACTIONS['new-export'] = async function () {
    var filters = state.auditFilters || {}
    var ok = await confirmDialog({
      title: '导出审计',
      message: '按当前筛选导出 NDJSON；导出任务本身会写审计。',
      confirmLabel: '导出'
    })
    if (!ok) return
    var result = await api('/audit/exports', { method: 'POST', body: filters })
    toast('导出已生成：' + result.count + ' 条')
    return renderRoute()
  }

  ACTIONS['download-export'] = async function (element) {
    var response = await fetch(API + '/audit/exports/' + encodeURIComponent(element.dataset.id) + '/download', {
      headers: { authorization: 'Bearer ' + state.token }
    })
    if (!response.ok) {
      var payload = null
      try { payload = await response.json() } catch (error) { payload = null }
      throw ApiError((payload && payload.error && payload.error.message) || '下载失败', response.status, (payload && payload.error && payload.error.code) || 'DOWNLOAD_FAILED', null)
    }
    var blob = await response.blob()
    var url = URL.createObjectURL(blob)
    var link = document.createElement('a')
    link.href = url
    link.download = element.dataset.id + '.ndjson'
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(function () { URL.revokeObjectURL(url) }, 2000)
  }

  ACTIONS['approval-chain'] = async function () {
    var values = await openForm({
      title: '审批链还原',
      description: '输入 callId，还原谁、何时、参数摘要、结果摘要与审批链。',
      fields: [{ name: 'callId', label: 'callId', required: true }]
    })
    if (!values) return
    var chain = await api('/audit/approval-chain?callId=' + encodeURIComponent(values.callId))
    var steps = (chain.chain || []).map(function (step) {
      return '<div class="step"><span class="dot"></span><div><div class="what">' + esc(step.kind) + ' · ' + esc(step.summary) + '</div><div class="when">' + esc(step.actor) + ' · ' + esc(fmt(step.at)) + ' · ' + esc(step.status) + '</div></div></div>'
    }).join('')
    detailPanel('审批链 ' + values.callId, chain.note, '<div class="stack" style="gap:12px">' +
      (chain.complete ? '<div class="banner strong">链路完整：参数摘要、决策与结果摘要均可还原。</div>' : '<div class="banner weak">链路不完整：缺失审批或结果摘要，不能声称审计闭环。</div>') +
      '<div class="timeline">' + steps + '</div></div>', 'lg')
  }

  // 资源
  ACTIONS['add-resource'] = async function () {
    var values = await openForm({
      title: '登记共享资源',
      description: '知识库、提示词资产注册与版本化；技能包请用「登记技能包」走内容校验。',
      fields: [
        { name: 'name', label: '名称', required: true },
        { name: 'kind', label: '类型', type: 'select', options: [{ value: 'knowledge', label: '知识库' }, { value: 'prompt', label: '提示词' }] },
        { name: 'version', label: '版本', required: true, value: '1.0.0' }
      ]
    })
    if (!values) return
    await api('/resources', { method: 'POST', body: values })
    toast('资源已登记')
    return renderRoute()
  }

  ACTIONS['edit-resource'] = async function (element) {
    var data = state.cache[state.route] || {}
    var resource = findById(data.resources || [], element.dataset.id)
    if (!resource) return
    var values = await openForm({
      title: '编辑资源 ' + resource.name,
      fields: [
        { name: 'name', label: '名称', value: resource.name, required: true },
        { name: 'kind', label: '类型', type: 'select', options: [{ value: 'knowledge', label: '知识库' }, { value: 'prompt', label: '提示词' }], value: resource.kind },
        { name: 'version', label: '版本', value: resource.version, required: true },
        { name: 'status', label: '状态', type: 'select', options: [{ value: 'published', label: '已发布' }, { value: 'offline', label: '已下线' }], value: resource.status }
      ]
    })
    if (!values) return
    await api('/resources/' + encodeURIComponent(resource.id), { method: 'PATCH', body: values })
    toast('资源已更新')
    return renderRoute()
  }

  ACTIONS['upgrade-resource'] = async function (element) {
    var impact = await api('/resources/' + encodeURIComponent(element.dataset.id) + '/impact')
    var affected = impact.affectedSessions || []
    var values = await openForm({
      title: '升级资源 ' + impact.resource.name,
      description: '受影响会话：' + (affected.length ? affected.join('、') : '无'),
      warning: affected.length ? '升级会标记受影响会话；必须先勾选确认，不能静默热升级。' : null,
      fields: [
        { name: 'version', label: '目标版本', required: true, value: impact.resource.version },
        { name: 'acknowledge', label: '我已确认升级影响', type: 'checkbox', value: false, span: true, help: affected.length ? '存在受影响会话时必须勾选' : '无受影响会话时可留空' }
      ]
    })
    if (!values) return
    await api('/resources/' + encodeURIComponent(element.dataset.id) + '/upgrade', { method: 'POST', body: values })
    toast('资源已升级并写审计')
    return renderRoute()
  }

  ACTIONS['edit-mount-policy'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = data.mountPolicy || {}
    var values = await openForm({
      title: '资源挂载策略',
      fields: [
        { name: 'lockVersionByDefault', label: '默认锁定版本', type: 'checkbox', value: policy.lockVersionByDefault },
        { name: 'allowFollowLatest', label: '允许 follow-latest', type: 'checkbox', value: policy.allowFollowLatest },
        { name: 'allowedScopes', label: '允许范围', type: 'select', options: [{ value: 'org', label: '组织级' }, { value: 'team', label: '团队级' }], value: policy.allowedScopes }
      ]
    })
    if (!values) return
    await api('/resources/policy', { method: 'PUT', body: values })
    toast('挂载策略已更新')
    return renderRoute()
  }

  ACTIONS['report-mount'] = async function () {
    var data = state.cache[state.route] || {}
    var resources = data.resources || []
    if (resources.length === 0) return toast('暂无资源', 'err')
    var values = await openForm({
      title: '登记会话挂载（对账）',
      description: '挂载关系由注册中心上报；管理台用于影响分析与审计。',
      fields: [
        { name: 'resourceId', label: '资源', type: 'select', options: resources.map(function (resource) { return { value: resource.id, label: resource.name + '@' + resource.version } }) },
        { name: 'sessionId', label: '会话 ID', required: true },
        { name: 'mode', label: '锁定方式', type: 'select', options: [{ value: 'locked', label: '锁定版本' }, { value: 'follow-latest', label: 'follow-latest' }] }
      ]
    })
    if (!values) return
    var resourceId = values.resourceId
    delete values.resourceId
    await api('/resources/' + encodeURIComponent(resourceId) + '/mounts', { method: 'POST', body: values })
    toast('挂载已登记')
    return renderRoute()
  }

  // 技能包（S1–S7）
  ACTIONS['add-skill'] = async function () {
    var values = await openForm({
      title: '登记技能包',
      description: 'SKILL.md 必须包含 name 与 description frontmatter；正文按内容寻址存储并签名。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'markdown', label: 'SKILL.md 正文', type: 'textarea', rows: 12, required: true, span: true, placeholder: '---\nname: weekly-report\ndescription: 汇总一周警情并生成周报\n---\n\n# 步骤', help: '不允许脚本文件；文件路径只允许字母、数字、点、下划线与连字符。' },
        { name: 'version', label: '版本', required: true, value: '1.0.0' },
        { name: 'message', label: '版本说明' },
        { name: 'displayName', label: '显示名', help: '留空则使用 frontmatter 的 name' },
        { name: 'category', label: '分类' },
        { name: 'tags', label: '标签', type: 'comma', help: '逗号分隔，最多 8 个' },
        { name: 'files', label: '附加文件（JSON）', type: 'json', rows: 4, span: true, placeholder: '{"references/checklist.md": "..."}' },
        { name: 'published', label: '登记后直接发布', type: 'checkbox', value: true }
      ]
    })
    if (!values) return
    var body = { version: values.version, markdown: values.markdown }
    if (values.message) body.message = values.message
    if (values.displayName) body.displayName = values.displayName
    if (values.category) body.category = values.category
    if (values.tags && values.tags.length > 0) body.tags = values.tags
    if (values.files && Object.keys(values.files).length > 0) body.files = values.files
    if (values.published === true) body.status = 'published'
    await api('/skills', { method: 'POST', body: body })
    toast('技能包已登记')
    return renderRoute()
  }

  ACTIONS['edit-skill'] = async function (element) {
    var catalog = (state.cache[state.route] || {}).skillCatalog || {}
    var skill = findById(catalog.skills || [], element.dataset.id)
    if (!skill) return
    var visibility = skill.visibility || {}
    var invocation = skill.invocation || {}
    var values = await openForm({
      title: '编辑技能 ' + (skill.displayName || skill.name),
      description: '版本内容不可原地修改；改变正文请发布新版本，切换历史版本请回滚。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'displayName', label: '显示名', required: true, value: skill.displayName || skill.name },
        { name: 'category', label: '分类', value: skill.category || '' },
        { name: 'description', label: '说明', type: 'textarea', rows: 3, span: true, value: skill.description || '' },
        { name: 'whenToUse', label: '适用场景', type: 'textarea', rows: 3, span: true, value: skill.whenToUse || '' },
        { name: 'tags', label: '标签', type: 'comma', value: (skill.tags || []).join(','), help: '逗号分隔，最多 8 个' },
        { name: 'status', label: '状态', type: 'select', options: [{ value: 'draft', label: '草稿' }, { value: 'published', label: '已发布' }, { value: 'offline', label: '已下线' }], value: skill.status },
        { name: 'allMembers', label: '授权全体成员', type: 'checkbox', value: visibility.allMembers === true },
        { name: 'memberIds', label: '授权成员 ID', type: 'comma', value: (visibility.memberIds || []).join(','), help: '未授权成员看不到该技能，也不会占位' },
        { name: 'teamIds', label: '授权团队 ID', type: 'comma', value: (visibility.teamIds || []).join(',') },
        { name: 'modelInvocable', label: '模型可主动加载', type: 'checkbox', value: invocation.modelInvocable !== false },
        { name: 'userInvocable', label: '用户可显式选择', type: 'checkbox', value: invocation.userInvocable !== false }
      ]
    })
    if (!values) return
    var body = {
      displayName: values.displayName,
      description: values.description,
      whenToUse: values.whenToUse || null,
      category: values.category || null,
      tags: values.tags || [],
      status: values.status,
      visibility: { allMembers: values.allMembers === true, memberIds: values.memberIds || [], teamIds: values.teamIds || [] },
      invocation: { modelInvocable: values.modelInvocable === true, userInvocable: values.userInvocable === true }
    }
    await api('/skills/' + encodeURIComponent(skill.id), { method: 'PATCH', body: body })
    toast('技能已更新')
    return renderRoute()
  }

  ACTIONS['skill-detail'] = async function (element) {
    var catalog = (state.cache[state.route] || {}).skillCatalog || {}
    var skill = findById(catalog.skills || [], element.dataset.id)
    if (!skill) return
    var versions = (skill.versions || []).slice().reverse()
    var versionRows = versions.map(function (version) {
      return {
        cells: [
          '<span class="mono">v' + esc(version.version) + '</span>',
          esc(fmt(version.createdAt)),
          esc(version.message || '—'),
          n(version.size || 0) + ' B',
          n((version.files || []).length)
        ]
      }
    })
    var content = null
    try {
      content = await api('/skills/' + encodeURIComponent(skill.id) + '/versions/' + encodeURIComponent(skill.version) + '/content')
    } catch (error) {
      content = null
    }
    var entryFile = null
    if (content && content.files) {
      content.files.forEach(function (file) {
        if (file.path === content.entry) entryFile = file
      })
    }
    var visibility = skill.visibility || {}
    var invocation = skill.invocation || {}
    var scope = visibility.allMembers === true
      ? '全体成员'
      : (visibility.memberIds || []).length + ' 成员 / ' + (visibility.teamIds || []).length + ' 团队'
    detailPanel(
      '技能 ' + (skill.displayName || skill.name),
      catalog.note || '',
      '<div class="stack" style="gap:12px">' +
        kv([
          ['资源 ID', '<span class="mono">' + esc(skill.id) + '</span>'],
          ['当前版本', '<span class="mono">v' + esc(skill.version) + '</span>'],
          ['校验和', '<span class="mono small">' + esc(skill.checksum) + '</span>'],
          ['校验状态', skill.verified === true ? badge('已验证', 'ok') : badge('待校验', 'warn')],
          ['授权范围', esc(scope)],
          ['调用方式', esc((invocation.modelInvocable === false ? '仅用户选择' : '模型可加载') + ' · ' + (invocation.userInvocable === false ? '不暴露给用户' : '用户可选'))],
          ['加载次数', n((skill.stats && skill.stats.loads) || 0)],
          ['内容大小', n(skill.contentBytes) + ' B']
        ]) +
        (entryFile
          ? '<div><div class="cell-sub" style="margin-bottom:6px">' + esc(entryFile.path) + '</div><pre class="code">' + esc(entryFile.content) + '</pre></div>'
          : '<div class="muted small">未取到内容：可能内容存储缺失或校验未通过；加载会 fail-closed。</div>') +
        '<div>' + table(['版本', '时间', '说明', '大小', '文件'], versionRows, { emptyTitle: '暂无版本' }) + '</div>' +
      '</div>'
    )
  }

  ACTIONS['verify-skill'] = async function (element) {
    var result = await api('/skills/' + encodeURIComponent(element.dataset.id) + '/verify')
    var issues = result.issues || []
    detailPanel(
      result.ok ? '技能校验通过' : '技能校验失败',
      result.ok ? '重算校验和与签名一致；每次加载仍会再校验。' : '内容与登记信息不一致，加载会 fail-closed。',
      '<div class="stack" style="gap:12px">' +
        (result.ok
          ? '<div class="banner strong">v' + esc(result.version) + ' 校验通过</div>'
          : '<div class="alert critical"><span class="icon">!</span><div class="body"><p>' + esc(issues.join('；') || '校验和不一致') + '</p></div></div>') +
        kv([
          ['版本', 'v' + esc(result.version)],
          ['登记校验和', '<span class="mono small">' + esc(result.checksum) + '</span>'],
          ['重算校验和', '<span class="mono small">' + esc(result.recomputed || '—') + '</span>'],
          ['签名', result.signatureValid ? badge('有效', 'ok') : badge('无效', 'warn')],
          ['文件数', n(result.fileCount)],
          ['内容大小', n(result.size) + ' B']
        ]) +
      '</div>'
    )
  }

  ACTIONS['publish-skill-version'] = async function (element) {
    var catalog = (state.cache[state.route] || {}).skillCatalog || {}
    var skill = findById(catalog.skills || [], element.dataset.id)
    if (!skill) return
    var baseMarkdown = ''
    var baseFiles = {}
    try {
      var current = await api('/skills/' + encodeURIComponent(skill.id) + '/versions/' + encodeURIComponent(skill.version) + '/content')
      ;(current.files || []).forEach(function (file) {
        if (file.path === current.entry) baseMarkdown = file.content
        else baseFiles[file.path] = file.content
      })
    } catch (error) {
      baseMarkdown = ''
    }
    var values = await openForm({
      title: '发布新版本 ' + (skill.displayName || skill.name),
      description: '当前 v' + skill.version + '；锁定版本的挂载不随升级变化，只有 follow-latest 跟随。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'version', label: '新版本', required: true, help: '不能与历史版本重复' },
        { name: 'message', label: '版本说明' },
        { name: 'markdown', label: 'SKILL.md 正文', type: 'textarea', rows: 14, required: true, span: true, value: baseMarkdown, help: '已带入当前版本内容；技能名必须与登记名一致。' },
        { name: 'files', label: '附加文件（JSON）', type: 'json', rows: 4, span: true, value: Object.keys(baseFiles).length > 0 ? JSON.stringify(baseFiles, null, 2) : '' },
        { name: 'acknowledge', label: '我已确认升级影响', type: 'checkbox', value: false, span: true, help: '存在受影响会话时必须勾选；确认后只影响新请求' }
      ]
    })
    if (!values) return
    var body = { version: values.version, markdown: values.markdown }
    if (values.message) body.message = values.message
    if (values.files && Object.keys(values.files).length > 0) body.files = values.files
    if (values.acknowledge === true) body.acknowledge = true
    await api('/skills/' + encodeURIComponent(skill.id) + '/versions', { method: 'POST', body: body })
    toast('新版本已发布')
    return renderRoute()
  }

  ACTIONS['rollback-skill'] = async function (element) {
    var catalog = (state.cache[state.route] || {}).skillCatalog || {}
    var skill = findById(catalog.skills || [], element.dataset.id)
    if (!skill) return
    var versions = (skill.versions || []).slice().reverse()
    if (versions.length < 2) return toast('没有可回滚的历史版本', 'err')
    var values = await openForm({
      title: '回滚技能 ' + (skill.displayName || skill.name),
      description: '回滚只切换当前版本；锁定版本的挂载不变，follow-latest 跟随。',
      fields: [
        { name: 'version', label: '目标版本', type: 'select', options: versions.map(function (version) { return { value: version.version, label: 'v' + version.version + (version.version === skill.version ? '（当前）' : '') } }), value: versions[1].version },
        { name: 'acknowledge', label: '我已确认回滚影响', type: 'checkbox', value: false, span: true, help: '存在受影响会话时必须勾选' }
      ]
    })
    if (!values) return
    var body = { version: values.version }
    if (values.acknowledge === true) body.acknowledge = true
    await api('/skills/' + encodeURIComponent(skill.id) + '/rollback', { method: 'POST', body: body })
    toast('技能已回滚')
    return renderRoute()
  }

  // 审批与产物
  ACTIONS['report-approval'] = async function () {
    var values = await openForm({
      title: '登记审批请求',
      description: 'PEP 拦截工具调用后登记；不需要人工审批时按策略自动通过。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'sessionId', label: '会话 ID', required: true },
        { name: 'callId', label: 'callId', required: true },
        { name: 'tool', label: '工具', required: true, placeholder: 'fs.write' },
        { name: 'trustLevel', label: '信任级别', type: 'select', options: ['device', 'code', 'trusted'] },
        { name: 'paramsSummary', label: '参数摘要', type: 'textarea', rows: 3, required: true, span: true, help: '会做路径脱敏与截断' },
        { name: 'target', label: '执行 target', placeholder: 'container:pool-container / worker:w-…' },
        { name: 'highCompliance', label: '高合规会话', type: 'checkbox' }
      ]
    })
    if (!values) return
    var approval = await api('/approvals', { method: 'POST', body: values })
    detailPanel('审批请求已登记', approval.status === 'approved' ? '策略判定不需要人工审批，已自动通过。' : '等待审批人处理；超时 fail-closed。', kv([
      ['审批 ID', '<span class="mono small">' + esc(approval.id) + '</span>'],
      ['状态', approval.status === 'approved' ? badge('自动通过', 'ok') : badge('待审批', 'warn')],
      ['参数摘要', '<span class="mono small">' + esc(approval.paramsDigest) + '</span>']
    ]), 'lg')
    return renderRoute()
  }

  ACTIONS['approve-approval'] = async function (element) {
    var values = await openForm({
      title: '通过审批',
      description: '填写结果摘要以便审批链还原；结果会写入审计。',
      fields: [
        { name: 'reason', label: '审批说明', value: '审批通过' },
        { name: 'resultSummary', label: '结果摘要', type: 'textarea', rows: 3, span: true, help: '工具执行结果摘要（不含原始 payload）。' }
      ]
    })
    if (!values) return
    await api('/approvals/' + encodeURIComponent(element.dataset.id) + '/decide', { method: 'POST', body: { decision: 'approve', reason: values.reason, resultSummary: values.resultSummary } })
    toast('审批已通过')
    return renderRoute()
  }

  ACTIONS['deny-approval'] = async function (element) {
    var values = await openForm({
      title: '拒绝审批',
      description: '拒绝后调用不会执行；审批链保留。',
      danger: true,
      fields: [{ name: 'reason', label: '拒绝原因', type: 'textarea', rows: 3, required: true, span: true }]
    })
    if (!values) return
    await api('/approvals/' + encodeURIComponent(element.dataset.id) + '/decide', { method: 'POST', body: { decision: 'deny', reason: values.reason } })
    toast('审批已拒绝')
    return renderRoute()
  }

  ACTIONS['sweep-approvals'] = async function () {
    var ok = await confirmDialog({
      title: '扫描超时审批',
      message: '所有超过 timeoutSeconds 的待审批会标记为超时并按 fail-closed 拒绝。',
      confirmLabel: '扫描'
    })
    if (!ok) return
    var result = await api('/approvals/sweep', { method: 'POST' })
    toast('已处理超时审批 ' + result.expired + ' 条')
    return renderRoute()
  }

  ACTIONS['edit-artifact-policy'] = async function () {
    var data = state.cache[state.route] || {}
    var policy = (data.artifacts && data.artifacts.policy) || {}
    var values = await openForm({
      title: '产物保留与令牌策略',
      fields: [
        { name: 'retentionDays', label: '保留天数', type: 'number', value: policy.retentionDays, min: 1 },
        { name: 'quotaGiB', label: '存储配额（GiB）', type: 'number', value: policy.quotaGiB, min: 1 },
        { name: 'presignedTtlSeconds', label: '预签名 TTL（秒）', type: 'number', value: policy.presignedTtlSeconds, min: 30, max: 3600 },
        { name: 'authProxy', label: '下载经控制面鉴权代理', type: 'checkbox', value: policy.authProxy, span: true }
      ]
    })
    if (!values) return
    await api('/artifacts/policy', { method: 'PUT', body: values })
    toast('产物策略已更新')
    return renderRoute()
  }

  ACTIONS['report-artifact'] = async function () {
    var values = await openForm({
      title: '登记产物元数据',
      description: 'Artifact Store 上报元数据；管理台不读取产物内容。',
      fields: [
        { name: 'sessionId', label: '会话 ID', required: true },
        { name: 'digest', label: '摘要', required: true, placeholder: 'sha256:…' },
        { name: 'size', label: '大小（bytes）', type: 'number', required: true, min: 0 },
        { name: 'mime', label: 'MIME', required: true, value: 'application/octet-stream' }
      ]
    })
    if (!values) return
    await api('/artifacts', { method: 'POST', body: values })
    toast('产物已登记')
    return renderRoute()
  }

  async function runCleanup(kind, dryRun) {
    var ok = await confirmDialog({
      title: dryRun ? '演练清理' : '执行清理',
      message: kind === 'artifacts' ? '过期产物将被' + (dryRun ? '统计（不修改）' : '标记为已删除') + '。' : '归档会话只统计不删除（提交线不可变）。',
      danger: !dryRun,
      confirmLabel: dryRun ? '演练' : '执行'
    })
    if (!ok) return
    var task = await api('/artifacts/cleanup', { method: 'POST', body: { kind: kind, dryRun: dryRun } })
    toast((dryRun ? '演练完成：' : '清理完成：') + task.removed + ' 项，释放 ' + bytes(task.freedBytes))
    return renderRoute()
  }

  ACTIONS['cleanup-artifacts'] = function () { return runCleanup('artifacts', true) }
  ACTIONS['cleanup-artifacts-apply'] = function () { return runCleanup('artifacts', false) }
  ACTIONS['cleanup-sessions'] = function () { return runCleanup('archived-sessions', true) }

  // 系统
  ACTIONS['apply-degraded'] = async function () {
    var select = $('#degraded-select')
    if (!select) return
    var target = select.value
    var ok = await confirmDialog({
      title: '切换降级状态：' + target,
      message: target === 'read-only' ? '只读模式会立即拒绝新建会话与提交输入。' : '状态切换会写审计。',
      warning: target === 'read-only' ? 'attach 的写操作同样会失败；请确认运维窗口。' : null,
      danger: target === 'read-only',
      confirmLabel: '应用'
    })
    if (!ok) return
    await api('/system/state', { method: 'PUT', body: { degraded: target } })
    toast('降级状态已更新')
    return renderRoute()
  }

  ACTIONS['edit-settings'] = async function () {
    var data = state.cache[state.route] || {}
    var settings = data.settings || {}
    var values = await openForm({
      title: '系统设置',
      description: '所有变更写审计；审计保留只影响导出/归档策略，不提供删除审计的入口。',
      size: 'lg',
      two: true,
      fields: [
        { name: 'auditRetentionDays', label: '审计保留（天）', type: 'number', value: settings.auditRetentionDays, min: 7 },
        { name: 'workerBudgetCents', label: 'Worker 预算（分）', type: 'number', value: settings.workerBudgetCents, min: 0 },
        { name: 'sessionQueueLimit', label: '会话队列上限', type: 'number', value: settings.sessionQueueLimit, min: 1 },
        { name: 'reconciliationThresholdPct', label: '对账阈值（%）', type: 'number', value: settings.reconciliationThresholdPct, min: 0, max: 100 },
        { name: 'featureFlags', label: '功能开关（JSON）', type: 'json', value: JSON.stringify(settings.featureFlags || {}, null, 2), rows: 4, span: true },
        { name: 'notificationTemplates', label: '通知模板（JSON）', type: 'json', value: JSON.stringify(settings.notificationTemplates || {}, null, 2), rows: 4, span: true }
      ]
    })
    if (!values) return
    await api('/system/settings', { method: 'PUT', body: values })
    toast('系统设置已更新')
    return renderRoute()
  }

  ACTIONS['run-contract'] = async function () {
    var values = await openForm({
      title: '运行契约测试',
      description: '升级前必须全部通过；失败会阻止升级。勾选代表该项通过。',
      size: 'lg',
      fields: [
        { name: 'candidateVersion', label: '候选 DSH 版本', required: true, placeholder: '0.3.0-rc.5' },
        { name: 'checks', label: '检查项', type: 'checks', value: ['dsh-surface', 'session-replay', 'credential-isolation', 'attach-resume'], options: [
          { value: 'dsh-surface', label: '依赖面符号断言' },
          { value: 'session-replay', label: '会话回放一致' },
          { value: 'credential-isolation', label: '凭证不出网关' },
          { value: 'attach-resume', label: 'attach 续传无丢失' }
        ], span: true, help: '全部勾选 = 通过；任一未勾选 = 失败并阻止升级。' }
      ]
    })
    if (!values) return
    var all = ['dsh-surface', 'session-replay', 'credential-isolation', 'attach-resume']
    var checks = all.map(function (name) {
      return { name: name, ok: values.checks.indexOf(name) !== -1, detail: values.checks.indexOf(name) !== -1 ? '人工确认通过' : '未通过' }
    })
    await api('/system/contracts', { method: 'POST', body: { candidateVersion: values.candidateVersion, checks: checks } })
    toast('契约测试结果已登记')
    return renderRoute()
  }

  ACTIONS['upgrade-dsh'] = async function (element) {
    var ok = await confirmDialog({
      title: '升级 DSH',
      message: '仅当契约测试全部通过时允许升级；升级会更新系统版本并写审计。',
      warning: '升级后建议重跑全量测试与会话回放。',
      confirmLabel: '升级'
    })
    if (!ok) return
    var stateResult = await api('/system/contracts/' + encodeURIComponent(element.dataset.id) + '/upgrade', { method: 'POST' })
    state.meta = Object.assign({}, state.meta, { dshVersion: stateResult.dshVersion })
    updateEnv()
    toast('已升级到 ' + stateResult.dshVersion)
    return renderRoute()
  }

  // ── 表单提交（页面内） ──────────────────────────────────────────────────

  document.addEventListener('submit', async function (event) {
    var form = event.target
    if (!(form instanceof HTMLFormElement)) return
    if (form.id === 'login-form') return
    event.preventDefault()
    try {
      if (form.id === 'session-filter') {
        var filters = {}
        filters.q = form.q.value.trim()
        filters.mode = form.mode.value
        filters.status = form.status.value
        filters.auditGrade = form.auditGrade.value
        filters.compliance = form.compliance.value
        if (form.waiting.checked) filters.waiting = true
        if (form.readonly.checked) filters.readonly = true
        state.sessionFilters = filters
        return renderRoute()
      }
      if (form.id === 'device-filter') {
        state.deviceVersion = form.version.value
        return renderRoute()
      }
      if (form.id === 'audit-filter') {
        state.auditFilters = {
          action: form.action.value.trim(),
          actor: form.actor.value.trim(),
          sessionId: form.sessionId.value.trim(),
          source: form.source.value,
          result: form.result.value,
          evidence: form.evidence.value
        }
        return renderRoute()
      }
      if (form.id === 'simulate-form') {
        var body = {
          capability: form.capability.value,
          mode: form.mode.value,
          complianceTier: form.complianceTier.value,
          pool: form.pool.value,
          desktop: form.desktop.value
        }
        var result = await api('/capabilities/simulate', { method: 'POST', body: body })
        state.simResult = { input: body, result: result }
        return renderRoute()
      }
      if (form.id === 'egress-probe') {
        var probe = await api('/pep/egress/check', { method: 'POST', body: { host: form.host.value } })
        detailPanel('出网探测结果', probe.note, kv([
          ['目标', '<span class="mono">' + esc(probe.host) + '</span>'],
          ['判定', probe.allowed ? badge('放行', 'ok') : badge('拒绝', 'danger')],
          ['私网/回环', probe.privateHost ? badge('是', 'danger') : badge('否', 'ok')]
        ]), 'lg')
        return
      }
    } catch (error) {
      fail(error)
    }
  })

  // ── 全局点击委托 ────────────────────────────────────────────────────────

  document.addEventListener('click', function (event) {
    var element = event.target.closest('[data-action]')
    if (!element) return
    var action = ACTIONS[element.dataset.action]
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    Promise.resolve(action(element, element.dataset)).catch(fail)
  })

  window.addEventListener('hashchange', function () {
    if (!state.me) return
    return renderRoute()
  })

  function closeTopModal() {
    var modals = document.querySelectorAll('.modal-backdrop')
    if (modals.length > 0) modals[modals.length - 1].remove()
  }

  // ── 启动 ────────────────────────────────────────────────────────────────

  async function boot() {
    try {
      state.meta = await api('/auth/meta', { noAuth: true })
    } catch (error) {
      state.meta = { product: 'pobuddy 管理台', version: '0.1.0', dshVersion: '0.3.0-rc.4', devTokens: false, devAccounts: [] }
    }
    var token = sessionStorage.getItem(TOKEN_KEY)
    if (token) {
      state.token = token
      try {
        var me = await api('/auth/me', { noAuth: true })
        state.me = { principal: me.principal, permissions: me.permissions, boundary: me.boundary }
      } catch (error) {
        sessionStorage.removeItem(TOKEN_KEY)
        state.token = null
      }
    }
    if (state.me) {
      ensureShell()
      updateEnv()
      if (!location.hash) location.hash = '#/overview'
      await renderRoute()
    } else {
      renderLogin()
    }
  }

  boot().catch(function (error) {
    var app = $('#app')
    if (app) {
      app.innerHTML = '<div class="error-box" style="margin:40px"><h3>管理台启动失败</h3><p>' + esc(error && error.message ? error.message : String(error)) + '</p></div>'
    }
  })
})()
