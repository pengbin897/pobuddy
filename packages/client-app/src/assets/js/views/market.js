import { el } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { createConnectorsView } from './connectors.js'
import { createExpertsView } from './experts.js'
import { createSkillsView } from './skills.js'

/**
 * 插件页：专家 / 技能 / 连接器统一入口。
 *
 * 版式对齐桌面端插件页：顶部 18/26 文字标签 + 一行说明，内容内嵌对应目录，
 * 目录各自保留筛选、搜索与真实动作，避免在插件页再复制一套挂载 / 断开逻辑。
 */
const TABS = [
  { key: 'expert', label: '专家', icon: 'cap', create: (ctx) => createExpertsView(ctx, { embedded: true }) },
  { key: 'skills', label: '技能', icon: 'sparkles', create: (ctx) => createSkillsView(ctx, { embedded: true }) },
  { key: 'connectors', label: '连接器', icon: 'plug', create: (ctx) => createConnectorsView(ctx, { embedded: true }) },
]

export function createMarketView(ctx) {
  let tab = TABS.some((item) => item.key === ctx.marketTab) ? ctx.marketTab : TABS[0].key
  let child = null

  const tabRow = el('div', { class: 'mk-tabs', attrs: { role: 'tablist', 'aria-label': '能力类型' } })
  const body = el('div', { class: 'mk-embed' })

  const root = el('section', { class: 'mk-page' }, [
    el('div', { class: 'mk-inner' }, [
      tabRow,
      el('p', { class: 'mk-sub' }, '专家、技能与连接器都在这里；卡片可看详情，动作仍走各自的服务端授权。'),
      body,
    ]),
  ])

  function renderTabs() {
    tabRow.replaceChildren(
      ...TABS.map((item) =>
        el(
          'button',
          {
            type: 'button',
            class: `mk-tab${item.key === tab ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(item.key === tab) },
            onClick: () => {
              if (tab === item.key) return
              tab = item.key
              ctx.marketTab = tab
              renderTabs()
              renderBody()
            },
          },
          [icon(item.icon, 16), el('span', {}, item.label)],
        ),
      ),
    )
  }

  function renderBody() {
    if (child !== null) {
      child.destroy()
      child = null
    }
    body.replaceChildren()
    const entry = TABS.find((item) => item.key === tab) ?? TABS[0]
    child = entry.create(ctx)
    body.append(child.element)
    child.mount()
  }

  return {
    element: root,
    mount() {
      renderTabs()
      renderBody()
    },
    destroy() {
      child?.destroy()
      child = null
    },
  }
}
