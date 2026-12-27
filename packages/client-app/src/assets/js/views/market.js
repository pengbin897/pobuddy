import { el } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { createConnectorsView } from './connectors.js'
import { createExpertsView } from './experts.js'
import { createSkillsView } from './skills.js'

/**
 * 插件市场：专家 / 技能 / 连接器统一入口。
 *
 * 版式对齐新版插件页：64px 顶栏（标题 + 200px 搜索）、14/22 副标题、
 * 16/24 分类标签，内容内嵌对应目录；搜索在顶栏统一采集后下发给当前目录。
 */
const TABS = [
  { key: 'expert', label: '专家', create: (ctx, options) => createExpertsView(ctx, { ...options, embedded: true }) },
  { key: 'skills', label: '技能', create: (ctx, options) => createSkillsView(ctx, { ...options, embedded: true }) },
  { key: 'connectors', label: '连接器', create: (ctx, options) => createConnectorsView(ctx, { ...options, embedded: true }) },
]

export function createMarketView(ctx) {
  let tab = TABS.some((item) => item.key === ctx.marketTab) ? ctx.marketTab : TABS[0].key
  let child = null
  let query = ''
  const queryListeners = new Set()

  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜索专家、技能与连接器',
    attrs: { 'aria-label': '搜索插件市场' },
    onInput: (event) => {
      query = String(event.target.value ?? '').trim().toLowerCase()
      for (const listener of queryListeners) listener()
    },
  })
  const search = {
    getQuery: () => query,
    subscribe(listener) {
      queryListeners.add(listener)
      return () => queryListeners.delete(listener)
    },
  }

  const tabRow = el('div', { class: 'mk-tabs', attrs: { role: 'tablist', 'aria-label': '能力类型' } })
  const body = el('div', { class: 'mk-embed' })

  const root = el('section', { class: 'mk-page mk-page-market' }, [
    el('div', { class: 'mk-inner' }, [
      el('div', { class: 'mk-topbar' }, [
        el('h1', { class: 'mk-topbar-title' }, '插件市场'),
        el('div', { class: 'mk-topbar-tools' }, [
          el('span', { class: 'search-box' }, [icon('search', 15), searchInput]),
        ]),
      ]),
      el('p', { class: 'mk-sub' }, '专家、技能与连接器都在这里；卡片可看详情，动作仍走各自的服务端授权。'),
      tabRow,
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
          item.label,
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
    child = entry.create(ctx, { embedded: true, search })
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
      queryListeners.clear()
    },
  }
}
