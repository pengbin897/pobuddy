import { badge, el } from './dom.js'
import { icon } from './icons.js'
import { overlayHost } from './menu.js'

/**
 * 市场类页面（专家 / 技能 / 连接器 / 插件）共用的视觉构件。
 *
 * 版式对齐桌面端市场页：页面副标题 14/22、胶囊分段、288px 自适应网格，
 * 卡片为「48px 图标块 + 标题 + 单行描述 + 脚注」，点击卡片打开详情弹层。
 */

export function pageHead(subtitle, actions = []) {
  return el('div', { class: 'mk-head' }, [
    el('div', { class: 'mk-head-main' }, [el('p', { class: 'mk-sub' }, subtitle)]),
    actions.length === 0 ? null : el('div', { class: 'mk-head-actions' }, actions),
  ])
}

/** 胶囊分段控件：替代下拉与并列按钮，选中项白底浮起。 */
export function segmented(items, current, onPick, label) {
  return el(
    'div',
    { class: 'seg', attrs: { role: 'tablist', 'aria-label': label } },
    items.map((item) =>
      el(
        'button',
        {
          type: 'button',
          class: item.key === current ? 'is-active' : '',
          attrs: { role: 'tab', 'aria-selected': String(item.key === current) },
          onClick: () => onPick(item.key),
        },
        item.label,
      ),
    ),
  )
}

export function iconTile(iconName, options = {}) {
  return el(
    'span',
    { class: 'mk-card-icon', attrs: { 'aria-hidden': 'true' } },
    options.letter === undefined ? icon(iconName, 22) : options.letter.slice(0, 1),
  )
}

/** 市场卡片：无 onOpen 时是纯展示卡，不出现指针与悬停反馈。 */
export function marketCard(options) {
  const interactive = typeof options.onOpen === 'function' && options.disabled !== true
  const head = el('div', { class: 'mk-card-main' }, [
    iconTile(options.iconName, { letter: options.letter }),
    el('div', { class: 'mk-card-info' }, [
      el('div', { class: 'mk-card-title-row' }, [
        el('h3', { class: 'mk-card-title', title: options.title }, options.title),
        options.badgeLabel === undefined ? null : badge(options.badgeLabel, options.badgeTone ?? 'neutral'),
      ]),
      options.description === undefined || options.description.length === 0
        ? null
        : el('p', { class: 'mk-card-desc', title: options.description }, options.description),
      options.meta === undefined || options.meta.length === 0 ? null : el('p', { class: 'mk-card-meta' }, options.meta),
    ]),
  ])

  const foot = el('div', { class: 'mk-card-foot' }, [
    options.footLeft ?? null,
    el('div', { class: 'mk-card-foot-end' }, options.actions ?? []),
  ])

  return el(
    'article',
    {
      class: `mk-card${interactive ? ' is-clickable' : ''}${options.disabled === true ? ' is-disabled' : ''}`,
      ...(interactive
        ? {
            attrs: { role: 'button', tabindex: '0' },
            onClick: (event) => {
              // 卡片内的动作按钮自己处理点击，不再连带打开详情。
              if (event.target instanceof Element && event.target.closest('button') !== null) return
              options.onOpen()
            },
            onKeydown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              options.onOpen()
            },
          }
        : {}),
    },
    [head, foot],
  )
}

/** 工具名标签：超出上限折叠成「+N」，不隐藏可用工具数量。 */
export function toolTags(names, max = 4) {
  const list = Array.isArray(names) ? names : []
  if (list.length === 0) return null
  const visible = list.slice(0, max)
  const rest = list.length - visible.length
  return el('div', { class: 'tool-list' }, [
    ...visible.map((name) => el('span', { class: 'tool-tag' }, name)),
    rest <= 0 ? null : el('span', { class: 'tool-more' }, `+${rest}`),
  ])
}

/**
 * 详情弹层：标题 + 可选副标题 + 分组内容 + 底部动作。
 * 关闭途径：关闭按钮、点击遮罩、Escape；关闭后焦点回到触发元素。
 */
export function openDetail(options) {
  const trigger = document.activeElement
  const body = el(
    'div',
    { class: 'mk-modal-body' },
    (options.sections ?? []).map((section) =>
      el('section', { class: 'mk-section' }, [
        el('p', { class: 'mk-section-label' }, section.label),
        section.node ?? el('p', { class: 'mk-text' }, section.text ?? ''),
      ]),
    ),
  )
  const modal = el(
    'div',
    { class: 'mk-modal', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title } },
    [
      el('div', { class: 'mk-modal-head' }, [
        iconTile(options.iconName, { letter: options.letter }),
        el('div', { class: 'mk-modal-heading' }, [
          el('h2', { class: 'mk-modal-title' }, options.title),
          options.subtitle === undefined ? null : el('p', { class: 'mk-modal-sub' }, options.subtitle),
        ]),
        el(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: '关闭',
            attrs: { 'aria-label': '关闭' },
            onClick: () => close(),
          },
          icon('x', 16),
        ),
      ]),
      body,
      (options.actions ?? []).length === 0
        ? null
        : el('div', { class: 'mk-modal-foot' }, options.actions),
    ],
  )
  const mask = el('div', { class: 'modal-mask' }, [modal])
  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })
  const onKeyDown = (event) => {
    if (event.key !== 'Escape') return
    // 详情里再打开二次确认时，Esc 只关最上层，不把两层一起收起。
    if (document.querySelector('.confirm-modal') !== null) return
    event.stopPropagation()
    close()
  }
  window.addEventListener('keydown', onKeyDown, true)
  overlayHost().append(mask)
  modal.querySelector('.icon-btn')?.focus()

  function close() {
    window.removeEventListener('keydown', onKeyDown, true)
    mask.remove()
    options.onClose?.()
    trigger?.focus?.()
  }

  return { element: mask, close }
}
