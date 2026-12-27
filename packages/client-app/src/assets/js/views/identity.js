import { el } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'

const ROLE_LABELS = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  viewer: '只读',
}

/**
 * 登录页：沿用开发身份（x-pobuddy-user）选择机制，
 * 视觉按桌面端原型重排；不提供密码输入，避免伪造认证。
 */
export function createIdentityView(ctx) {
  const meta = ctx.meta
  const root = el('section', { class: 'login' })

  if (meta.identityMode !== 'dev') {
    root.append(
      el('div', { class: 'login-card' }, [
        el('div', { class: 'login-brand' }, [brandMark(40), el('span', {}, 'pobuddy')]),
        el('h1', { class: 'login-title' }, '当前环境未启用测试身份'),
        el('p', { class: 'login-sub' }, `${meta.envLabel} · v${meta.version}`),
        el('div', { class: 'banner banner-warning', attrs: { role: 'alert' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, 'OIDC 尚未接入'),
            el('span', {}, '本环境没有开发测试账号，端侧测试形态不可用。请管理员启用开发令牌，或等待 OIDC 准入能力上线。'),
          ]),
        ]),
        el('p', { class: 'login-foot' }, '端侧不提供“跳过登录”“以他人身份试用”的入口。'),
      ]),
    )
    return { element: root, mount() {}, destroy() {} }
  }

  const accounts = Array.isArray(meta.accounts) ? meta.accounts : []
  let selected = null

  const accountInput = el('input', {
    type: 'text',
    class: 'input',
    placeholder: '请输入账号或警号',
    attrs: { 'aria-label': '账号 / 警号', autocomplete: 'username' },
    onInput: () => {
      const text = accountInput.value.trim()
      const hit = accounts.find((account) => account.id === text || account.name === text) ?? null
      selected = hit
      loginButton.disabled = hit === null
      loginButton.title = hit === null ? '账号需与演示账号一致' : `以 ${hit.name} 身份登录`
      hint.textContent = hit === null ? '' : `将使用开发身份 ${hit.id} 登录`
      hint.classList.toggle('is-hidden', hit === null)
    },
    onKeydown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        submit()
      }
    },
  })

  const loginButton = el(
    'button',
    { type: 'submit', class: 'btn btn-primary btn-block btn-lg', disabled: true },
    ['登录', icon('arrowUp', 15)],
  )
  const hint = el('p', { class: 'login-hint is-hidden' })

  const form = el(
    'form',
    {
      class: 'login-form',
      onSubmit: (event) => {
        event.preventDefault()
        submit()
      },
    },
    [
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label' }, '账号 / 警号'),
        el('span', { class: 'input-wrap' }, [icon('building', 15), accountInput]),
      ]),
      el('div', { class: 'login-idnote' }, [
        icon('lock', 13),
        el('span', {}, '开发身份模式：按账号 ID 登录，不做密码校验（OIDC 未接入）'),
      ]),
      hint,
      loginButton,
    ],
  )

  function submit() {
    const text = accountInput.value.trim()
    const account = accounts.find((item) => item.id === text || item.name === text)
    if (account === undefined) return
    ctx.login(account.id)
  }

  const demo = el('div', { class: 'demo-box' })
  demo.append(el('p', { class: 'demo-title' }, '演示账号（点选即登录）'))
  if (accounts.length === 0) {
    demo.append(el('p', { class: 'muted small' }, '当前没有可用的开发测试账号，请联系管理员。'))
  }
  for (const account of accounts) {
    demo.append(
      el(
        'button',
        {
          type: 'button',
          class: 'demo-row',
          attrs: { 'aria-label': `以 ${account.name} 身份登录` },
          onClick: () => ctx.login(account.id),
        },
        [
          el('span', { class: 'demo-main' }, [
            el('span', { class: 'demo-name' }, account.name),
            el('span', { class: 'demo-role' }, ROLE_LABELS[account.role] ?? account.role),
            el('span', { class: 'demo-id mono' }, account.id),
          ]),
          el('span', { class: 'demo-go' }, [el('span', {}, '进入'), icon('chevronRight', 13)]),
        ],
      ),
    )
  }

  root.append(
    el('div', { class: 'login-card' }, [
      el('div', { class: 'login-brand' }, [brandMark(40), el('span', {}, 'pobuddy')]),
      el('h1', { class: 'login-title' }, '欢迎回来'),
      el('p', { class: 'login-sub' }, '请使用警务账号登录，开启今天的工作'),
      form,
      demo,
      el('p', { class: 'login-foot' }, `${meta.envLabel} · v${meta.version} · 开发身份来自 x-pobuddy-user，仅用于测试联调`),
    ]),
  )

  return { element: root, mount() {}, destroy() {} }
}
