import { estimateTokens, formatTokens } from '../core/format.js'
import { createAttachmentRail } from './attachment.js'
import { el } from './dom.js'
import { icon } from './icons.js'

const MAX_HEIGHT = 208

/** 文件选择提示：只列支持的扩展名，最终类型仍由服务端按魔数判定。 */
const DEFAULT_ACCEPT = [
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.log', '.yaml', '.yml', '.xml', '.html', '.svg',
  '.ts', '.js', '.py', '.sql', '.sh', '.css',
  '.docx', '.xlsx', '.pptx', '.zip', '.tar', '.tgz', '.gz',
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
].join(',')

/**
 * 输入区：首页与对话页共用。
 *
 * 只负责采集与展示，是否可提交完全由调用方给出（服务端仍是最终裁决者）；
 * 附件通过 `setUploads` 接入草稿控制器，未接入时回形针保持禁用并给出原因。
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
    permission: config.permission ?? null,
    workspace: {
      label: config.workspaceLabel ?? null,
      hint: config.workspaceHint ?? null,
    },
    uploads: null,
  }
  let flashTimer = null
  let permissionSignature = '\u0000'
  let railView = null
  let unsubscribeUploads = null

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
    onPaste: (event) => {
      if (!canAttach()) return
      const files = event.clipboardData?.files
      if (files === undefined || files === null || files.length === 0) return
      event.preventDefault()
      acceptFiles(files)
    },
  })

  const note = el('div', { class: 'composer-note is-hidden', attrs: { role: 'status' } })

  const fileInput = el('input', {
    type: 'file',
    multiple: true,
    class: 'sr-only',
    attrs: {
      tabindex: '-1',
      'aria-hidden': 'true',
      accept: config.accept ?? DEFAULT_ACCEPT,
    },
  })
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files ?? [])
    fileInput.value = ''
    if (files.length > 0) acceptFiles(files)
  })

  const attachButton = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn sm',
      disabled: true,
      title: '上传附件尚未接入控制面',
      attrs: { 'aria-label': '上传附件' },
      onClick: () => {
        if (!canAttach()) return
        fileInput.click()
      },
    },
    icon('paperclip', 15),
  )

  // 首页把「快捷问法」放在输入框内部顶端；未传入时保持对话页原样。
  const defaultTools = [
    iconButton('mic', '语音输入尚未接入控制面', '语音输入'),
    el('span', { class: 'bar-divider' }),
    toolChip('sparkles', '技能', '技能能力尚未接入，输入区暂不可选'),
  ]
  // 权限模式 chip：有服务端摘要时渲染真实模式，否则保持"未接入"的禁用态。
  const permissionNode = el('span', { class: 'composer-permission' })
  const tools = el('div', { class: 'composer-tools' }, [attachButton, ...(config.leadingTools ?? defaultTools), permissionNode])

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

  const workspaceChip =
    typeof config.onWorkspaceClick === 'function'
      ? el(
          'button',
          {
            type: 'button',
            class: 'workspace-chip as-button',
            onClick: () => config.onWorkspaceClick(workspaceChip),
          },
          [],
        )
      : el('span', { class: 'workspace-chip' }, [])

  const foot = el('div', { class: 'composer-foot' }, [workspaceChip, counter])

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
      fileInput,
    ],
  )

  function toolChip(iconName, label, title) {
    return el('span', { class: 'tool-chip is-disabled', title }, [icon(iconName, 14), el('span', {}, label)])
  }

  /**
   * 权限 chip：`permission` 由调用方按会话摘要注入。
   * `enforced === false` 时明确显示「未生效」，避免把"可选择"说成"已隔离"。
   */
  function permissionView() {
    const permission = state.permission
    const signature =
      permission === null
        ? 'none'
        : JSON.stringify([
            permission.mode,
            permission.label,
            permission.enforced,
            permission.disabled,
            permission.title,
            typeof permission.onClick === 'function',
          ])
    if (signature === permissionSignature) return
    permissionSignature = signature
    permissionNode.replaceChildren()
    if (permission === null) {
      permissionNode.append(toolChip('shield', '默认权限', '权限策略由服务端按成员角色决定，端侧不可调整'))
      return
    }
    const fullAccess = permission.mode === 'full-access'
    const clickable = typeof permission.onClick === 'function' && permission.disabled !== true
    const children = [
      icon(fullAccess ? 'alert' : 'shield', 14),
      el('span', { class: 'perm-chip-label' }, permission.label ?? (fullAccess ? '完全控制权限' : '默认权限')),
    ]
    if (permission.enforced === false) children.push(el('span', { class: 'perm-chip-note' }, '未生效'))
    if (clickable) children.push(icon('chevronDown', 13))
    const classes = `tool-chip perm-chip${fullAccess ? ' is-full' : ''}${clickable ? ' as-button' : ' is-disabled'}`
    const title =
      permission.title ??
      (clickable
        ? `当前会话权限：${permission.label ?? '默认权限'}，点击切换`
        : `当前会话权限：${permission.label ?? '默认权限'}，不可调整`)
    const node = clickable
      ? el(
          'button',
          {
            type: 'button',
            class: classes,
            title,
            attrs: { 'aria-label': `权限模式：${permission.label ?? '默认权限'}` },
            onClick: () => permission.onClick(permissionNode),
          },
          children,
        )
      : el('span', { class: classes, title }, children)
    permissionNode.append(node)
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

  function canAttach() {
    return state.uploads !== null || typeof config.onFiles === 'function'
  }

  /** 采集到的文件：有草稿控制器就进 rail，否则交给调用方（首页先建会话再上传）。 */
  function acceptFiles(files) {
    const list = Array.from(files ?? []).filter((file) => file !== null && typeof file === 'object')
    if (list.length === 0) return false
    if (state.uploads !== null) {
      const result = state.uploads.add(list)
      if (result.reason !== null) flash(result.reason)
      return result.accepted > 0
    }
    if (typeof config.onFiles === 'function') {
      void Promise.resolve(config.onFiles(list)).catch(() => undefined)
      return true
    }
    flash('附件上传尚未接入控制面')
    return false
  }

  function uploadGate() {
    if (state.uploads === null) return { disabled: false, reason: null }
    return state.uploads.gate()
  }

  function submit() {
    if (state.sending) return
    const text = state.value.trim()
    if (text.length === 0) return
    const gate = config.canSubmit?.() ?? { disabled: false, reason: null }
    if (gate.disabled === true) {
      flash(gate.reason ?? '当前不可提交')
      return
    }
    const uploads = uploadGate()
    if (uploads.disabled === true) {
      flash(uploads.reason ?? '附件尚未就绪')
      return
    }
    const uploadIds = state.uploads === null ? [] : state.uploads.readyIds()
    state.sending = true
    update()
    Promise.resolve(config.onSubmit?.(text, uploadIds))
      .then((accepted) => {
        if (accepted === false) return
        state.uploads?.clear()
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

  function workspaceView() {
    const label = state.workspace.label
    if (label === null || label.length === 0) {
      workspaceChip.classList.add('is-hidden')
      return
    }
    const title = state.workspace.hint ?? `当前工作区：${label}`
    workspaceChip.title = title
    workspaceChip.replaceChildren(icon('folder', 14), el('span', { class: 'workspace-chip-label' }, label))
    workspaceChip.classList.remove('is-hidden')
    if (config.onWorkspaceClick !== undefined) {
      workspaceChip.append(icon('chevronDown', 13))
      workspaceChip.setAttribute('aria-label', `工作区：${label}，点击切换`)
    }
  }

  function update() {
    const gate = config.canSubmit?.() ?? { disabled: false, reason: null }
    const uploads = uploadGate()
    const text = state.value.trim()
    const blocked = gate.disabled === true || uploads.disabled === true
    sendButton.disabled = blocked || text.length === 0 || state.sending
    cancelButton.classList.toggle('is-hidden', state.cancelVisible !== true)
    attachButton.disabled = !canAttach()
    attachButton.title = canAttach() ? '上传附件' : '附件上传尚未接入控制面'

    pendingNode.textContent = state.pending
    pendingNode.classList.toggle('is-hidden', state.pending.length === 0)

    const hasAttachments = state.uploads !== null && state.uploads.snapshot().length > 0
    const gateReason = uploads.disabled === true ? uploads.reason : gate.reason ?? null
    const reason = state.flash ?? state.fixedReason ?? (text.length > 0 || hasAttachments ? gateReason : null)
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
    permissionView()
    workspaceView()

    const limit = Number(config.maxChars ?? 0)
    const over = limit > 0 && state.value.length > limit
    counter.textContent =
      state.value.length === 0
        ? ''
        : `${state.value.length} 字符 · 约 ${formatTokens(estimateTokens(state.value))} tokens${over ? ` · 超出上限 ${limit}` : ''}`
    counter.classList.toggle('is-warning', over)
    foot.classList.toggle('is-hidden', state.workspace.label === null && counter.textContent === '')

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

  /** 草稿 rail 挂在输入框上方；重复设置先拆掉旧的订阅与节点。 */
  function setUploads(controller) {
    if (unsubscribeUploads !== null) {
      unsubscribeUploads()
      unsubscribeUploads = null
    }
    if (railView !== null) {
      railView.destroy()
      railView = null
    }
    state.uploads = controller ?? null
    if (state.uploads !== null) {
      railView = createAttachmentRail(state.uploads)
      form.insertBefore(railView.element, input)
      unsubscribeUploads = state.uploads.subscribe(() => {
        railView?.render()
        update()
      })
    }
    update()
  }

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

  function setPermission(permission) {
    state.permission = permission ?? null
    update()
  }

  function setWorkspace(label, hint) {
    state.workspace = { label: label ?? null, hint: hint ?? null }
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

  function flash(text) {
    state.flash = text
    update()
  }

  form.addEventListener('dragover', (event) => {
    if (!canAttach()) return
    if (event.dataTransfer?.types?.includes?.('Files') !== true) return
    event.preventDefault()
    form.classList.add('is-dragover')
  })
  form.addEventListener('dragleave', (event) => {
    if (event.target !== form && form.contains(event.relatedTarget)) return
    form.classList.remove('is-dragover')
  })
  form.addEventListener('drop', (event) => {
    form.classList.remove('is-dragover')
    if (!canAttach()) return
    const files = event.dataTransfer?.files
    if (files === undefined || files === null || files.length === 0) return
    event.preventDefault()
    acceptFiles(files)
  })

  resize()
  if (config.uploads !== undefined && config.uploads !== null) setUploads(config.uploads)
  update()

  return {
    element: form,
    input,
    getValue: () => state.value,
    setValue,
    setModel,
    setUsage,
    setPermission,
    setWorkspace,
    setUploads,
    setPending,
    setCancelVisible,
    setReason,
    acceptFiles,
    focus: () => input.focus(),
    refresh: update,
    destroy() {
      if (flashTimer !== null) clearTimeout(flashTimer)
      flashTimer = null
      if (unsubscribeUploads !== null) unsubscribeUploads()
      unsubscribeUploads = null
      if (railView !== null) railView.destroy()
      railView = null
    },
  }
}
