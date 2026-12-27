import { CLIENT_VERSION } from '../core/config.js'
import { el } from '../ui/dom.js'
import { brandMark, icon } from '../ui/icons.js'
import { confirmAction } from '../ui/menu.js'
import { playSound } from '../core/sound.js'

const ROLE_LABELS = { owner: '所有者', admin: '管理员', member: '成员', viewer: '只读' }

const NOT_ENABLED = [
  ['设备准入与设备证书', 'WebUI 测试形态不生成设备密钥，也不参与设备准入；Electron 壳仅为窗口骨架。'],
  ['附件上传与产物下载', '服务端尚无对象存储与预签名接口；附件按钮保持禁用并说明原因。'],
  ['本机执行端', '控制面没有 /worker 入口，内核也不执行工具；不出现执行端或本地目录入口。'],
  ['会话内工具审批', '审批尚未内联到工具调用链；不伪造审批卡。'],
  ['多人协作、移交、分享、分叉、个人模式', '属于第二阶段能力；当前不出现入口。'],
]

const SOUND_LABELS = [
  ['off', '关闭'],
  ['crisp', '清脆'],
  ['soft', '柔和'],
  ['classic', '经典'],
]

export function createSettingsModal(ctx, options = {}) {
  let tab = 'general'

  const nav = el('nav', { class: 'settings-nav', attrs: { 'aria-label': '设置分组' } })
  const page = el('section', { class: 'settings-page' })
  const dialog = el('div', { class: 'settings-modal', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '设置' } }, [
    el('div', { class: 'settings-side' }, [
      el('h2', { class: 'settings-title' }, '设置'),
      nav,
      el('p', { class: 'settings-side-foot' }, 'pobuddy · 测试环境'),
    ]),
    page,
  ])
  const mask = el('div', { class: 'modal-mask' }, [dialog])

  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      close()
    }
  }
  document.addEventListener('keydown', onKeyDown, true)

  function close() {
    options.onClose?.()
  }

  function renderNav() {
    nav.replaceChildren()
    for (const [key, label, iconName] of [
      ['general', '通用', 'sliders'],
      ['about', '关于', 'info'],
    ]) {
      nav.append(
        el(
          'button',
          {
            type: 'button',
            class: `settings-nav-item${tab === key ? ' is-active' : ''}`,
            attrs: { 'aria-current': tab === key ? 'page' : 'false' },
            onClick: () => {
              tab = key
              render()
            },
          },
          [icon(iconName, 15), el('span', {}, label)],
        ),
      )
    }
  }

  function row(title, desc, control) {
    return el('div', { class: 'setting-row' }, [
      el('div', { class: 'setting-main' }, [
        el('div', { class: 'setting-title' }, title),
        desc === undefined ? null : el('p', { class: 'setting-desc' }, desc),
      ]),
      el('div', { class: 'setting-control' }, control),
    ])
  }

  function segmented(value, options, onChange) {
    const node = el('div', { class: 'segmented', attrs: { role: 'group' } })
    for (const [key, label] of options) {
      node.append(
        el(
          'button',
          {
            type: 'button',
            class: value === key ? 'is-active' : '',
            attrs: { 'aria-pressed': String(value === key) },
            onClick: () => onChange(key),
          },
          label,
        ),
      )
    }
    return node
  }

  function switchControl(on, onChange) {
    return el('button', {
      type: 'button',
      class: 'switch',
      attrs: { role: 'switch', 'aria-checked': String(on) },
      onClick: () => onChange(!on),
    })
  }

  function renderGeneral() {
    page.replaceChildren()
    page.append(
      closeButton(),
      el('h3', { class: 'settings-heading' }, '通用'),
      row('工作空间', '测试形态固定工作区，由服务端决定；端侧不可修改', el('span', { class: 'setting-value' }, ctx.meta.workspaceLabel ?? '测试工作区')),
      row(
        '字号',
        '影响对话正文与界面字号',
        segmented(ctx.prefs.get('font'), [['sm', '小'], ['md', '标准'], ['lg', '大']], (value) => {
          ctx.prefs.set('font', value)
          render()
        }),
      ),
      row(
        '任务完成通知',
        '页面在后台时，用标题提示本轮已结束',
        switchControl(ctx.prefs.get('notify') === 'on', (on) => {
          ctx.prefs.set('notify', on ? 'on' : 'off')
          render()
        }),
      ),
      row(
        '提示音',
        '任务完成时播放的提示音',
        selectControl(ctx.prefs.get('sound'), SOUND_LABELS, (value) => {
          ctx.prefs.set('sound', value)
          playSound(value)
          render()
        }),
      ),
      el('p', { class: 'settings-note' }, '偏好只保存在本机浏览器，不参与服务端判定，也不随账号同步。'),
    )
  }

  function selectControl(value, options, onChange) {
    return el(
      'select',
      {
        class: 'select',
        attrs: { 'aria-label': '提示音' },
        onChange: (event) => onChange(event.target.value),
      },
      options.map(([key, label]) => el('option', { value: key, selected: key === value }, label)),
    )
  }

  function renderAbout() {
    page.replaceChildren()
    page.append(
      closeButton(),
      el('h3', { class: 'settings-heading' }, '关于'),
      el('div', { class: 'about-brand' }, [
        brandMark(48),
        el('div', {}, [
          el('p', { class: 'about-name' }, 'pobuddy'),
          el('p', { class: 'about-sub' }, `WebUI 测试形态 · v${ctx.meta.version ?? CLIENT_VERSION}`),
        ]),
      ]),
      el('p', { class: 'about-desc' }, '面向基层警务的桌面 AI 工作助手：会话、模型与治理能力由控制面统一裁决，端侧只负责呈现与提交。'),
      el('div', { class: 'about-kv' }, [
        kv('环境', ctx.meta.envLabel),
        kv('运行形态', ctx.runtime === 'desktop' ? 'Electron 桌面壳' : 'WebUI 测试形态'),
        kv('身份模式', ctx.meta.identityMode === 'dev' ? '开发身份（x-pobuddy-user）' : 'OIDC 未接入'),
        kv('当前账号', `${ctx.member?.name ?? '未知'}（${ctx.member?.id ?? '—'}）`),
        kv('账号角色', ROLE_LABELS[ctx.member?.role] ?? ctx.member?.role ?? '未知'),
        kv('服务状态', ctx.meta.readOnly === true ? '只读维护中' : '正常'),
        kv('工作区', ctx.meta.workspaceLabel ?? '测试工作区'),
        kv('客户端版本', CLIENT_VERSION),
      ]),
      el('h4', { class: 'settings-subheading' }, '本版本未启用的能力'),
      el('ul', { class: 'feature-list' }, NOT_ENABLED.map(([title, detail]) =>
        el('li', {}, [
          el('div', { class: 'feature-title' }, [el('span', {}, title), el('span', { class: 'badge badge-muted' }, '未启用')]),
          el('p', { class: 'setting-desc' }, detail),
        ]),
      )),
      el('div', { class: 'about-logout' }, [
        el('p', { class: 'setting-desc' }, '登出会清空模型清单、会话列表、事件游标与草稿，并关闭 attach 连接；不影响云端会话与审计记录。'),
        el('button', {
          type: 'button',
          class: 'btn btn-danger btn-sm',
          onClick: () => {
            confirmAction({
              title: '退出登录',
              message: '登出会清空本机缓存的会话与草稿，不影响云端会话与审计记录。',
              confirmText: '退出登录',
              danger: true,
              onConfirm: () => ctx.logout(),
            })
          },
        }, [icon('logout', 14), el('span', {}, '退出登录')]),
      ]),
    )
  }

  function kv(key, value) {
    return el('div', { class: 'kv' }, [el('span', { class: 'kv-key' }, key), el('span', { class: 'kv-value' }, value ?? '—')])
  }

  function closeButton() {
    return el(
      'button',
      { type: 'button', class: 'icon-btn settings-close', title: '关闭（Esc）', attrs: { 'aria-label': '关闭设置' }, onClick: close },
      icon('x', 16),
    )
  }

  function render() {
    renderNav()
    if (tab === 'general') renderGeneral()
    else renderAbout()
  }

  render()

  return {
    element: mask,
    destroy() {
      document.removeEventListener('keydown', onKeyDown, true)
      mask.remove()
    },
  }
}
