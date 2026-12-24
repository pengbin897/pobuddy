import { badge, el } from '../ui/dom.js'
import { icon } from '../ui/icons.js'

/**
 * 占位页：专家 / 技能 / 连接器。
 *
 * 控制面还没有对应接口，因此只保留信息结构并标注「未接入」，
 * 不渲染演示数据，也不提供安装、启用等虚假交互。
 */
export const PLACEHOLDER_PAGES = {
  expert: {
    hash: '#/expert',
    title: '专家',
    desc: '按业务领域沉淀的专家助手，熟悉固定流程，可直接开始对话',
    icon: 'cap',
    chips: ['我的专家', '全部', '治安管理', '案件办理', '公文文稿'],
    cards: [
      { icon: 'cap', title: '我的专家', desc: '接入后展示本人创建与订阅的专家，支持按领域筛选与排序。' },
      { icon: 'search', title: '专家广场', desc: '接入后展示管理员发布的专家，含适用范围、版本与使用量。' },
      { icon: 'squarePlus', title: '创建专家', desc: '接入后通过对话生成专家配置，确认后保存到「我的专家」。' },
    ],
  },
  skills: {
    hash: '#/skills',
    title: '技能',
    desc: '安装技能后可在输入区选择使用，让警伴按固定方法完成专项任务',
    icon: 'sparkles',
    chips: ['技能市场', '我的技能', '办公写作', '数据处理', '法律检索'],
    cards: [
      { icon: 'sparkles', title: '技能市场', desc: '接入后按类目浏览可安装技能，查看作者、版本与调用次数。' },
      { icon: 'check', title: '我的技能', desc: '接入后管理已安装技能，支持启停与卸载。' },
      { icon: 'squarePlus', title: '创建技能', desc: '接入后把固定步骤沉淀为技能，随会话按策略挂载。' },
    ],
  },
  connectors: {
    hash: '#/connectors',
    title: '连接器',
    desc: '连接外部应用与数据源，让警伴读写其中的文档、消息与数据',
    icon: 'plug',
    chips: ['全部连接器', '已连接', '办公协作', '业务系统'],
    cards: [
      { icon: 'plug', title: '全部连接器', desc: '接入后浏览可连接的外部系统，展示授权范围与状态。' },
      { icon: 'check', title: '已连接', desc: '接入后查看已连接实例、授权账号与最近同步时间。' },
      { icon: 'shield', title: '授权与断开', desc: '接入后由管理员审批授权；端侧不保存第三方凭证。' },
    ],
  },
}

export function createPlaceholderView(ctx, config) {
  const toolbar = el('div', { class: 'page-toolbar' }, [
    el('span', { class: 'search-box is-disabled' }, [
      icon('search', 15),
      el('input', {
        type: 'search',
        class: 'search-input',
        placeholder: `搜索${config.title}`,
        disabled: true,
        attrs: { 'aria-label': `搜索${config.title}（未接入）` },
      }),
    ]),
    ...config.chips.map((chip, index) =>
      el('span', { class: `chip is-disabled${index === 0 ? ' is-active' : ''}` }, chip),
    ),
  ])

  const grid = el('div', { class: 'card-grid' })
  for (const card of config.cards) {
    grid.append(
      el('article', { class: 'card is-placeholder' }, [
        el('div', { class: 'card-head' }, [
          el('span', { class: 'card-icon' }, icon(card.icon, 17)),
          el('span', { class: 'card-title' }, card.title),
          badge('即将上线', 'muted'),
        ]),
        el('p', { class: 'card-desc' }, card.desc),
        el('div', { class: 'card-foot' }, [
          el('span', {}, '未接入控制面'),
          icon('lock', 12),
        ]),
      ]),
    )
  }

  const root = el('section', { class: 'page' }, [
    el('div', { class: 'page-inner' }, [
      el('header', { class: 'page-head' }, [
        el('div', { class: 'page-title-row' }, [
          el('h1', {}, config.title),
          badge('未接入', 'warning'),
        ]),
        el('p', { class: 'page-desc' }, config.desc),
      ]),
      toolbar,
      el('div', { class: 'notice-strip' }, [
        icon('info', 14),
        el('span', {}, `${config.title}能力尚未接入控制面；这里只保留原型的信息结构，不展示演示数据，也不提供安装或启用操作。`),
      ]),
      grid,
      el('p', { class: 'page-foot' }, '接入后将按设计文档补充成员授权、审计与配额约束。'),
    ]),
  ])

  return { element: root, mount() {}, destroy() {} }
}
