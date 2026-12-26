import { describeError } from '../core/errors.js'
import { badge, button, el, emptyState, errorBanner, field, spinner } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { menuDivider, menuLabel, openPopover } from '../ui/menu.js'

/**
 * 专家页（E4–E6）。
 *
 * 「专家广场」只返回已发布且授权的专家；「我的专家」包含本人草稿与已下架专家。
 * 使用专家即在服务端按发布快照创建会话（锁定版本），端侧不保存系统提示与授权名单。
 * 创建走「描述 → 生成配置 → 预览确认 → 保存草稿」，生成结果不落库、不自动发布。
 */
const FILTERS = [
  { key: 'all', label: '专家广场' },
  { key: 'mine', label: '我的专家' },
]

const STATUS_BADGES = {
  published: { label: '已发布', tone: 'ok' },
  draft: { label: '草稿', tone: 'warning' },
  offline: { label: '已下架', tone: 'muted' },
}

function statusBadge(status) {
  const meta = STATUS_BADGES[status] ?? { label: status, tone: 'neutral' }
  return badge(meta.label, meta.tone)
}

function splitList(text) {
  return String(text ?? '')
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

export function createExpertsView(ctx) {
  let filter = 'all'
  let category = ''
  let query = ''
  let status = 'loading'
  let items = []
  let categories = []
  let nextCursor = null
  let error = null
  let noticeText = ''
  let loadSeq = 0
  let wizard = null
  const busy = new Set()

  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜索专家名称与描述',
    attrs: { 'aria-label': '搜索专家' },
    onInput: (event) => {
      query = String(event.target.value ?? '').trim().toLowerCase()
      renderBody()
    },
  })
  const filterRow = el('div', { class: 'chips', attrs: { role: 'tablist', 'aria-label': '专家筛选' } })
  const categoryRow = el('div', { class: 'chips', attrs: { role: 'tablist', 'aria-label': '领域筛选' } })
  const notice = el('div', { class: 'connector-notice' })
  const grid = el('div', { class: 'card-grid' })
  const moreRow = el('div', { class: 'expert-more' })
  const createButton = button('创建专家', () => openWizard(null), { class: 'btn btn-primary btn-sm' })

  const root = el('section', { class: 'page' }, [
    el('div', { class: 'page-inner' }, [
      el('header', { class: 'page-head' }, [
        el('div', { class: 'page-title-row' }, [el('h1', {}, '专家'), badge('Agent', 'neutral')]),
        el('p', { class: 'page-desc' }, '按业务领域沉淀的专家助手，熟悉固定流程与工具，可直接开始对话'),
      ]),
      el('div', { class: 'page-toolbar' }, [
        el('span', { class: 'search-box' }, [icon('search', 15), searchInput]),
        filterRow,
        createButton,
        button('刷新', () => void load(), { class: 'btn btn-quiet btn-sm' }),
      ]),
      categoryRow,
      notice,
      grid,
      moreRow,
      el('p', { class: 'page-foot' }, '专家由创建人维护、管理员发布；会话创建时锁定发布版本，升级与下架不影响已有会话。'),
    ]),
  ])

  function writable() {
    return ctx.meta?.readOnly !== true && ctx.member?.role !== 'viewer'
  }

  function renderFilters() {
    filterRow.replaceChildren(
      ...FILTERS.map((item) =>
        el(
          'button',
          {
            type: 'button',
            class: `chip${item.key === filter ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(item.key === filter) },
            onClick: () => {
              if (filter === item.key) return
              filter = item.key
              category = ''
              status = 'loading'
              items = []
              nextCursor = null
              renderFilters()
              renderCategories()
              renderBody()
              void load()
            },
          },
          item.label,
        ),
      ),
    )
    createButton.disabled = !writable()
    createButton.classList.toggle('is-hidden', !writable())
  }

  function renderCategories() {
    categoryRow.replaceChildren()
    if (filter === 'mine' || categories.length === 0) {
      categoryRow.classList.add('is-hidden')
      return
    }
    categoryRow.classList.remove('is-hidden')
    const entries = [{ value: '', label: '全部领域' }].concat(categories.map((item) => ({ value: item, label: item })))
    categoryRow.append(
      ...entries.map((entry) =>
        el(
          'button',
          {
            type: 'button',
            class: `chip${entry.value === category ? ' is-active' : ''}`,
            attrs: { role: 'tab', 'aria-selected': String(entry.value === category) },
            onClick: () => {
              if (category === entry.value) return
              category = entry.value
              status = 'loading'
              items = []
              nextCursor = null
              renderCategories()
              renderBody()
              void load()
            },
          },
          entry.label,
        ),
      ),
    )
  }

  function renderNotice() {
    notice.replaceChildren()
    if (error !== null) {
      notice.append(errorBanner(error, [button('重试', () => void load(), { class: 'btn btn-quiet btn-sm' })]))
      return
    }
    if (ctx.meta?.readOnly === true) {
      notice.append(
        el('div', { class: 'banner banner-warning', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [
            el('strong', {}, '服务端只读维护中'),
            el('span', {}, '专家目录可查看，创建与使用暂不可用。'),
          ]),
        ]),
      )
      return
    }
    if (noticeText.length > 0) {
      notice.append(
        el('div', { class: 'banner banner-info', attrs: { role: 'status' } }, [
          el('div', { class: 'banner-text' }, [el('span', {}, noticeText)]),
        ]),
      )
    }
  }

  function visibleItems() {
    if (query.length === 0) return items
    return items.filter((item) => {
      const haystack = `${item.displayName} ${item.name} ${item.description} ${item.whenToUse} ${(item.tags ?? []).join(' ')}`
      return haystack.toLowerCase().includes(query)
    })
  }

  function renderBody() {
    grid.replaceChildren()
    moreRow.replaceChildren()
    if (status === 'loading') {
      grid.append(spinner('正在加载专家…'))
      return
    }
    const rows = visibleItems()
    if (rows.length === 0) {
      grid.append(
        emptyState(
          query.length > 0 ? '没有匹配的专家' : filter === 'mine' ? '还没有创建专家' : '暂无可用专家',
          query.length > 0
            ? '换一个关键词，或清理搜索条件。'
            : filter === 'mine'
              ? '通过「创建专家」描述你的需求，生成配置并确认后保存为草稿。'
              : '管理员发布并授权后，这里会出现可用专家。',
          filter === 'mine' && writable() ? button('创建专家', () => openWizard(null), { class: 'btn btn-primary btn-sm' }) : null,
        ),
      )
      return
    }
    for (const item of rows) grid.append(expertCard(item))
    if (nextCursor !== null) {
      moreRow.append(button('加载更多', () => void load(true), { class: 'btn btn-quiet btn-sm' }))
    }
  }

  function expertCard(item) {
    const isBusy = busy.has(item.id)
    const tags = Array.isArray(item.tags) ? item.tags : []
    const parts = [`${item.modelDisplayName || item.modelId} · 使用 ${item.sessionCount} 次`]
    if ((item.skills ?? []).length > 0) parts.push(`技能 ${item.skills.length}`)
    if ((item.tools ?? []).length > 0) parts.push(`工具 ${item.tools.length}`)
    if ((item.knowledge ?? []).length > 0) parts.push(`知识库 ${item.knowledge.length}`)
    return el('article', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('span', { class: 'card-icon' }, icon('cap', 17)),
        el('span', { class: 'card-title' }, item.displayName),
        item.mine || filter === 'mine' ? statusBadge(item.status) : null,
      ]),
      el('p', { class: 'card-desc' }, item.description || '暂无说明'),
      el('p', { class: 'muted small' }, [item.category, ' · ', parts.join(' · ')]),
      tags.length === 0 ? null : el('p', { class: 'mono small' }, tags.join(' · ')),
      el('div', { class: 'card-foot' }, [
        button('详情', (event) => void showDetail(item, event.currentTarget), { class: 'btn btn-quiet btn-sm' }),
        el('span', {}, [
          item.canEdit
            ? button('编辑', () => openWizard(item), { class: 'btn btn-quiet btn-sm', disabled: !writable() })
            : null,
          item.canUse
            ? button(
                isBusy ? '创建中…' : '使用该专家',
                () => void useExpert(item),
                {
                  class: 'btn btn-primary btn-sm',
                  disabled: isBusy || !writable(),
                  attrs: { 'aria-label': `使用专家 ${item.displayName}` },
                },
              )
            : null,
        ]),
      ]),
    ])
  }

  async function useExpert(item) {
    if (busy.has(item.id)) return
    busy.add(item.id)
    error = null
    noticeText = ''
    renderNotice()
    renderBody()
    try {
      const summary = await ctx.api.createSession({ expertId: item.id })
      ctx.models?.markUsed?.(item.modelId)
      ctx.selectedModelId = item.modelId
      ctx.sessions?.invalidate(false)
      ctx.navigate({ name: 'detail', sessionId: summary.id })
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    } finally {
      busy.delete(item.id)
      renderBody()
    }
  }

  async function showDetail(item, anchor) {
    try {
      const payload = await ctx.api.expert(item.id)
      const detail = payload?.expert ?? item
      const versions = Array.isArray(payload?.versions) ? payload.versions : []
      const starters = Array.isArray(detail.starters) ? detail.starters : []
      const skills = Array.isArray(detail.skills) ? detail.skills : []
      const knowledge = Array.isArray(detail.knowledge) ? detail.knowledge : []
      openPopover(
        anchor,
        el('div', { class: 'menu' }, [
          menuLabel(`${detail.displayName} · v${detail.version}`),
          el('p', { class: 'menu-note' }, detail.whenToUse || detail.description || '暂无用途说明'),
          el('p', { class: 'menu-note' }, `模型 ${detail.modelDisplayName} · 分类 ${detail.category}`),
          skills.length === 0 ? null : el('p', { class: 'menu-note' }, `技能：${skills.map((entry) => entry.displayName).join('、')}`),
          knowledge.length === 0
            ? null
            : el('p', { class: 'menu-note' }, `知识库：${knowledge.map((entry) => entry.displayName).join('、')}`),
          starters.length === 0 ? null : menuDivider(),
          starters.length === 0 ? null : menuLabel('开场提问'),
          ...starters.map((text) => el('p', { class: 'menu-note' }, text)),
          payload?.systemPrompt ? menuDivider() : null,
          payload?.systemPrompt ? menuLabel('系统提示（仅本人可见）') : null,
          payload?.systemPrompt ? el('p', { class: 'menu-note mono' }, payload.systemPrompt) : null,
          menuDivider(),
          menuLabel('版本历史'),
          ...(versions.length === 0
            ? [el('p', { class: 'menu-note' }, '尚未发布')]
            : versions.map((version) =>
                el(
                  'p',
                  { class: 'menu-note mono' },
                  `v${version.version}${version.current ? ' · 当前' : ''} · ${version.message ?? ''}`,
                ),
              )),
        ]),
      )
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    }
  }

  // ── 创建 / 编辑向导 ──────────────────────────────────────────────────

  function closeWizard() {
    if (wizard === null) return
    wizard.mask.remove()
    document.removeEventListener('keydown', wizard.onKey, true)
    wizard = null
  }

  function openWizard(item) {
    if (wizard !== null || !writable()) return
    const mask = el('div', { class: 'modal-mask' })
    const modal = el('div', {
      class: 'expert-modal',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': item === null ? '创建专家' : '编辑专家草稿' },
    })
    mask.append(modal)
    const state = {
      mask,
      modal,
      step: 'describe',
      source: item,
      draft: null,
      description: '',
      modelId: '',
      busy: false,
      error: null,
      onKey: (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          closeWizard()
        }
      },
    }
    wizard = state
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask) closeWizard()
    })
    document.addEventListener('keydown', state.onKey, true)
    document.body.append(mask)
    if (item === null) {
      renderWizard()
      void ensureModels().then(() => {
        if (wizard === state && state.step === 'describe') renderWizard()
      })
      return
    }
    state.busy = true
    renderWizard()
    void loadForEdit(item)
  }

  async function loadForEdit(item) {
    try {
      const payload = await ctx.api.expert(item.id)
      const detail = payload?.expert ?? item
      if (wizard === null || wizard.source?.id !== item.id) return
      wizard.draft = {
        name: detail.name,
        displayName: detail.displayName,
        description: detail.description,
        whenToUse: detail.whenToUse,
        category: detail.category,
        tags: [...(detail.tags ?? [])],
        systemPrompt: payload?.systemPrompt ?? '',
        starters: [...(detail.starters ?? [])],
        greeting: detail.greeting ?? '',
        modelId: detail.modelId,
        tools: [...(detail.tools ?? [])],
        skills: (detail.skills ?? []).map((entry) => entry.id),
        knowledge: (detail.knowledge ?? []).map((entry) => entry.id),
      }
      wizard.step = 'preview'
    } catch (failure) {
      if (wizard === null) return
      wizard.error = describeError(failure)
    }
    if (wizard !== null) {
      wizard.busy = false
      renderWizard()
    }
  }

  function modelOptions() {
    const models = (ctx.models?.snapshot?.().items ?? []).map((model) => ({
      value: model.id,
      label: model.displayName ?? model.id,
    }))
    if (models.length > 0 && !models.some((model) => model.value === wizard.modelId)) {
      wizard.modelId = models[0].value
    }
    return models
  }

  /** 与首页、技能页一致：目录为空时补一次刷新，失败退回当前快照。 */
  async function ensureModels() {
    if ((ctx.models?.snapshot?.().items ?? []).length > 0) return
    try {
      await ctx.models?.refresh?.()
    } catch {
      // 目录不可用时保持空快照，由向导给出提示。
    }
  }

  function renderWizard() {
    if (wizard === null) return
    const state = wizard
    // replaceChildren 会把 null 渲染成文本「null」，先过滤再提交。
    state.modal.replaceChildren(
      ...[
        el('div', { class: 'expert-modal-head' }, [
          el('div', {}, [
            el('h2', {}, state.source === null ? '创建专家' : '编辑专家草稿'),
            el('p', { class: 'muted small' }, '生成结果只在这里预览；保存后是草稿，需管理员发布才会进入广场。'),
          ]),
          button('关闭', () => closeWizard(), { class: 'btn btn-quiet btn-sm', attrs: { 'aria-label': '关闭' } }),
        ]),
        state.error === null ? null : errorBanner(state.error),
        state.busy ? spinner(state.step === 'describe' ? '正在生成配置…' : '正在加载…') : null,
        state.busy ? null : state.step === 'describe' ? describeStep(state) : previewStep(state),
      ].filter((node) => node !== null),
    )
  }

  function describeStep(state) {
    const textarea = el('textarea', {
      class: 'input expert-textarea',
      rows: 5,
      value: state.description,
      placeholder: '例如：帮我做一个治安态势研判专家，先给结论再列依据，最后给处置建议',
      attrs: { 'aria-label': '专家需求描述' },
    })
    const models = modelOptions()
    const modelsStatus = ctx.models?.snapshot?.().status ?? 'idle'
    const modelsPending =
      models.length === 0 && (modelsStatus === 'idle' || modelsStatus === 'loading' || modelsStatus === 'refreshing')
    const modelSelect =
      models.length > 0
        ? el(
            'select',
            { class: 'input', attrs: { 'aria-label': '绑定模型' } },
            models.map((model) =>
              el('option', { value: model.value, selected: model.value === state.modelId }, model.label),
            ),
          )
        : el(
            'p',
            { class: 'muted small' },
            modelsPending ? '正在加载模型目录…' : '还没有可用模型，请联系管理员开通后再创建专家。',
          )
    return el('div', { class: 'expert-modal-body' }, [
      el('div', { class: 'expert-form' }, [
        field('需求描述', textarea, '至少 5 个字；描述职责、输出结构与禁止事项会更准确。'),
        models.length === 0 ? modelSelect : field('绑定模型', modelSelect, '专家创建后以该模型运行；会话创建时锁定版本。'),
      ]),
      el('div', { class: 'expert-modal-foot' }, [
        button('取消', () => closeWizard(), { class: 'btn' }),
        button(
          '生成配置',
          () => {
            state.description = textarea.value.trim()
            if (models.length > 0) state.modelId = modelSelect.value
            void generateDraft(state)
          },
          { class: 'btn btn-primary', disabled: models.length === 0 },
        ),
      ]),
    ])
  }

  async function generateDraft(state) {
    if (state.description.length < 5) {
      state.error = describeError(new Error('请至少描述 5 个字的需求'))
      renderWizard()
      return
    }
    state.busy = true
    state.error = null
    renderWizard()
    try {
      const payload = await ctx.api.generateExpertDraft({
        description: state.description,
        ...(state.modelId.length === 0 ? {} : { modelId: state.modelId }),
      })
      if (wizard !== state) return
      state.draft = payload?.draft ?? null
      state.step = 'preview'
    } catch (failure) {
      if (wizard !== state) return
      state.error = describeError(failure)
    }
    if (wizard !== state) return
    state.busy = false
    renderWizard()
  }

  function previewStep(state) {
    const draft = state.draft ?? {}
    const input = (name, value, attrs = {}) =>
      el('input', { class: 'input', value: value ?? '', attrs: { 'aria-label': name, ...attrs } })
    const displayName = input('名称', draft.displayName)
    const category = input('领域', draft.category)
    const description = input('一句话说明', draft.description)
    const whenToUse = input('何时使用', draft.whenToUse)
    const tags = input('标签（逗号分隔）', (draft.tags ?? []).join('，'))
    const systemPrompt = el('textarea', {
      class: 'input expert-textarea',
      rows: 6,
      value: draft.systemPrompt ?? '',
      attrs: { 'aria-label': '系统提示' },
    })
    const starters = el('textarea', {
      class: 'input expert-textarea',
      rows: 3,
      value: (draft.starters ?? []).join('\n'),
      attrs: { 'aria-label': '开场提问（每行一条）' },
    })
    const greeting = input('问候语', draft.greeting)
    return el('div', { class: 'expert-modal-body' }, [
      el('div', { class: 'expert-form' }, [
        field('名称', displayName),
        field('领域', category, '用于广场筛选，如 治安管理 / 案件办理 / 公文文稿。'),
        field('一句话说明', description),
        field('何时使用', whenToUse),
        field('标签', tags, '逗号分隔，最多 5 个。'),
        field('系统提示', systemPrompt, '决定专家的职责、输出结构与禁止事项；仅本人与管理端可见。'),
        field('开场提问', starters, '每行一条，最多 3 条会显示在详情里。'),
        field('问候语', greeting),
        draft.tools !== undefined && draft.tools.length > 0
          ? el('p', { class: 'muted small' }, `绑定工具：${draft.tools.join('、')}`)
          : null,
        draft.skills !== undefined && draft.skills.length > 0
          ? el('p', { class: 'muted small' }, `绑定技能：${String(draft.skills.length)} 个`)
          : null,
      ]),
      el('div', { class: 'expert-modal-foot' }, [
        state.source === null
          ? button(
              '返回修改描述',
              () => {
                state.step = 'describe'
                state.error = null
                renderWizard()
              },
              { class: 'btn btn-quiet' },
            )
          : null,
        button('取消', () => closeWizard(), { class: 'btn' }),
        button(
          '保存草稿',
          () =>
            void saveDraft(state, {
              displayName: displayName.value.trim(),
              category: category.value.trim(),
              description: description.value.trim(),
              whenToUse: whenToUse.value.trim(),
              tags: splitList(tags.value),
              systemPrompt: systemPrompt.value.trim(),
              starters: splitList(starters.value),
              greeting: greeting.value.trim(),
            }),
          {
            class: 'btn btn-primary',
            attrs: { 'aria-label': '保存专家草稿' },
          },
        ),
      ]),
    ])
  }

  async function saveDraft(state, values) {
    if (values.displayName.length === 0) {
      state.error = describeError(new Error('专家名称不能为空'))
      renderWizard()
      return
    }
    if (values.systemPrompt.length === 0) {
      state.error = describeError(new Error('系统提示不能为空'))
      renderWizard()
      return
    }
    const draft = state.draft ?? {}
    const body = {
      displayName: values.displayName,
      category: values.category.length === 0 ? '通用' : values.category,
      description: values.description,
      whenToUse: values.whenToUse,
      tags: values.tags,
      greeting: values.greeting,
      config: {
        modelId: draft.modelId ?? state.modelId,
        systemPrompt: values.systemPrompt,
        tools: draft.tools ?? [],
        skills: draft.skills ?? [],
        knowledge: draft.knowledge ?? [],
        reasoningEffort: draft.reasoningEffort ?? null,
        greeting: values.greeting,
        starters: values.starters,
      },
    }
    state.busy = true
    state.error = null
    renderWizard()
    try {
      if (state.source === null) await ctx.api.createExpert(body)
      else await ctx.api.updateExpert(state.source.id, body)
      closeWizard()
      noticeText =
        state.source === null
          ? '已保存为草稿；管理员发布并授权后，其他成员才能在专家广场看到。'
          : '草稿已更新；发布后才会影响广场与会话创建。'
      filter = 'mine'
      category = ''
      status = 'loading'
      items = []
      nextCursor = null
      renderFilters()
      renderCategories()
      await load()
    } catch (failure) {
      state.busy = false
      state.error = describeError(failure)
      renderWizard()
    }
  }

  async function load(more = false) {
    const token = ++loadSeq
    if (!more) {
      status = items.length === 0 ? 'loading' : status
      renderBody()
    }
    renderNotice()
    try {
      const payload = await ctx.api.experts({
        filter,
        ...(category.length === 0 ? {} : { category }),
        limit: 20,
        ...(more && nextCursor !== null ? { cursor: nextCursor } : {}),
      })
      if (token !== loadSeq) return
      const page = Array.isArray(payload?.experts) ? payload.experts : []
      items = more ? [...items, ...page] : page
      categories = Array.isArray(payload?.categories) ? payload.categories : []
      nextCursor = typeof payload?.nextCursor === 'string' ? payload.nextCursor : null
      status = 'ready'
      error = null
    } catch (failure) {
      if (token !== loadSeq) return
      status = 'ready'
      error = describeError(failure)
    }
    renderCategories()
    renderNotice()
    renderBody()
  }

  return {
    element: root,
    mount() {
      renderFilters()
      renderCategories()
      void ensureModels()
      void load()
    },
    destroy() {
      loadSeq += 1
      closeWizard()
    },
  }
}
