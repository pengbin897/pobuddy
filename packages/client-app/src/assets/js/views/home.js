import { describeError } from '../core/errors.js'
import { formatContext } from '../core/format.js'
import { groupModels } from '../core/models.js'
import { createComposer } from '../ui/composer.js'
import { button, el } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { menuDivider, menuItem, menuLabel, openPopover } from '../ui/menu.js'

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

  const titleEl = el('h1', { class: 'home-title' }, [brandMark(30), el('span', {}, '警伴，我帮你')])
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
    placeholder: '给 警伴 发送消息，Enter 发送',
    value: '',
    maxChars: ctx.meta.limits?.maxInputChars,
    workspaceLabel: ctx.meta.workspaceLabel ?? '测试工作区',
    autofocus: false,
    header: chipsRow,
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
    onModelClick: (anchor) => openModelMenu(anchor),
  })

  const root = el('section', { class: 'home' }, [
    el('div', { class: 'home-inner' }, [
      el('header', { class: 'home-head' }, [titleEl, subtitleEl]),
      tabRow,
      notice,
      el('div', { class: 'home-composer' }, [composer.element]),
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

  async function submit(text) {
    const model = selectedModel()
    if (model === null) return false
    creating = true
    error = null
    renderNotice()
    composer.refresh()
    try {
      const summary = await ctx.api.createSession({ model: model.id })
      ctx.models.markUsed(model.id)
      ctx.selectedModelId = model.id
      ctx.pendingSubmit = { sessionId: summary.id, text }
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

  function syncAll() {
    syncModel()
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
      void ctx.models.refresh().catch(() => undefined)
    },
    destroy() {
      if (unsubscribeModels !== null) unsubscribeModels()
      unsubscribeModels = null
      if (unsubscribePrefs !== null) unsubscribePrefs()
      unsubscribePrefs = null
    },
  }
}
