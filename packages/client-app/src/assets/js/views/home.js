import { describeError } from '../core/errors.js'
import { formatContext } from '../core/format.js'
import { groupModels } from '../core/models.js'
import { createComposer } from '../ui/composer.js'
import { button, el } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { menuDivider, menuItem, menuLabel, openPopover, promptText } from '../ui/menu.js'
import { confirmFullAccess, openPermissionMenu } from '../ui/permission.js'

/**
 * 新建对话主页。
 *
 * 版式对齐桌面端欢迎页：单列 848px、标题 30/42、场景胶囊分段、
 * 24px 圆角输入区（快捷问法在输入框内部）、下方四列常用问法卡片与 11px 免责声明。
 * 数据与可提交性仍由控制面裁决：模型候选、只读与角色限制都以服务端下发为准。
 */
const MODES = [
  {
    key: 'work',
    label: '日常办公',
    icon: 'building',
    subtitle: '你的办公超能力',
    prompts: [
      { label: '制作PPT', template: '帮我制作一份 PPT，主题是：' },
      { label: '文档方案', template: '帮我起草一份方案，主题是：' },
      { label: '数据处理', template: '帮我处理一份表格数据，数据说明：' },
      { label: '会议纪要', template: '帮我整理一份会议纪要，会议内容：' },
      { label: '通知公告', template: '帮我起草一份通知，主要内容：' },
      { label: '工作汇报', template: '帮我写一份工作汇报，重点包括：' },
    ],
  },
  {
    key: 'analysis',
    label: '分析研判',
    icon: 'chart',
    subtitle: '你的研判超能力',
    prompts: [
      { label: '警情分析', template: '分析本月接处警数据，重点关注：' },
      { label: '线索梳理', template: '梳理以下线索并给出研判结论：' },
      { label: '案件串并', template: '对以下案件做串并分析，已知信息：' },
      { label: '数据统计', template: '统计以下数据并生成结论，数据范围：' },
      { label: '态势研判', template: '研判当前治安态势，需要覆盖：' },
      { label: '走访清单', template: '帮我生成一份社区走访清单，走访范围：' },
    ],
  },
]

/** 常用问法每屏四张，与卡片行的四列布局一致。 */
const CASES_PER_PAGE = 4

export function createHomeView(ctx) {
  let mode = MODES.some((item) => item.key === ctx.homeMode) ? ctx.homeMode : MODES[0].key
  let casePage = 0
  let creating = false
  let error = null
  let unsubscribeModels = null
  let unsubscribePrefs = null
  let unsubscribeWorkspaces = null
  /** 新建会话的权限模式：只影响本次创建，不持久化为全局默认。 */
  let permissionMode = 'default'
  let permissionModes = null
  /** 本次新建使用的工作区；null 表示交给服务端创建/选择默认工作区。 */
  let workspaceId = null

  const titleEl = el('h1', { class: 'home-title' }, [brandMark(30), el('span', {}, 'pobuddy')])
  const subtitleEl = el('p', { class: 'home-sub' })
  const tabRow = el('div', { class: 'scene-tabs', attrs: { role: 'tablist', 'aria-label': '场景切换' } })
  const notice = el('div', { class: 'page-notice' })
  const chipsRow = el('div', { class: 'composer-chips', attrs: { 'aria-label': '快捷问法' } })
  const caseGrid = el('div', { class: 'home-cases-grid' })
  const caseTitle = el('p', { class: 'home-cases-title' }, '不知道做什么，试试常用问法')
  const caseMore = button('换一批', () => {
    casePage += 1
    renderPrompts()
  }, { class: 'btn btn-quiet btn-sm' })

  const locationChip = el(
    'span',
    {
      class: 'tool-chip is-disabled',
      title: '执行位置由服务端策略决定：当前固定为进程内执行，端侧不可改派',
    },
    [icon('lock', 14), el('span', {}, '进程内执行')],
  )

  const composer = createComposer({
    placeholder: '给 pobuddy 发送消息，Enter 发送',
    value: '',
    maxChars: ctx.meta.limits?.maxInputChars,
    workspaceLabel: null,
    autofocus: false,
    leadingTools: [locationChip],
    canSubmit: () => {
      if (creating) return { disabled: true, reason: '正在创建会话…' }
      if (ctx.meta.readOnly === true) return { disabled: true, reason: '服务端只读维护中' }
      if (ctx.member.role === 'viewer') return { disabled: true, reason: '当前账号为只读' }
      const snapshot = ctx.models.snapshot()
      if (snapshot.items.length === 0) return { disabled: true, reason: '暂无可用模型，请联系管理员授权' }
      if (selectedModel() === null) return { disabled: true, reason: '请选择模型' }
      return { disabled: false, reason: null }
    },
    onSubmit: (text) => submit(text),
    onFiles: (files) => submitWithFiles(files),
    onWorkspaceClick: (anchor) => openWorkspaceMenu(anchor),
    onModelClick: (anchor) => openModelMenu(anchor),
  })
  syncPermission()

  const root = el('section', { class: 'home' }, [
    el('div', { class: 'home-inner' }, [
      el('header', { class: 'home-head' }, [titleEl, subtitleEl]),
      tabRow,
      notice,
      el('div', { class: 'home-composer' }, [chipsRow, composer.element]),
      el('section', { class: 'home-cases' }, [
        el('div', { class: 'home-cases-head' }, [caseTitle, caseMore]),
        caseGrid,
      ]),
      el('p', { class: 'disclaimer' }, '内容由 AI 生成，仅供工作参考，请严格遵守保密规定与执法规范'),
    ]),
  ])

  function currentMode() {
    return MODES.find((item) => item.key === mode) ?? MODES[0]
  }

  function selectedModel() {
    const items = ctx.models.snapshot().items
    return items.find((item) => item.id === ctx.selectedModelId) ?? ctx.models.pickDefault()
  }

  /** 服务端未返回菜单时退回 meta 中的静态预设（全部可选，最终仍由创建时门禁裁决）。 */
  function currentModes() {
    if (Array.isArray(permissionModes) && permissionModes.length > 0) return permissionModes
    const fallback = Array.isArray(ctx.meta?.permissionModes) ? ctx.meta.permissionModes : []
    return fallback.map((mode) => ({ ...mode, allowed: true, denyReason: null }))
  }

  function canSwitchPermission() {
    if (ctx.meta.readOnly === true) return false
    if (ctx.member.role === 'viewer') return false
    return currentModes().some((mode) => mode.id !== permissionMode && mode.allowed !== false)
  }

  function syncPermission() {
    const modes = currentModes()
    const preset = modes.find((mode) => mode.id === permissionMode)
    const label = preset?.label ?? (permissionMode === 'full-access' ? '完全控制权限' : '默认权限')
    const switchable = canSwitchPermission()
    composer.setPermission({
      mode: permissionMode,
      label,
      // 新建会话还没有工具集，不显示"未生效"小字；执行面状态在会话详情里展示。
      enforced: null,
      disabled: !switchable,
      title: switchable ? `新建会话使用：${label}` : `新建会话使用：${label}（不可调整）`,
      ...(switchable ? { onClick: (anchor) => openPermissionPicker(anchor) } : {}),
    })
  }

  function openPermissionPicker(anchor) {
    const modes = currentModes()
    if (modes.length === 0) return
    openPermissionMenu(anchor, {
      modes,
      current: permissionMode,
      enforced: true,
      onSelect: (mode) => {
        void (async () => {
          if (mode.requiresConfirm === true) {
            const ok = await confirmFullAccess({ message: mode.riskNote ?? undefined })
            if (!ok) return
          }
          permissionMode = mode.id
          syncPermission()
        })()
      },
    })
  }

  async function loadPermissionModes() {
    try {
      const payload = await ctx.api.permissions()
      if (Array.isArray(payload?.modes) && payload.modes.length > 0) permissionModes = payload.modes
    } catch {
      // 菜单退化为静态预设；创建会话仍由服务端裁决。
    }
    syncPermission()
  }

  function syncModel() {
    const model = selectedModel()
    if (model === null) {
      composer.setModel(null)
      return
    }
    if (ctx.selectedModelId !== model.id) ctx.selectedModelId = model.id
    composer.setModel({ label: model.displayName ?? model.id, hint: model.provider ?? '' })
    const context = Number(model.contextWindow ?? 0)
    composer.setUsage(
      context > 0
        ? { label: `${formatContext(context)} 上下文`, pct: null, title: '当前模型上下文窗口；会话用量在对话页展示' }
        : null,
    )
  }

  function renderTabs() {
    tabRow.replaceChildren(
      ...MODES.map((item) =>
        el(
          'button',
          {
            type: 'button',
            class: `scene-tab${item.key === mode ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(item.key === mode) },
            onClick: () => {
              if (mode === item.key) return
              mode = item.key
              ctx.homeMode = mode
              casePage = 0
              renderTabs()
              renderPrompts()
            },
          },
          [icon(item.icon, 15), el('span', {}, item.label)],
        ),
      ),
    )
  }

  /** 快捷问法与卡片共用同一份问法：点芯片或点卡片都是填入输入框，不直接提交。 */
  function renderPrompts() {
    const prompts = currentMode().prompts
    subtitleEl.textContent = currentMode().subtitle
    chipsRow.replaceChildren(
      ...prompts.map((prompt) =>
        el(
          'button',
          {
            type: 'button',
            class: 'qa-chip',
            onClick: () => {
              composer.setValue(prompt.template)
              composer.focus()
            },
          },
          prompt.label,
        ),
      ),
    )
    const start = (casePage * CASES_PER_PAGE) % prompts.length
    const visible = Array.from(
      { length: Math.min(CASES_PER_PAGE, prompts.length) },
      (_, index) => prompts[(start + index) % prompts.length],
    )
    caseGrid.replaceChildren(
      ...visible.map((prompt) =>
        el(
          'button',
          {
            type: 'button',
            class: 'case-card',
            onClick: () => {
              composer.setValue(prompt.template)
              composer.focus()
            },
          },
          [
            el('span', { class: 'case-title' }, prompt.label),
            el('span', { class: 'case-hint' }, `例：${prompt.template.replace(/[：:]\s*$/, '')}`),
          ],
        ),
      ),
    )
    caseMore.classList.toggle('is-hidden', prompts.length <= CASES_PER_PAGE)
  }

  function currentWorkspace() {
    const items = Array.isArray(ctx.workspaces?.snapshot().items) ? ctx.workspaces.snapshot().items : []
    if (items.length === 0) return null
    if (workspaceId !== null) {
      const selected = items.find((item) => item.id === workspaceId)
      if (selected !== undefined) return selected
    }
    return items.find((item) => item.kind === 'default') ?? items[0]
  }

  /** 首次进入且没有工作区时不阻塞发送：服务端会在创建会话时落默认工作区。 */
  function syncWorkspace() {
    const workspace = currentWorkspace()
    if (workspace !== null) {
      const hint = [workspace.name, `${workspace.sessionCount ?? 0} 个会话`]
      if (workspace.status === 'missing') hint.push('目录不可用')
      composer.setWorkspace(workspace.name, hint.join(' · '))
      return
    }
    if (ctx.workspaces?.snapshot().status === 'error') {
      composer.setWorkspace('默认工作区', '工作区列表加载失败；创建会话时由服务端决定读写范围')
      return
    }
    composer.setWorkspace('将自动创建 我的工作区', '首次创建会话时由服务端创建默认工作区')
  }

  function openWorkspaceMenu(anchor) {
    const list = el('div', { class: 'menu-list' })
    const search = el('input', {
      type: 'search',
      class: 'menu-search',
      placeholder: '搜索工作区',
      attrs: { 'aria-label': '搜索工作区' },
      onInput: () => renderList(),
    })
    const content = [
      menuLabel('选择工作区'),
      el('div', { class: 'menu-search-wrap' }, [icon('search', 14), search]),
      list,
      menuDivider(),
      menuItem('新建工作区…', () => openCreateWorkspace(), { icon: icon('plus', 14) }),
      el('p', { class: 'menu-note' }, '工作区决定 Agent 的默认读写范围；选择只影响本次新建会话。'),
    ]
    const popover = openPopover(anchor, content, { align: 'start' })

    function renderList() {
      const query = search.value.trim().toLowerCase()
      const items = (ctx.workspaces?.snapshot().items ?? []).filter(
        (item) => query.length === 0 || item.name.toLowerCase().includes(query),
      )
      list.replaceChildren()
      if (items.length === 0) {
        const empty =
          query.length > 0
            ? '没有匹配的工作区'
            : ctx.workspaces?.snapshot().status === 'error'
              ? '工作区加载失败；创建会话时由服务端创建默认工作区'
              : '将自动创建 我的工作区'
        list.append(el('div', { class: 'menu-empty' }, empty))
        return
      }
      const active = currentWorkspace()
      for (const item of items) {
        list.append(
          menuItem(
            item.name,
            () => {
              workspaceId = item.id
              syncWorkspace()
              popover.close()
              composer.focus()
            },
            {
              icon: icon('folder', 14),
              hint: `${item.sessionCount ?? 0} 个会话${item.status === 'missing' ? ' · 目录不可用' : ''}`,
              checked: active !== null && item.id === active.id,
            },
          ),
        )
      }
    }

    renderList()
    search.focus()
  }

  function openCreateWorkspace() {
    if (ctx.workspaces === null) return
    promptText({
      title: '新建工作区',
      message: '工作区用于隔离会话的读写范围；已有会话不会被移动。',
      label: '工作区名称',
      placeholder: '例如：专项行动',
      hint: '最多 40 个字符；同名会生成独立目录，不会覆盖。',
      confirmText: '创建',
      onSubmit: async (name) => {
        const workspace = await ctx.workspaces.create(name)
        workspaceId = workspace.id
        syncWorkspace()
        composer.focus()
      },
    })
  }

  function openModelMenu(anchor) {
    const snapshot = ctx.models.snapshot()
    const content = []
    content.push(menuLabel('选择模型'))
    if (snapshot.items.length === 0) {
      content.push(el('div', { class: 'menu-empty' }, snapshot.status === 'loading' ? '正在加载模型目录…' : '暂无可用模型'))
      content.push(
        menuItem('刷新模型目录', () => {
          void ctx.models.refresh({ force: true }).catch(() => undefined)
        }, { icon: icon('refresh', 14) }),
      )
    } else {
      for (const group of groupModels(snapshot.items)) {
        content.push(menuLabel(group.provider))
        for (const model of group.models) {
          content.push(
            menuItem(
              model.displayName ?? model.id,
              () => {
                ctx.selectedModelId = model.id
                ctx.models.markUsed(model.id)
                syncModel()
                composer.refresh()
                close()
              },
              {
                icon: icon('squarePlus', 14),
                hint: `${formatContext(model.contextWindow)} 上下文`,
                checked: model.id === selectedModel()?.id,
              },
            ),
          )
        }
      }
      content.push(menuDivider())
      content.push(
        menuItem('刷新模型目录', () => {
          void ctx.models.refresh({ force: true }).catch(() => undefined)
        }, { icon: icon('refresh', 14) }),
      )
    }
    content.push(el('p', { class: 'menu-note' }, '可选模型由管理员授权，端侧不扩大候选范围。'))
    const { close } = openPopover(anchor, content, { align: 'end' })
    return close
  }

  function renderNotice() {
    notice.replaceChildren()
    const snapshot = ctx.models.snapshot()
    if (error !== null) {
      notice.append(
        el('div', { class: 'banner banner-danger', attrs: { role: 'alert' } }, [
          el('div', { class: 'banner-text' }, [el('strong', {}, error.title ?? '创建会话失败'), error.message === undefined ? null : el('span', {}, error.message)]),
          button('重试', () => {
            error = null
            renderNotice()
          }, { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
      return
    }
    if (snapshot.status === 'error' && snapshot.items.length === 0) {
      notice.append(
        el('div', { class: 'banner banner-warning', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, '模型目录加载失败'),
            el('span', {}, describeError(snapshot.error).message ?? '请稍后重试'),
          ]),
          button('重试', () => void ctx.models.refresh({ force: true }).catch(() => undefined), { class: 'btn btn-quiet btn-sm' }),
        ]),
      )
      return
    }
    if (snapshot.status === 'empty') {
      notice.append(
        el('div', { class: 'banner banner-warning', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, '暂无可用模型'),
            el('span', {}, '请联系管理员在「模型网关与配额」中授权模型后再开始会话。'),
          ]),
        ]),
      )
      return
    }
    if (snapshot.stale) {
      notice.append(
        el('div', { class: 'banner banner-warning', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [el('strong', {}, '模型列表可能过期'), el('span', {}, '最近一次刷新失败，提交仍由服务端裁决。')]),
        ]),
      )
    }
  }

  /**
   * 新建会话的唯一入口：`files` 非空时先建会话再跳转上传（设计 §6.6），
   * 文本随交接一起送到详情页，等附件就绪后再提交。
   */
  async function createFor(files, text) {
    if (creating) return false
    const model = selectedModel()
    if (model === null) return false
    const workspace = currentWorkspace()
    creating = true
    error = null
    renderNotice()
    composer.refresh()
    try {
      const summary = await ctx.api.createSession({
        model: model.id,
        permissionMode,
        ...(workspace === null ? {} : { workspaceId: workspace.id }),
      })
      ctx.models.markUsed(model.id)
      ctx.selectedModelId = model.id
      if (files === null) ctx.pendingSubmit = { sessionId: summary.id, text }
      else ctx.pendingUploads = { sessionId: summary.id, files, text }
      ctx.sessions.invalidate(false)
      ctx.navigate({ name: 'detail', sessionId: summary.id })
      return true
    } catch (described) {
      error = describeError(described)
      renderNotice()
      return false
    } finally {
      creating = false
      composer.refresh()
    }
  }

  function submit(text) {
    return createFor(null, text)
  }

  function submitWithFiles(files) {
    if (creating) return false
    if (ctx.meta.readOnly === true) {
      error = { title: '服务端只读维护中', message: '当前不能创建会话，附件未上传。' }
      renderNotice()
      return false
    }
    if (ctx.member.role === 'viewer') {
      error = { title: '当前账号为只读', message: '只读账号不能上传附件。' }
      renderNotice()
      return false
    }
    if (selectedModel() === null) {
      error = { title: '请选择模型', message: '创建会话前需要选择可用模型。' }
      renderNotice()
      return false
    }
    return createFor(files, composer.getValue().trim())
  }

  function syncAll() {
    syncModel()
    syncPermission()
    syncWorkspace()
    renderNotice()
    composer.refresh()
  }

  return {
    element: root,
    mount() {
      renderTabs()
      renderPrompts()
      syncAll()
      unsubscribeModels = ctx.models.subscribe(() => syncAll())
      unsubscribePrefs = ctx.prefs.subscribe((key) => {
        if (key === 'font') composer.refresh()
      })
      unsubscribeWorkspaces = ctx.workspaces?.subscribe(() => syncWorkspace()) ?? null
      void ctx.models.refresh().catch(() => undefined)
      void ctx.workspaces?.load().catch(() => undefined)
      void loadPermissionModes()
    },
    destroy() {
      if (unsubscribeModels !== null) unsubscribeModels()
      unsubscribeModels = null
      if (unsubscribePrefs !== null) unsubscribePrefs()
      unsubscribePrefs = null
      if (unsubscribeWorkspaces !== null) unsubscribeWorkspaces()
      unsubscribeWorkspaces = null
      composer.destroy()
    },
  }
}
