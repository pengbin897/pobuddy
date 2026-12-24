import { describeError, isModelError } from '../core/errors.js'
import { formatContext, formatTokens } from '../core/format.js'
import { groupModels } from '../core/models.js'
import { badge, button, clear, el, emptyState, errorBanner, field, infoBanner, spinner } from '../ui/dom.js'

export function createNewSessionView(ctx) {
  let selectedId = null
  let title = ''
  let creating = false
  let createError = null
  let unsubscribe = null

  const modelArea = el('div', { class: 'model-area' })
  const notice = el('div', { class: 'form-notice' })
  const titleInput = el('input', {
    type: 'text',
    class: 'input',
    maxlength: 60,
    placeholder: '可选：为会话起个标题',
    attrs: { 'aria-label': '会话标题' },
    onInput: (event) => {
      title = String(event.target.value ?? '')
    },
  })
  const startButton = button('开始', () => void create(), { class: 'btn btn-primary', disabled: true })

  const root = el('section', { class: 'view new-view' }, [
    el('header', { class: 'view-head' }, [
      el('div', {}, [
        el('h1', {}, '新建会话'),
        el('p', { class: 'muted' }, '候选集完全来自服务端；客户端不扩大候选，也不提交 provider 或密钥字段。'),
      ]),
      button('返回列表', () => ctx.navigate({ name: 'list', sessionId: null }), { class: 'btn btn-quiet' }),
    ]),
    el('div', { class: 'new-grid' }, [
      el('div', { class: 'panel' }, [
        el('h2', { class: 'section-title' }, '选择模型'),
        notice,
        modelArea,
      ]),
      el('aside', { class: 'panel new-side' }, [
        el('h2', { class: 'section-title' }, '会话设置'),
        field('标题（可选）', titleInput, '留空时由首条消息自动派生。'),
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, '工作目录'),
          el('span', { class: 'kv-value' }, ctx.meta.workspaceLabel ?? '测试工作区'),
        ]),
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, '执行位置'),
          el('span', { class: 'kv-value' }, '进程内（M1）'),
        ]),
        el('div', { class: 'kv' }, [
          el('span', { class: 'kv-key' }, '工具'),
          el('span', { class: 'kv-value' }, '本版本不启用工具执行'),
        ]),
        el('p', { class: 'muted small' }, '创建会话不自动重试，避免重复会话；模型在创建后不可修改。'),
        startButton,
      ]),
    ]),
  ])

  function selectedModel(snapshot) {
    const items = Array.isArray(snapshot.items) ? snapshot.items : []
    return items.find((item) => item.id === selectedId) ?? null
  }

  function syncStart(snapshot) {
    const model = selectedModel(snapshot)
    startButton.disabled = creating || model === null
    startButton.textContent = creating ? '创建中…' : '开始会话'
  }

  function selectModel(id, snapshot) {
    selectedId = id
    for (const node of modelArea.querySelectorAll('.model-card')) {
      node.classList.toggle('is-selected', node.dataset.modelId === id)
    }
    syncStart(snapshot)
  }

  function renderModelCard(model, snapshot) {
    const input = el('input', {
      type: 'radio',
      name: 'client-model',
      value: model.id,
      checked: model.id === selectedId,
      onChange: () => selectModel(model.id, snapshot),
    })
    return el(
      'label',
      {
        class: `model-card${model.id === selectedId ? ' is-selected' : ''}`,
        dataset: { modelId: model.id },
      },
      [
        input,
        el('span', { class: 'model-head' }, [
          el('span', { class: 'model-name' }, model.displayName ?? model.id),
          el('span', { class: 'mono model-id' }, model.id),
        ]),
        el('span', { class: 'model-tags' }, [
          badge(`上下文 ${formatContext(model.contextWindow)}`, 'neutral'),
          badge(`单次最多输出 ${formatTokens(model.maxOutputTokens)}`, 'neutral'),
          badge(model.supportsTools === true ? '支持工具调用' : '不支持工具调用', model.supportsTools === true ? 'ok' : 'warning'),
          model.supportsReasoning === true ? badge('支持推理', 'neutral') : null,
        ]),
      ],
    )
  }

  function renderModels() {
    const snapshot = ctx.models.snapshot()
    clear(modelArea)
    clear(notice)

    if (snapshot.status === 'loading' && snapshot.items.length === 0) {
      modelArea.append(spinner('加载模型目录…'))
      syncStart(snapshot)
      return
    }
    if (snapshot.status === 'error' && snapshot.items.length === 0) {
      modelArea.append(
        errorBanner(describeError(snapshot.error), [
          button('重试', () => void ctx.models.refresh({ force: true }).catch(() => undefined), { class: 'btn' }),
        ]),
      )
      syncStart(snapshot)
      return
    }
    if (snapshot.status === 'empty') {
      modelArea.append(
        emptyState(
          '暂无可用模型，请联系管理员授权',
          '成功响应但候选集为空；不是加载失败。',
          button('刷新', () => void ctx.models.refresh({ force: true }).catch(() => undefined), { class: 'btn' }),
        ),
      )
      syncStart(snapshot)
      return
    }
    if (snapshot.stale) {
      notice.append(infoBanner('模型列表可能过期：最近一次刷新失败。提交仍由服务端裁决。', 'warning'))
    }

    if (selectedId === null || !snapshot.items.some((item) => item.id === selectedId)) {
      selectedId = ctx.models.pickDefault()?.id ?? null
    }

    for (const group of groupModels(snapshot.items)) {
      const section = el('section', { class: 'model-group' }, [el('h3', { class: 'group-title' }, group.provider)])
      for (const model of group.models) section.append(renderModelCard(model, snapshot))
      modelArea.append(section)
    }
    syncStart(snapshot)
  }

  async function create() {
    if (creating) return
    const snapshot = ctx.models.snapshot()
    const model = selectedModel(snapshot)
    if (model === null) return
    creating = true
    createError = null
    clear(notice)
    syncStart(snapshot)
    try {
      const trimmed = title.trim()
      const summary = await ctx.api.createSession({
        model: model.id,
        ...(trimmed.length === 0 ? {} : { title: trimmed }),
      })
      ctx.models.markUsed(model.id)
      ctx.sessions.invalidate(false)
      ctx.navigate({ name: 'detail', sessionId: summary.id })
    } catch (error) {
      const described = describeError(error)
      createError = described
      clear(notice)
      notice.append(
        errorBanner(described, [
          isModelError(described.code)
            ? button('刷新模型列表', () => void ctx.models.refresh({ force: true }).catch(() => undefined), { class: 'btn' })
            : null,
          button('新建会话', () => ctx.navigate({ name: 'new', sessionId: null }), { class: 'btn btn-quiet' }),
        ].filter((item) => item !== null)),
      )
      if (isModelError(described.code)) void ctx.models.refresh({ force: true }).catch(() => undefined)
    } finally {
      creating = false
      syncStart(ctx.models.snapshot())
    }
  }

  return {
    element: root,
    mount() {
      unsubscribe = ctx.models.subscribe(() => renderModels())
      renderModels()
      void ctx.models.refresh().catch(() => undefined)
    },
    destroy() {
      if (unsubscribe !== null) unsubscribe()
      unsubscribe = null
    },
  }
}
