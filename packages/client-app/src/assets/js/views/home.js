import { describeError } from '../core/errors.js'
import { formatContext } from '../core/format.js'
import { groupModels } from '../core/models.js'
import { createComposer } from '../ui/composer.js'
import { button, el } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { menuDivider, menuItem, menuLabel, openPopover } from '../ui/menu.js'

const MODES = [
  {
    key: 'work',
    label: '日常办公',
    icon: 'building',
    hint: '写材料、整纪要、出通知',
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
    hint: '查数据、做研判、出结论',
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

export function createHomeView(ctx) {
  let mode = ctx.homeMode ?? 'work'
  let creating = false
  let error = null
  let unsubscribeModels = null
  let unsubscribePrefs = null

  const modeRow = el('div', { class: 'modes', attrs: { role: 'tablist', 'aria-label': '工作模式' } })
  const modeHint = el('p', { class: 'mode-hint' })
  const promptRow = el('div', { class: 'prompts' })
  const notice = el('div', { class: 'home-notice' })

  const composer = createComposer({
    placeholder: '给 警伴 发送消息，Enter 发送',
    value: '',
    maxChars: ctx.meta.limits?.maxInputChars,
    workspaceLabel: ctx.meta.workspaceLabel ?? '测试工作区',
    autofocus: false,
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
      el('div', { class: 'hero' }, [
        el('div', { class: 'hero-brand' }, [brandMark(56), el('span', {}, '警伴')]),
        el('p', { class: 'hero-greeting' }, `你好，${ctx.member.name}警官。今天需要我帮你做点什么？`),
      ]),
      modeRow,
      modeHint,
      promptRow,
      notice,
      el('div', { class: 'hero-composer' }, [composer.element]),
      el('p', { class: 'disclaimer' }, '内容由 AI 生成，仅供工作参考，请严格遵守保密规定与执法规范'),
    ]),
  ])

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

  function renderModes() {
    modeRow.replaceChildren(
      ...MODES.map((item) =>
        el(
          'button',
          {
            type: 'button',
            class: `mode${item.key === mode ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(item.key === mode) },
            onClick: () => {
              mode = item.key
              ctx.homeMode = mode
              renderModes()
            },
          },
          [icon(item.icon, 15), el('span', {}, item.label)],
        ),
      ),
    )
    const current = MODES.find((item) => item.key === mode) ?? MODES[0]
    modeHint.textContent = current.hint
    promptRow.replaceChildren(
      ...current.prompts.map((prompt) =>
        el(
          'button',
          {
            type: 'button',
            class: 'chip',
            onClick: () => {
              composer.setValue(prompt.template)
              composer.focus()
            },
          },
          prompt.label,
        ),
      ),
    )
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
      renderModes()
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
