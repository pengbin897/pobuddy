import { describeError } from '../core/errors.js'
import { badge, button, el, emptyState, errorBanner, spinner } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { closePopover, menuDivider, menuItem, menuLabel, openPopover } from '../ui/menu.js'

/**
 * 技能页（S4/S5）。
 *
 * 只展示服务端授权范围内、已发布的资源；挂载以会话为单位，默认锁定版本。
 * 端侧不落任何内容引用与签名细节，升级提示只来自服务端 `upgradeAvailable`。
 */
const FILTERS = [
  { key: 'all', label: '技能市场' },
  { key: 'mounted', label: '我的技能' },
]

const KIND_LABELS = { skill: '技能', knowledge: '知识库', prompt: '提示词' }

export function createSkillsView(ctx) {
  let filter = 'all'
  let status = 'loading'
  let items = []
  let error = null
  let query = ''
  let loadSeq = 0
  const busy = new Set()

  const searchInput = el('input', {
    type: 'search',
    class: 'search-input',
    placeholder: '搜索技能名称与描述',
    attrs: { 'aria-label': '搜索技能' },
    onInput: (event) => {
      query = String(event.target.value ?? '').trim().toLowerCase()
      renderBody()
    },
  })
  const filterRow = el('div', { class: 'chips', attrs: { role: 'tablist', 'aria-label': '技能筛选' } })
  const notice = el('div', { class: 'connector-notice' })
  const grid = el('div', { class: 'card-grid' })
  const refreshButton = button('刷新', () => void load(), { class: 'btn btn-quiet btn-sm' })

  const root = el('section', { class: 'page' }, [
    el('div', { class: 'page-inner' }, [
      el('header', { class: 'page-head' }, [
        el('div', { class: 'page-title-row' }, [el('h1', {}, '技能'), badge('SKILLS', 'neutral')]),
        el('p', { class: 'page-desc' }, '把固定方法沉淀为技能；挂载到会话后，模型会先加载完整步骤再动手'),
      ]),
      el('div', { class: 'page-toolbar' }, [
        el('span', { class: 'search-box' }, [icon('search', 15), searchInput]),
        filterRow,
        refreshButton,
      ]),
      notice,
      grid,
      el('p', { class: 'page-foot' }, '技能由管理员发布并授权；挂载默认锁定版本，升级需在管理端确认影响面。'),
    ]),
  ])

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
              status = 'loading'
              items = []
              renderFilters()
              renderBody()
              void load()
            },
          },
          item.label,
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
            el('span', {}, '技能列表可查看，挂载与卸载暂不可用。'),
          ]),
        ]),
      )
    }
  }

  function visibleItems() {
    if (query.length === 0) return items
    return items.filter((item) => {
      const haystack = `${item.name} ${item.displayName ?? ''} ${item.description ?? ''} ${(item.tags ?? []).join(' ')}`
      return haystack.toLowerCase().includes(query)
    })
  }

  function renderBody() {
    grid.replaceChildren()
    if (status === 'loading') {
      grid.append(spinner('正在加载技能…'))
      return
    }
    const rows = visibleItems()
    if (rows.length === 0) {
      grid.append(
        emptyState(
          query.length > 0 ? '没有匹配的技能' : filter === 'mounted' ? '还没有挂载技能' : '暂无可用技能',
          query.length > 0
            ? '换一个关键词，或清理搜索条件。'
            : '管理员发布并授权后，这里会出现可用技能；挂载后模型才能加载。',
        ),
      )
      return
    }
    for (const item of rows) grid.append(skillCard(item))
  }

  function skillCard(item) {
    const isBusy = busy.has(item.id)
    const tone = item.upgradeAvailable ? 'warning' : item.mounted ? 'ok' : 'neutral'
    const stateLabel = item.upgradeAvailable ? '有新版本' : item.mounted ? '已挂载' : '未挂载'
    return el('article', { class: 'card' }, [
      el('div', { class: 'card-head' }, [
        el('span', { class: 'card-icon' }, icon(item.kind === 'skill' ? 'sparkles' : 'folder', 17)),
        el('span', { class: 'card-title' }, item.displayName ?? item.name),
        badge(stateLabel, tone),
      ]),
      el('p', { class: 'card-desc' }, item.description || '暂无说明'),
      el('p', { class: 'muted small' }, [
        `${KIND_LABELS[item.kind] ?? item.kind} · v${item.version}`,
        item.category === null || item.category === undefined ? '' : ` · ${item.category}`,
        item.mounted ? ` · 已挂载 v${item.mountedVersion ?? item.version}` : '',
        ` · 加载 ${item.loadCount ?? 0} 次`,
      ]),
      (item.tags ?? []).length === 0
        ? null
        : el('p', { class: 'mono small' }, (item.tags ?? []).join(' · ')),
      el('div', { class: 'card-foot' }, [
        button('详情', (event) => void showDetail(item, event.currentTarget), { class: 'btn btn-quiet btn-sm' }),
        item.mounted
          ? button(isBusy ? '处理中…' : '卸载', (event) => void handleUnmount(item, event.currentTarget), {
              class: 'btn btn-quiet btn-sm',
              disabled: isBusy || ctx.meta?.readOnly === true || ctx.member?.role === 'viewer',
            })
          : button(isBusy ? '处理中…' : '挂载', (event) => void chooseSession(item, event.currentTarget), {
              class: 'btn btn-sm',
              disabled: isBusy || ctx.meta?.readOnly === true || ctx.member?.role === 'viewer',
            }),
      ]),
    ])
  }

  async function chooseSession(item, anchor) {
    try {
      const payload = await ctx.api.listSessions({ limit: 20 })
      const sessions = (Array.isArray(payload?.sessions) ? payload.sessions : []).filter(
        (session) => session.status !== 'archived',
      )
      if (sessions.length === 0) {
        openPopover(anchor, el('div', { class: 'menu' }, [menuLabel('还没有可用会话'), menuItem('先去新建会话', () => ctx.navigate({ name: 'home', sessionId: null }))]))
        return
      }
      openPopover(
        anchor,
        el('div', { class: 'menu' }, [
          menuLabel('挂载到会话（锁定当前版本）'),
          ...sessions.map((session) =>
            menuItem(session.title || '未命名会话', () => {
              closePopover()
              void mountTo(item, session.id)
            }),
          ),
          menuDivider(),
          menuItem('挂载到新会话', () => {
            closePopover()
            void mountViaNewSession(item)
          }),
        ]),
      )
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    }
  }

  /** 与首页一致：本次运行上次选中的模型优先，其次服务端默认，最后第一项。 */
  async function pickModel() {
    if ((ctx.models?.snapshot?.().items ?? []).length === 0) {
      try {
        await ctx.models?.refresh?.()
      } catch {
        // 目录刷新失败时退回当前快照，下面的空值分支会给出提示。
      }
    }
    const items = ctx.models?.snapshot?.().items ?? []
    return items.find((entry) => entry.id === ctx.selectedModelId) ?? ctx.models?.pickDefault?.() ?? null
  }

  async function mountViaNewSession(item) {
    try {
      const model = await pickModel()
      if (model === null) {
        error = describeError(new Error('还没有可用模型，无法新建会话'))
        renderNotice()
        return
      }
      busy.add(item.id)
      renderBody()
      const summary = await ctx.api.createSession({ model: model.id, skills: [item.id] })
      ctx.models?.markUsed?.(model.id)
      ctx.selectedModelId = model.id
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

  async function mountTo(item, sessionId) {
    busy.add(item.id)
    error = null
    renderNotice()
    renderBody()
    try {
      await ctx.api.mountResource(item.id, { sessionId })
      ctx.sessions?.invalidate(false)
      await load()
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    } finally {
      busy.delete(item.id)
      renderBody()
    }
  }

  async function handleUnmount(item, anchor) {
    try {
      const payload = await ctx.api.listSessions({ limit: 20 })
      const sessions = (Array.isArray(payload?.sessions) ? payload.sessions : []).filter(
        (session) => session.status !== 'archived' && (session.resources ?? []).some((ref) => ref.resourceId === item.id),
      )
      if (sessions.length === 0) {
        error = describeError(new Error('没有找到挂载了该技能的会话'))
        renderNotice()
        return
      }
      if (sessions.length === 1) {
        await unmountFrom(item, sessions[0].id)
        return
      }
      openPopover(
        anchor,
        el('div', { class: 'menu' }, [
          menuLabel('从哪个会话卸载'),
          ...sessions.map((session) =>
            menuItem(session.title || '未命名会话', () => {
              closePopover()
              void unmountFrom(item, session.id)
            }),
          ),
        ]),
      )
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    }
  }

  async function unmountFrom(item, sessionId) {
    busy.add(item.id)
    error = null
    renderNotice()
    renderBody()
    try {
      await ctx.api.unmountResource(item.id, { sessionId })
      ctx.sessions?.invalidate(false)
      await load()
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
      const payload = await ctx.api.resource(item.id)
      const detail = payload?.resource ?? item
      const versions = Array.isArray(detail.versions) ? detail.versions : []
      const files = Array.isArray(detail.files) ? detail.files : []
      openPopover(
        anchor,
        el('div', { class: 'menu' }, [
          menuLabel(`${detail.displayName ?? detail.name} · v${detail.version}`),
          el('p', { class: 'menu-note' }, detail.whenToUse || detail.description || '暂无用途说明'),
          menuDivider(),
          menuLabel('版本历史'),
          ...(versions.length === 0
            ? [el('p', { class: 'menu-note' }, '暂无版本')]
            : versions.map((version) =>
                el('p', { class: 'menu-note mono' }, `v${version.version} · ${version.message ?? ''}`),
              )),
          menuDivider(),
          menuLabel('包含文件'),
          ...(files.length === 0
            ? [el('p', { class: 'menu-note' }, '仅正文')]
            : files.map((file) => el('p', { class: 'menu-note mono' }, `${file.path} (${file.size} B)`))),
        ]),
      )
    } catch (failure) {
      error = describeError(failure)
      renderNotice()
    }
  }

  async function load() {
    const token = ++loadSeq
    status = items.length === 0 ? 'loading' : status
    renderBody()
    renderNotice()
    try {
      const payload = await ctx.api.resources({ filter })
      if (token !== loadSeq) return
      items = Array.isArray(payload?.resources) ? payload.resources.filter((entry) => entry.kind === 'skill') : []
      status = 'ready'
      error = null
    } catch (failure) {
      if (token !== loadSeq) return
      status = 'ready'
      error = describeError(failure)
    }
    renderNotice()
    renderBody()
  }

  return {
    element: root,
    mount() {
      renderFilters()
      void load()
    },
    destroy() {
      loadSeq += 1
    },
  }
}
