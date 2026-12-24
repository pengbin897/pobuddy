import { badge, button, el } from '../ui/dom.js'

const ROLE_LABELS = { owner: '所有者', admin: '管理员', member: '成员', viewer: '只读' }

const NOT_ENABLED = [
  ['设备准入与设备证书', 'WebUI 测试形态不生成设备密钥，也不参与设备准入；Electron 壳仅为窗口骨架。'],
  ['附件上传与产物下载', '服务端尚无对象存储与预签名接口；附件按钮不展示。'],
  ['本机执行端', '控制面没有 /worker 入口，内核也不执行工具；不出现执行端或本地目录入口。'],
  ['会话内工具审批', '审批尚未内联到工具调用链；不伪造审批卡。'],
  ['多人协作、移交、分享、分叉、个人模式', '属于第二阶段能力；当前不出现入口。'],
]

export function createSettingsView(ctx) {
  const identity = ctx.member
  const rows = [
    ['运行形态', ctx.runtime === 'desktop' ? 'Electron 桌面壳' : 'WebUI 测试形态'],
    ['环境', ctx.meta.envLabel],
    ['版本', ctx.meta.version],
    ['身份模式', ctx.meta.identityMode === 'dev' ? '开发身份（x-pobuddy-user）' : 'OIDC 未接入'],
    ['当前账号', `${identity?.name ?? '未知'}（${identity?.id ?? '—'}）`],
    ['账号角色', ROLE_LABELS[identity?.role] ?? identity?.role ?? '未知'],
    ['设备准入', '未启用'],
  ]

  const root = el('section', { class: 'view settings-view' }, [
    el('header', { class: 'view-head' }, [
      el('div', {}, [
        el('h1', {}, '设置与关于'),
        el('p', { class: 'muted' }, '不可见的能力在这里解释原因；端侧不提供全局策略、凭证或审计查询入口。'),
      ]),
      button('返回列表', () => ctx.navigate({ name: 'list', sessionId: null }), { class: 'btn btn-quiet' }),
    ]),
    el('div', { class: 'settings-grid' }, [
      el('section', { class: 'panel' }, [
        el('h2', { class: 'section-title' }, '当前形态'),
        el('div', { class: 'kv-list' }, rows.map(([key, value]) =>
          el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, key), el('span', { class: 'kv-value' }, value)]),
        )),
        el('div', { class: 'warn-box' }, [
          el('strong', {}, '开发身份，非生产可用'),
          el('span', {}, '身份头可被伪造，只适用于本机/受信内网；生产必须接入 OIDC 与设备准入。'),
          el('strong', {}, '本地日志为弱证据'),
          el('span', {}, '端侧日志可被篡改，强审计以控制面为准。'),
        ]),
      ]),
      el('section', { class: 'panel' }, [
        el('h2', { class: 'section-title' }, '本版本未启用的能力'),
        el('ul', { class: 'feature-list' }, NOT_ENABLED.map(([title, detail]) =>
          el('li', {}, [
            el('div', { class: 'feature-title' }, [title, badge('未启用', 'muted')]),
            el('p', { class: 'muted small' }, detail),
          ]),
        )),
        el('p', { class: 'muted small' }, '若需要这些能力，请联系管理员；端侧不提供“跳过审批”“切换 Provider”或“以他人身份试用”的入口。'),
      ]),
      el('section', { class: 'panel' }, [
        el('h2', { class: 'section-title' }, '会话与缓存'),
        el('p', { class: 'muted' }, '登出会清空模型清单、会话列表、事件游标与草稿，并关闭 attach 连接。'),
        el('p', { class: 'muted small' }, '仅退出本机，不影响云端会话与审计记录。'),
        button('登出', () => {
          if (!window.confirm('确认登出并清空本机缓存？不影响云端会话。')) return
          ctx.logout()
        }, { class: 'btn btn-danger' }),
      ]),
    ]),
  ])

  return { element: root, mount() {}, destroy() {} }
}
