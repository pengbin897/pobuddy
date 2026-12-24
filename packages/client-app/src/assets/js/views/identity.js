import { button, el } from '../ui/dom.js'

const ROLE_LABELS = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
  viewer: '只读',
}

export function createIdentityView(ctx) {
  const meta = ctx.meta
  const root = el('section', { class: 'view identity-view' })

  if (meta.identityMode !== 'dev') {
    root.append(
      el('div', { class: 'identity-card' }, [
        el('h1', {}, '当前环境未启用测试身份'),
        el('p', { class: 'muted' }, `${meta.envLabel} · ${meta.version}`),
        el('div', { class: 'banner banner-warning', attrs: { role: 'alert' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, 'OIDC 尚未接入'),
            el('span', {}, '本环境没有开发测试账号，端侧测试形态不可用。请管理员启用开发令牌，或等待 OIDC 准入能力上线。'),
          ]),
        ]),
      ]),
    )
    return { element: root, mount() {}, destroy() {} }
  }

  const accounts = Array.isArray(meta.accounts) ? meta.accounts : []
  const list = el('div', { class: 'account-grid' })
  for (const account of accounts) {
    list.append(
      el(
        'button',
        {
          type: 'button',
          class: 'account-card',
          onClick: () => ctx.login(account.id),
          attrs: { 'aria-label': `以 ${account.name} 身份进入` },
        },
        [
          el('span', { class: 'account-name' }, account.name),
          el('span', { class: 'account-id mono' }, account.id),
          el('span', { class: 'badge badge-neutral' }, ROLE_LABELS[account.role] ?? account.role),
        ],
      ),
    )
  }

  root.append(
    el('div', { class: 'identity-card' }, [
      el('div', { class: 'identity-head' }, [
        el('div', {}, [
          el('h1', {}, 'Pobuddy 会话工作台'),
          el('p', { class: 'muted' }, `测试形态 · ${meta.envLabel} · v${meta.version}`),
        ]),
        el('span', { class: 'badge badge-warning' }, '非生产'),
      ]),
      el('div', { class: 'warn-box', attrs: { role: 'note' } }, [
        el('strong', {}, '开发身份，非生产可用'),
        el('span', {}, '身份来自 x-pobuddy-user 请求头，只用于本机或受信内网测试，不构成真实认证。'),
        el('strong', {}, '设备准入未启用'),
        el('span', {}, 'WebUI 测试形态不生成设备密钥，也不参与设备准入；Electron 壳仅为窗口骨架。'),
      ]),
      el('h2', { class: 'section-title' }, '选择测试账号'),
      accounts.length === 0 ? el('p', { class: 'muted' }, '当前没有可用的开发测试账号，请联系管理员。') : list,
      el('p', { class: 'muted small' }, '选择结果只保存在当前标签页（sessionStorage），关闭标签页即失效；登出会清空模型、会话与草稿缓存。'),
    ]),
  )

  return { element: root, mount() {}, destroy() {} }
}
