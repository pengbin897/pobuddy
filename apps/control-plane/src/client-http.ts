import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  PobuddyError,
  asSessionId,
  asSeq,
  toErrorShape,
  type Entry,
  type PobuddyErrorCode,
  type SessionDocument,
  type SessionId,
  type SessionStore,
} from '@pobuddy/protocol'
import type { ControlPlane } from './runtime.ts'
import { statusFor } from './http.ts'

export type ClientRole = 'owner' | 'editor' | 'viewer'
export type ClientStatus = 'running' | 'idle' | 'waiting_worker' | 'waiting_approval' | 'paused' | 'archived' | 'read-only'

export interface ClientMember {
  readonly id: string
  readonly name: string
  readonly role: 'owner' | 'admin' | 'member' | 'viewer'
  readonly status: 'active' | 'disabled'
}

export interface ClientModelView {
  readonly id: string
  readonly displayName: string
  readonly providerId: string
  readonly providerName: string
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly defaultMaxTokens: number
  readonly supportsTools: boolean
  readonly supportsReasoning: boolean
}

export interface ClientGovernance {
  lookupMember(memberId: string): ClientMember | null
  clientAccounts(): { id: string; name: string; role: string }[]
  listMemberModels(memberId: string | null): {
    models: ClientModelView[]
    default: string | null
    note: string | null
  }
  isReadOnly(): boolean
}

export interface ClientHttpOptions {
  readonly plane: ControlPlane
  readonly store: SessionStore
  readonly governance: ClientGovernance
  /** 测试工作区绝对路径：只用于服务端创建会话，不下发端侧。 */
  readonly workspace: string
  readonly envLabel: string
  readonly version: string
  readonly logger?: (line: string) => void
}

/** 端侧会话摘要（设计 §2.3 的 M1 子集）。 */
export interface ClientSessionSummary {
  readonly id: string
  readonly title: string
  readonly modelId: string
  readonly provider: string | null
  readonly executionMode: 'managed' | 'local'
  readonly placement: 'in-process' | 'container' | 'desktop-worker'
  readonly placementReason: string
  readonly role: ClientRole
  readonly status: ClientStatus
  readonly auditTier: 'managed-strong' | 'local-weak'
  readonly usage: { inputTokens: number; outputTokens: number; requests: number }
  readonly headSeq: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly readOnly: boolean
  readonly readOnlyReason: string | null
}

const MAX_INPUT_CHARS = 8_000
const MAX_TITLE_CHARS = 40
const DEFAULT_PAGE = 50
const MAX_PAGE = 100
const MAX_ENTRY_PAGE = 100
const TITLE_SCAN = 200

/** 标题派生缓存：同一 store 上按会话缓存，避免列表反复扫条目。 */
const titleCache = new WeakMap<SessionStore, Map<string, string>>()

/**
 * 端侧 API 门面（`/app/api/*`）。
 *
 * 职责：M1 身份解析（`x-pobuddy-user`，仅测试形态）、owner 隔离、字段投影、
 * 历史分页与归档恢复。返回 true 表示路径已由本模块接管。
 */
export async function handleClientApi(
  req: IncomingMessage,
  res: ServerResponse,
  options: ClientHttpOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  if (!path.startsWith('/app/api/')) return false

  const log = options.logger ?? (() => undefined)
  try {
    // meta 必须免身份：登录前就要展示测试账号与只读状态。
    if (path === '/app/api/meta' && req.method === 'GET') {
      const accounts = options.governance.clientAccounts()
      return json(res, 200, {
        runtime: 'webui',
        envLabel: options.envLabel,
        version: options.version,
        identityMode: accounts.length > 0 ? 'dev' : 'oidc-required',
        accounts,
        readOnly: options.governance.isReadOnly(),
        warnings: ['开发身份，非生产可用', '设备准入未启用'],
        features: { attachments: false, execHost: false, approvals: false, multiUser: false },
        workspaceLabel: '测试工作区',
        limits: { maxInputChars: MAX_INPUT_CHARS },
      })
    }

    const member = requireMember(req, options)

    if (path === '/app/api/models' && req.method === 'GET') {
      const catalog = options.governance.listMemberModels(member.id)
      return json(res, 200, {
        models: catalog.models.map((model) => ({
          id: model.id,
          displayName: model.displayName,
          provider: model.providerName,
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          defaultMaxTokens: model.defaultMaxTokens,
          supportsTools: model.supportsTools,
          supportsReasoning: model.supportsReasoning,
        })),
        default: catalog.default,
        note: catalog.note,
      })
    }

    if (path === '/app/api/sessions') {
      if (req.method === 'POST') {
        await assertWritable(member, options, 'create')
        const body = (await readJson(req)) as Record<string, unknown>
        const model = typeof body['model'] === 'string' ? body['model'].trim() : ''
        if (model.length === 0) throw new PobuddyError('BAD_REQUEST', 'model is required')
        const rawTitle = typeof body['title'] === 'string' ? body['title'].trim() : ''
        const summary = await options.plane.createSession({
          owner: member.id,
          agent: { model, cwd: options.workspace, tools: [] },
          ...(rawTitle.length === 0 ? {} : { title: rawTitle.slice(0, 60) }),
        })
        const projected = await projectSummary(summary.document, summary.headSeq, member, options)
        return json(res, 201, projected)
      }
      if (req.method === 'GET') {
        return listSessions(url, res, member, options)
      }
      throw new PobuddyError('NOT_IMPLEMENTED', `unsupported route ${req.method} ${path}`)
    }

    const match = /^\/app\/api\/sessions\/([^/]+)(?:\/([a-z-]+))?$/.exec(path)
    if (match !== null) {
      const sessionId = asSessionId(decodeURIComponent(match[1] as string))
      const action = match[2]
      await assertOwned(sessionId, member, options)

      if (action === undefined && req.method === 'GET') {
        const summary = await options.store.readSummary(sessionId)
        return json(res, 200, await projectSummary(summary.document, summary.headSeq, member, options))
      }

      if (action === 'entries' && req.method === 'GET') {
        return readEntryPage(url, res, sessionId, member, options)
      }

      if (action === 'archive' && req.method === 'POST') {
        await assertWritable(member, options, 'archive')
        await options.plane.archiveSession(sessionId)
        const summary = await options.store.readSummary(sessionId)
        return json(res, 200, await projectSummary(summary.document, summary.headSeq, member, options))
      }

      if (action === 'resume' && req.method === 'POST') {
        await assertWritable(member, options, 'resume')
        const summary = await options.plane.resumeSession(sessionId)
        return json(res, 200, await projectSummary(summary.document, summary.headSeq, member, options))
      }
    }

    return notFound(res, `unknown app route ${req.method} ${path}`)
  } catch (error) {
    const shape = toErrorShape(error)
    log(`app.http_error ${req.method} ${path} ${shape.code}: ${shape.message}`)
    return json(res, statusFor(shape.code), { error: shape })
  }
}

function requireMember(req: IncomingMessage, options: ClientHttpOptions): ClientMember {
  const memberId = header(req, 'x-pobuddy-user').trim()
  if (memberId.length === 0) {
    throw new PobuddyError('ADMIN_UNAUTHORIZED', 'x-pobuddy-user is required in test mode')
  }
  const member = options.governance.lookupMember(memberId)
  if (member === null || member.status !== 'active') {
    throw new PobuddyError('ADMIN_UNAUTHORIZED', 'unknown or inactive member')
  }
  return member
}

async function assertOwned(sessionId: SessionId, member: ClientMember, options: ClientHttpOptions): Promise<void> {
  let document: SessionDocument
  try {
    document = await options.store.readDocument(sessionId)
  } catch {
    // 统一按“不存在”处理，不泄露他人会话是否存在。
    throw new PobuddyError('STORE_SESSION_NOT_FOUND', 'session not found')
  }
  if (document.owner !== member.id) {
    throw new PobuddyError('STORE_SESSION_NOT_FOUND', 'session not found')
  }
}

async function assertWritable(member: ClientMember, options: ClientHttpOptions, action: string): Promise<void> {
  if (member.role === 'viewer') {
    throw new PobuddyError('ATTACH_FORBIDDEN', `viewer cannot ${action}`)
  }
  if (options.governance.isReadOnly()) {
    throw new PobuddyError('ADMIN_READ_ONLY', 'control plane is in read-only degraded mode')
  }
}

async function listSessions(
  url: URL,
  res: ServerResponse,
  member: ClientMember,
  options: ClientHttpOptions,
): Promise<true> {
  const archivedRaw = url.searchParams.get('archived')
  const wantArchived = archivedRaw === '1' || archivedRaw === 'true'
  const limit = clamp(Number(url.searchParams.get('limit') ?? DEFAULT_PAGE), 1, MAX_PAGE)
  const cursor = url.searchParams.get('cursor')

  const summaries = await options.store.listSessions()
  const mine = summaries
    .filter((summary) => summary.document.owner === member.id)
    .filter((summary) => (summary.document.status === 'archived') === wantArchived)
    .sort((left, right) => {
      const byTime = right.document.updatedAt.localeCompare(left.document.updatedAt)
      return byTime !== 0 ? byTime : right.document.sessionId.localeCompare(left.document.sessionId)
    })

  let start = 0
  if (cursor !== null && cursor.length > 0) {
    const decoded = decodeCursor(cursor)
    const index = mine.findIndex(
      (summary) =>
        summary.document.updatedAt === decoded.updatedAt && summary.document.sessionId === decoded.sessionId,
    )
    if (index < 0) throw new PobuddyError('BAD_REQUEST', 'cursor is stale or invalid')
    start = index + 1
  }

  const page = mine.slice(start, start + limit)
  const sessions: ClientSessionSummary[] = []
  for (const summary of page) {
    sessions.push(await projectSummary(summary.document, summary.headSeq, member, options))
  }
  const last = page[page.length - 1]
  const nextCursor = last !== undefined && start + limit < mine.length ? encodeCursor(last.document) : null
  return json(res, 200, { sessions, nextCursor })
}

async function readEntryPage(
  url: URL,
  res: ServerResponse,
  sessionId: SessionId,
  member: ClientMember,
  options: ClientHttpOptions,
): Promise<true> {
  const beforeRaw = url.searchParams.get('before')
  const before = beforeRaw === null ? null : Number(beforeRaw)
  if (before !== null && (!Number.isFinite(before) || before < 0)) {
    throw new PobuddyError('BAD_REQUEST', 'before must be a non-negative number')
  }
  const limit = clamp(Number(url.searchParams.get('limit') ?? MAX_ENTRY_PAGE), 1, MAX_ENTRY_PAGE)
  const summary = await options.store.readSummary(sessionId)
  const head = Number(summary.headSeq)
  const end = before === null ? head + 1 : Math.min(before, head + 1)
  const all = end <= 1 ? [] : (await options.store.readEntries(sessionId, asSeq(0), end)).entries
  const visible = all.filter((entry) => Number(entry.seq) < end)
  const page = visible.slice(-limit)
  return json(res, 200, {
    sessionId,
    headSeq: head,
    entries: page.map((entry) => projectEntry(entry, options.workspace)),
    hasMore: visible.length > page.length,
  })
}

async function projectSummary(
  document: SessionDocument,
  headSeq: number,
  member: ClientMember,
  options: ClientHttpOptions,
): Promise<ClientSessionSummary> {
  const readOnlyReasons: string[] = []
  if (document.status === 'archived') readOnlyReasons.push('已归档，恢复后可继续')
  if (document.status === 'closed') readOnlyReasons.push('会话已关闭')
  if (member.role === 'viewer') readOnlyReasons.push('当前账号为只读')
  if (options.governance.isReadOnly()) readOnlyReasons.push('服务端只读维护中')
  const readOnly = readOnlyReasons.length > 0

  let status: ClientStatus
  if (document.status === 'archived') status = 'archived'
  else if (document.status === 'closed' || member.role === 'viewer' || options.governance.isReadOnly()) status = 'read-only'
  else if (options.plane.statusOf(document.sessionId) === 'running') status = 'running'
  else status = 'idle'

  const catalog = options.governance.listMemberModels(member.id)
  const provider = catalog.models.find((model) => model.id === document.agent.model)?.providerName ?? null

  return {
    id: document.sessionId,
    title: await resolveTitle(options.store, document),
    modelId: document.agent.model,
    provider,
    executionMode: document.executionMode,
    placement: 'in-process',
    placementReason: 'M1 进程内执行',
    role: member.role === 'viewer' ? 'viewer' : 'owner',
    status,
    auditTier: document.executionMode === 'local' ? 'local-weak' : 'managed-strong',
    usage: {
      inputTokens: document.usage.inputTokens,
      outputTokens: document.usage.outputTokens,
      requests: document.usage.requests,
    },
    headSeq,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    readOnly,
    readOnlyReason: readOnlyReasons[0] ?? null,
  }
}

async function resolveTitle(store: SessionStore, document: SessionDocument): Promise<string> {
  const explicit = document.title?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const cache = titleCache.get(store)
  const hit = cache?.get(document.sessionId)
  if (hit !== undefined) return hit
  const page = await store.readEntries(document.sessionId, asSeq(0), TITLE_SCAN)
  for (const entry of page.entries) {
    if (entry.type !== 'user.message') continue
    const text = typeof entry.data['text'] === 'string' ? entry.data['text'] : ''
    const line = text.split(/\r?\n/).find((item) => item.trim().length > 0)?.trim() ?? ''
    if (line.length === 0) continue
    const title = line.slice(0, MAX_TITLE_CHARS)
    const storeCache = cache ?? new Map<string, string>()
    if (cache === undefined) titleCache.set(store, storeCache)
    storeCache.set(document.sessionId, title)
    return title
  }
  return '未命名会话'
}

/**
 * 条目投影：只保留端侧展示字段，并对绝对路径做脱敏。
 * 未知字段一律丢弃，避免未来新增内部字段意外泄露。
 */
function projectEntry(entry: Entry, workspace: string): Record<string, unknown> {
  return {
    id: entry.id,
    seq: Number(entry.seq),
    type: entry.type,
    at: entry.at,
    data: maskPaths(projectData(entry), workspace),
  }
}

function projectData(entry: Entry): Record<string, unknown> {
  const data = entry.data
  switch (entry.type) {
    case 'user.message':
      return pick(data, ['role', 'text', 'source'])
    case 'assistant.message':
      return pick(data, ['role', 'text', 'reasoning', 'model', 'toolCalls'])
    case 'tool.result':
      return pick(data, ['callId', 'tool', 'ok', 'summary', 'errorCode', 'artifactRefs'])
    case 'system.notice':
      return pick(data, ['level', 'text', 'code', 'retryable'])
    case 'session.reset':
      return pick(data, ['reason'])
    case 'session.handoff':
      return pick(data, ['from', 'to', 'summary'])
    default:
      return {}
  }
}

function pick(source: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

function maskPaths(value: unknown, workspace: string, depth = 0): unknown {
  if (typeof value === 'string') return maskString(value, workspace)
  if (depth >= 6) return value
  if (Array.isArray(value)) return value.map((item) => maskPaths(item, workspace, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = maskPaths(item, workspace, depth + 1)
    }
    return out
  }
  return value
}

function maskString(text: string, workspace: string): string {
  let out = workspace.length > 0 ? text.split(workspace).join('<path>') : text
  out = out.replace(/(?:\/Users\/|\/home\/|\/private\/|\/var\/folders\/)[^\s"'`<>)]*/g, '<path>')
  out = out.replace(/[A-Za-z]:\\[^\s"'`<>)]*/g, '<path>')
  return out
}

function encodeCursor(document: SessionDocument): string {
  return Buffer.from(`${document.updatedAt}|${document.sessionId}`, 'utf8').toString('base64url')
}

function decodeCursor(raw: string): { updatedAt: string; sessionId: string } {
  let text: string
  try {
    text = Buffer.from(raw, 'base64url').toString('utf8')
  } catch {
    throw new PobuddyError('BAD_REQUEST', 'cursor is invalid')
  }
  const separator = text.indexOf('|')
  if (separator <= 0) throw new PobuddyError('BAD_REQUEST', 'cursor is invalid')
  return { updatedAt: text.slice(0, separator), sessionId: text.slice(separator + 1) }
}

function notFound(res: ServerResponse, message: string): true {
  return json(res, 404, { error: { code: 'NOT_IMPLEMENTED' as PobuddyErrorCode, message, retryable: false } })
}

function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  res.end(JSON.stringify(body))
  return true
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0] ?? ''
  return ''
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new PobuddyError('BAD_REQUEST', 'invalid JSON body')
  }
}
