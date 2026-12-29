import { describeError } from '../core/errors.js'
import { button, el, emptyState, errorBanner, spinner } from '../ui/dom.js'
import { icon } from '../ui/icons.js'
import { closePopover, menuDivider, menuItem, menuLabel, openPopover } from '../ui/menu.js'
import { marketCard, openDetail, pageHead, segmented } from '../ui/market.js'

/**
 * 技能页（S4/S5）。
 *
 * 只展示服务端授权范围内、已发布的资源；挂载以会话为单位，默认锁定版本。
 * 端侧不落任何内容引用与签名细节，升级提示只来自服务端 `upgradeAvailable`。
 * 版式与专家 / 连接器页共用市场卡片；embedded 模式下由插件页内嵌，不再重复页面头。
 */
const FILTERS = [
  { key: 'all', label: '技能市场' },
  { key: 'mounted', label: '我的技能' },
]

const KIND_LABELS = { skill: '技能', knowledge: '知识库', prompt: '提示词' }

export function createSkillsView(ctx, options = {}) {
  const embedded = options.embedded === true
  const externalSearch = options.search
  let filter = 'all'
  let status = 'loading'
  let items = []
  let error = null
  let query = ''
  let loadSeq = 0
  let detail = null
  let unsubscribeSearch = null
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
  const filterSlot = el('div', { class: 'mk-toolbar-slot' })
  const notice = el('div', { class: 'page-notice' })
  const grid = el('div', { class: 'mk-grid' })
  const refreshButton = button('刷新', () => void load(), { class: 'btn btn-quiet btn-sm' })

  const root = el('section', { class: embedded ? 'mk-page is-embedded' : 'mk-page' }, [
    el('div', { class: 'mk-inner' }, [
      embedded
        ? null
        : pageHead('把固定方法沉淀为技能；挂载到会话后，模型会先加载完整步骤再动手'),
      el('div', { class: 'mk-toolbar' }, [
        filterSlot,
        el('div', { class: 'mk-toolbar-end' }, [
          embedded ? null : el('span', { class: 'search-box' }, [icon('search', 15), searchInput]),
          refreshButton,
        ]),
      ]),
      notice,
      grid,
      embedded
        ? null
        : el('p', { class: 'page-foot' }, '技能由管理员发布并授权；挂载默认锁定版本，升级需在管理端确认影响面。'),
    ]),
  ])

  function renderFilters() {
    filterSlot.replaceChildren(
      segmented(FILTERS, filter, (key) => {
        if (filter === key) return
        filter = key
        status = 'loading'
        items = []
        renderFilters()
        renderBody()
        void load()
      }, '技能筛选'),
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

  function activeQuery() {
    return externalSearch === undefined ? query : externalSearch.getQuery()
  }

  function visibleItems() {
    const needle = activeQuery()
    if (needle.length === 0) return items
    return items.filter((item) => {
      const haystack = `${item.name} ${item.displayName ?? ''} ${item.description ?? ''} ${(item.tags ?? []).join(' ')}`
      return haystack.toLowerCase().includes(needle)
    })
  }

  function writable() {
    return ctx.meta?.readOnly !== true && ctx.member?.role !== 'viewer'
  }

  function renderBody() {
    grid.replaceChildren()
    if (status === 'loading') {
      grid.append(spinner('正在加载技能…'))
      return
    }
    const needle = activeQuery()
    const rows = visibleItems()
    if (rows.length === 0) {
      grid.append(
        emptyState(
          needle.length > 0 ? '没有匹配的技能' : filter === 'mounted' ? '还没有挂载技能' : '暂无可用技能',
          needle.length > 0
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
    const isBuiltin = item.source === 'builtin'
    const state = isBuiltin
      ? { label: '内置 · 免挂载', tone: 'ok' }
      : item.upgradeAvailable
        ? { label: '有新版本', tone: 'warning' }
        : item.mounted
          ? { label: '已挂载', tone: 'ok' }
          : { label: '未挂载', tone: 'neutral' }
    const metaParts = [`${KIND_LABELS[item.kind] ?? item.kind} · v${item.version}`]
    if (item.category !== null && item.category !== undefined && item.category.length > 0) metaParts.push(item.category)
    if (isBuiltin) metaParts.push('随包内置，无需挂载与授权')
    else if (item.mounted) metaParts.push(`已挂载 v${item.mountedVersion ?? item.version}`)
    metaParts.push(`加载 ${item.loadCount ?? 0} 次`)
    return marketCard({
      iconName: item.kind === 'skill' ? 'sparkles' : 'folder',
      title: item.displayName ?? item.name,
      badgeLabel: state.label,
      badgeTone: state.tone,
      description: item.description || '暂无说明',
      meta: metaParts.join(' · '),
      actions: isBuiltin
        ? []
        : [
            item.mounted
              ? button(isBusy ? '处理中…' : '卸载', (event) => {
                  event.stopPropagation()
                  void handleUnmount(item, event.currentTarget)
                }, {
                  class: 'btn btn-quiet btn-sm',
                  disabled: isBusy || !writable(),
                })
              : button(isBusy ? '处理中…' : '挂载', (event) => {
                  event.stopPropagation()
                  void chooseSession(item, event.currentTarget)
                }, {
                  class: 'btn btn-sm',
                  disabled: isBusy || !writable(),
                }),
          ],
      onOpen: () => void showDetail(item),
    })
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

  async function showDetail(item) {
    detail?.close()
    try {
      const payload = await ctx.api.resource(item.id)
      const detailData = payload?.resource ?? item
      const versions = Array.isArray(detailData.versions) ? detailData.versions : []
      const files = Array.isArray(detailData.files) ? detailData.files : []
      const isBuiltin = detailData.source === 'builtin'
      const sections = [
        { label: '用途', text: detailData.whenToUse || detailData.description || '暂无用途说明' },
        {
          label: '版本与加载',
          text: `v${detailData.version}${detailData.category === undefined ? '' : ` · ${detailData.category}`} · 加载 ${detailData.loadCount ?? 0} 次`,
        },
      ]
      if (isBuiltin) {
        sections.push({ label: '来源', text: '内置技能：随代码包发布，无需挂载与授权，新建会话即可加载。' })
      }
      sections.push({
        label: '版本历史',
        text:
          versions.length === 0
            ? '暂无版本'
            : versions.map((version) => `v${version.version} · ${version.message ?? ''}`).join('\n'),
      })
      sections.push({
        label: '包含文件',
        text: files.length === 0 ? '仅正文' : files.map((file) => `${file.path} (${file.size} B)`).join('\n'),
      })
      if (Array.isArray(detailData.tags) && detailData.tags.length > 0) {
        sections.push({ label: '标签', text: detailData.tags.join('、') })
      }
      detail = openDetail({
        title: detailData.displayName ?? detailData.name,
        subtitle: `${KIND_LABELS[detailData.kind] ?? detailData.kind} · ${
          isBuiltin ? '内置，建会话即可用' : payload?.mounted ? '已挂载本会话' : '未挂载'
        }`,
        iconName: detailData.kind === 'skill' ? 'sparkles' : 'folder',
        sections,
      })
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
    count: () => items.length,
    mount() {
      if (externalSearch !== undefined) unsubscribeSearch = externalSearch.subscribe(() => renderBody())
      renderFilters()
      void load()
    },
    destroy() {
      loadSeq += 1
      if (unsubscribeSearch !== null) unsubscribeSearch()
      unsubscribeSearch = null
      detail?.close()
      detail = null
    },
  }
}
