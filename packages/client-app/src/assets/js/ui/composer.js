import { estimateTokens, formatTokens } from '../core/format.js'
import { el } from './dom.js'
import { icon } from './icons.js'

const MAX_HEIGHT = 208

/**
 * 输入区：首页与对话页共用。
 *
 * 只负责采集与展示，是否可提交完全由调用方给出（服务端仍是最终裁决者）；
 * 附件、语音、技能与权限在未接入时保持禁用并给出原因，不伪造入口。
 */
export function createComposer(config) {
  const state = {
    value: config.value ?? '',
    sending: false,
    cancelVisible: false,
    pending: '',
    fixedReason: null,
    flash: null,
    model: config.model ?? null,
    usage: config.usage ?? null,
  }
  let flashTimer = null

  const input = el('textarea', {
    class: 'composer-input',
    rows: 1,
    placeholder: config.placeholder ?? '给 pobuddy 发送消息，Enter 发送',
    attrs: { 'aria-label': config.placeholder ?? '消息输入' },
    onInput: () => {
      const value = input.value
      state.value = value
      resize()
      config.onDraftChange?.(value)
      update()
    },
    onKeydown: (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
      event.preventDefault()
      void submit()
    },
  })

  const note = el('div', { class: 'composer-note is-hidden', attrs: { role: 'status' } })

  // 首页把「快捷问法」放在输入框内部顶端；未传入时保持对话页原样。
  const defaultTools = [
    iconButton('paperclip', '附件上传尚未接入控制面', '上传附件'),
    iconButton('mic', '语音输入尚未接入控制面', '语音输入'),
    el('span', { class: 'bar-divider' }),
    toolChip('sparkles', '技能', '技能能力尚未接入，输入区暂不可选'),
    toolChip('shield', '默认权限', '权限策略由服务端按成员角色决定，端侧不可调整'),
  ]
  const tools = el('div', { class: 'composer-tools' }, config.leadingTools ?? defaultTools)

  const usageNode = el('span', { class: 'usage is-hidden' })
  const pendingNode = el('span', { class: 'composer-pending is-hidden', attrs: { role: 'status' } })
  const modelNode = config.onModelClick === undefined ? el('span', { class: 'model-chip' }) : el('button', {
    type: 'button',
    class: 'model-chip as-button',
    onClick: () => {
      if (state.model === null) return
      config.onModelClick?.(modelNode)
    },
  })
  const cancelButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn cancel-btn is-hidden',
      title: '取消本轮执行',
      attrs: { 'aria-label': '取消本轮执行' },
      onClick: () => config.onCancel?.(),
    },
    icon('stop', 13),
  )
  const sendButton = el(
    'button',
    {
      type: 'submit',
      class: 'send-btn',
      title: '发送（Enter）',
      attrs: { 'aria-label': '发送' },
    },
    icon('arrowUp', 16),
  )

  const counter = el('span', { class: 'composer-counter' })

  const foot = el('div', { class: 'composer-foot' }, [
    config.workspaceLabel === undefined
      ? null
      : el('span', { class: 'workspace-chip', title: '测试形态固定工作区，由服务端决定' }, [
          icon('folder', 14),
          el('span', {}, config.workspaceLabel),
        ]),
    counter,
  ])

  const form = el(
    'form',
    {
      class: 'composer',
      onSubmit: (event) => {
        event.preventDefault()
        void submit()
      },
    },
    [
      config.header ?? null,
      input,
      note,
      el('div', { class: 'composer-bar' }, [
        tools,
        el('div', { class: 'composer-right' }, [pendingNode, usageNode, modelNode, cancelButton, sendButton]),
      ]),
      foot,
    ],
  )

  function toolChip(iconName, label, title) {
    return el('span', { class: 'tool-chip is-disabled', title }, [icon(iconName, 14), el('span', {}, label)])
  }

  function iconButton(iconName, title, label) {
    return el(
      'button',
      { type: 'button', class: 'icon-btn sm', disabled: true, title, attrs: { 'aria-label': label } },
      icon(iconName, 15),
    )
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight || 24, MAX_HEIGHT)}px`
  }

  function submit() {
    if (state.sending) return
    const text = state.value.trim()
    if (text.length === 0) return
    const gate = config.canSubmit?.() ?? { disabled: false, reason: null }
    if (gate.disabled === true) {
      state.flash = gate.reason ?? '当前不可提交'
      update()
      return
    }
    state.sending = true
    update()
    Promise.resolve(config.onSubmit?.(text))
      .then((accepted) => {
        if (accepted === false) return
        if (state.value.trim() === text) {
          state.value = ''
          input.value = ''
          resize()
          config.onDraftChange?.('')
        }
      })
      .catch(() => undefined)
      .finally(() => {
        state.sending = false
        update()
      })
  }

  function usageView() {
    if (state.usage === null) {
      usageNode.classList.add('is-hidden')
      return
    }
    const pct = state.usage.pct
    const children = []
    if (typeof pct === 'number') {
      const ring = el('span', { class: 'usage-ring' })
      ring.style.background = `conic-gradient(var(--ink-500) ${Math.max(0, Math.min(100, pct))}%, var(--slate-200) 0)`
      children.push(ring)
    }
    children.push(el('span', {}, state.usage.label))
    usageNode.replaceChildren(...children)
    usageNode.title = state.usage.title ?? ''
    usageNode.classList.remove('is-hidden')
  }

  function update() {
    const gate = config.canSubmit?.() ?? { disabled: false, reason: null }
    const text = state.value.trim()
    sendButton.disabled = gate.disabled === true || text.length === 0 || state.sending
    cancelButton.classList.toggle('is-hidden', state.cancelVisible !== true)

    pendingNode.textContent = state.pending
    pendingNode.classList.toggle('is-hidden', state.pending.length === 0)

    const reason = state.flash ?? state.fixedReason ?? (text.length > 0 ? gate.reason ?? null : null)
    note.textContent = reason ?? ''
    note.classList.toggle('is-hidden', reason === null || reason.length === 0)
    note.classList.toggle('is-warning', reason !== null)

    if (state.model === null) {
      modelNode.classList.add('is-hidden')
    } else {
      const parts = [icon('squarePlus', 14), el('span', { class: 'model-chip-label' }, state.model.label)]
      if (config.onModelClick !== undefined) parts.push(icon('chevronDown', 13))
      modelNode.replaceChildren(...parts)
      modelNode.title = config.onModelClick === undefined
        ? `本会话模型：${state.model.label}（创建后不可修改）`
        : `切换模型${state.model.hint === undefined ? '' : ` · ${state.model.hint}`}`
      modelNode.classList.remove('is-hidden')
    }
    usageView()

    const limit = Number(config.maxChars ?? 0)
    const over = limit > 0 && state.value.length > limit
    counter.textContent =
      state.value.length === 0
        ? ''
        : `${state.value.length} 字符 · 约 ${formatTokens(estimateTokens(state.value))} tokens${over ? ` · 超出上限 ${limit}` : ''}`
    counter.classList.toggle('is-warning', over)
    foot.classList.toggle('is-hidden', config.workspaceLabel === undefined && counter.textContent === '')

    if (flashTimer !== null) {
      clearTimeout(flashTimer)
      flashTimer = null
    }
    if (state.flash !== null) {
      flashTimer = setTimeout(() => {
        flashTimer = null
        state.flash = null
        update()
      }, 3200)
    }
  }

  form.addEventListener('dragover', (event) => {
    event.preventDefault()
    state.flash = '附件上传尚未接入控制面，无法接收拖拽文件'
    update()
  })

  function setValue(value) {
    state.value = value
    input.value = value
    resize()
    update()
  }

  function setModel(model) {
    state.model = model
    update()
  }

  function setUsage(usage) {
    state.usage = usage
    update()
  }

  function setPending(text) {
    state.pending = text ?? ''
    update()
  }

  function setCancelVisible(visible) {
    state.cancelVisible = visible === true
    update()
  }

  function setReason(reason) {
    state.fixedReason = reason ?? null
    update()
  }

  resize()
  update()

  return {
    element: form,
    input,
    getValue: () => state.value,
    setValue,
    setModel,
    setUsage,
    setPending,
    setCancelVisible,
    setReason,
    focus: () => input.focus(),
    refresh: update,
  }
}
