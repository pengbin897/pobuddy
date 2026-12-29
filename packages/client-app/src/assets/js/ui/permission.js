import { el } from './dom.js'
import { icon } from './icons.js'
import { menuDivider, menuItem, menuLabel, openPopover, overlayHost } from './menu.js'

/**
 * 权限模式选择（设计 §5.6）：菜单与 full-access 风险确认。
 *
 * 端侧只做选择与提示；能否切换由服务端门禁裁决，UI 不自行放行。
 */
export function openPermissionMenu(anchor, options) {
  const content = [menuLabel('权限模式')]
  for (const mode of options.modes) {
    const checked = mode.id === options.current
    const disabled = mode.allowed !== true
    content.push(
      menuItem(
        mode.label,
        () => {
          close()
          if (!disabled && !checked) options.onSelect(mode)
        },
        {
          icon: icon(mode.id === 'full-access' ? 'alert' : 'shield', 14),
          hint: disabled ? mode.denyReason ?? '组织策略不允许' : mode.requiresConfirm ? '需确认风险' : undefined,
          checked,
          disabled,
          ...(mode.description === undefined ? {} : { title: mode.description }),
        },
      ),
    )
  }
  content.push(menuDivider())
  content.push(
    el(
      'p',
      { class: 'menu-note' },
      options.enforced === false
        ? '当前部署未启用工具执行，权限模式只记录与展示，尚未真正拦截工具调用。'
        : '默认权限只允许会话工作区内读写；切换后下一次工具调用生效。',
    ),
  )
  const { close } = openPopover(anchor, content, { align: 'start' })
  return close
}

/**
 * full-access 风险确认：必须勾选"我已了解风险"才能开启。
 * 返回 Promise<boolean>；关闭、取消或 Escape 都视为拒绝。
 */
export function confirmFullAccess(options = {}) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (confirmed) => {
      if (settled) return
      settled = true
      window.removeEventListener('keydown', onKeyDown, true)
      mask.remove()
      resolve(confirmed)
    }
    const checkbox = el('input', { type: 'checkbox', class: 'perm-check-input' })
    const confirmButton = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-danger',
        disabled: true,
        onClick: () => finish(true),
      },
      options.confirmText ?? '开启完全控制',
    )
    checkbox.addEventListener('change', () => {
      confirmButton.disabled = checkbox.checked !== true
    })
    const dialog = el(
      'div',
      { class: 'confirm-modal perm-modal', attrs: { role: 'alertdialog', 'aria-modal': 'true', 'aria-label': '开启完全控制权限' } },
      [
        el('h2', { class: 'confirm-title' }, '开启完全控制权限？'),
        el('p', { class: 'confirm-message' }, options.message ?? '开启后 Agent 可读写本机任意文件，操作不可撤销。'),
        el('ul', { class: 'perm-risk' }, [
          el('li', {}, '可读写本机任意文件（受控制面进程用户权限限制）'),
          el('li', {}, '共享服务器时可能读到其他成员的工作区文件'),
          el('li', {}, '文件改动不可撤销；风险操作仍会写入审计'),
        ]),
        el('label', { class: 'perm-check' }, [checkbox, el('span', {}, '我已了解风险，仍要开启')]),
        el('div', { class: 'confirm-actions' }, [
          el('button', { type: 'button', class: 'btn btn-quiet', onClick: () => finish(false) }, options.cancelText ?? '取消'),
          confirmButton,
        ]),
      ],
    )
    const mask = el('div', { class: 'modal-mask' }, [dialog])
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask) finish(false)
    })
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        finish(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    overlayHost().append(mask)
    checkbox.focus()
  })
}
