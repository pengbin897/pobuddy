import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  PobuddyError,
  asSessionId,
  asSeq,
  toErrorShape,
  type CommitEvent,
  type SessionDocument,
  type SessionStore,
} from '@pobuddy/protocol'
import type { ControlPlane } from './runtime.ts'

export interface HttpDeps {
  readonly plane: ControlPlane
  readonly store: SessionStore
  readonly logger?: (line: string) => void
  /** 首屏下发的条目窗口。 */
  readonly backlogWindow?: number
  /** 端侧模型目录：按成员过滤后的可选项。 */
  readonly models?: {
    listFor(memberId: string | null): { models: unknown[]; default?: string | null; note: string | null }
  }
  /** 网关配置拉取（内部接口）：共享令牌 + 含密钥的快照。 */
  readonly internal?: {
    readonly token?: string
    snapshot(): Promise<unknown>
  }
}

/**
 * 控制面 HTTP API（设计 §2 Control Plane API）。
 * 认证与配额属于阶段 3；M1 只保留 `x-pobuddy-user` 作为审计字段来源。
 */
export async function handleHttp(req: IncomingMessage, res: ServerResponse, deps: HttpDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  const log = deps.logger ?? (() => undefined)

  try {
    if (req.method === 'GET' && path === '/healthz') {
      return json(res, 200, { ok: true })
    }

    if (path === '/models' && req.method === 'GET') {
      if (deps.models === undefined) throw new PobuddyError('NOT_IMPLEMENTED', 'model catalog is not configured')
      const memberId = header(req, 'x-pobuddy-user')
      return json(res, 200, deps.models.listFor(memberId.length === 0 ? null : memberId))
    }

    if (path === '/internal/gateway/config' && req.method === 'GET') {
      if (deps.internal === undefined) throw new PobuddyError('NOT_IMPLEMENTED', 'gateway config endpoint disabled')
      if (deps.internal.token !== undefined) {
        const authorization = req.headers.authorization ?? ''
        if (authorization !== `Bearer ${deps.internal.token}`) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'GATEWAY_UNAUTHORIZED', message: 'invalid gateway token' } }))
          return
        }
      }
      const snapshot = await deps.internal.snapshot()
      return json(res, 200, snapshot)
    }

    if (path === '/sessions' && req.method === 'POST') {
      const body = (await readJson(req)) as Record<string, any>
      if (typeof body['model'] !== 'string' || typeof body['cwd'] !== 'string') {
        throw new PobuddyError('BAD_REQUEST', 'model and cwd are required')
      }
      const summary = await deps.plane.createSession({
        ...(typeof body['sessionId'] === 'string' ? { sessionId: body['sessionId'] } : {}),
        ...(typeof body['owner'] === 'string' ? { owner: body['owner'] } : {}),
        ...(body['executionMode'] === 'local' || body['executionMode'] === 'managed'
          ? { executionMode: body['executionMode'] }
          : {}),
        agent: {
          model: body['model'],
          cwd: body['cwd'],
          tools: Array.isArray(body['tools']) ? (body['tools'] as string[]) : [],
          ...(typeof body['reasoningEffort'] === 'string' ? { reasoningEffort: body['reasoningEffort'] } : {}),
          ...(typeof body['systemPrompt'] === 'string' ? { systemPrompt: body['systemPrompt'] } : {}),
        },
      })
      return json(res, 201, summary)
    }

    if (path === '/sessions' && req.method === 'GET') {
      return json(res, 200, { sessions: await deps.store.listSessions() })
    }

    const match = /^\/sessions\/([^/]+)(?:\/([a-z-]+))?$/.exec(path)
    if (match !== null) {
      const sessionId = asSessionId(decodeURIComponent(match[1] as string))
      const action = match[2]

      if (action === undefined && req.method === 'GET') {
        return json(res, 200, await deps.store.readSummary(sessionId))
      }

      if (action === 'entries' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? 0)
        const limit = Number(url.searchParams.get('limit') ?? deps.backlogWindow ?? 200)
        return json(res, 200, await deps.store.readEntries(sessionId, asSeq(since), limit))
      }

      if (action === 'submit' && req.method === 'POST') {
        const body = (await readJson(req)) as Record<string, any>
        if (typeof body['text'] !== 'string' || body['text'].trim().length === 0) {
          throw new PobuddyError('BAD_REQUEST', 'text is required')
        }
        // 治理门禁先同步判定，拒绝直接体现在状态码上（只读/停用/授权撤销）。
        await deps.plane.precheckSubmit(sessionId)
        // 不阻塞响应：turn 通过 attach 事件流观察。
        void deps.plane.submit(sessionId, body['text']).catch((error: unknown) => {
          log(`submit.failed session=${sessionId} ${toErrorShape(error).message}`)
        })
        return json(res, 202, { accepted: true })
      }

      if (action === 'cancel' && req.method === 'POST') {
        await deps.plane.cancel(sessionId)
        return json(res, 202, { cancelled: true })
      }

      if (action === 'fork' && req.method === 'POST') {
        const body = (await readJson(req)) as Record<string, any>
        const summary = await deps.plane.forkSession(sessionId, {
          ...(typeof body['fromSeq'] === 'number' ? { fromSeq: body['fromSeq'] } : {}),
          ...(typeof body['owner'] === 'string' ? { owner: body['owner'] } : {}),
        })
        return json(res, 201, summary)
      }

      if (action === 'reset' && req.method === 'POST') {
        const body = (await readJson(req)) as Record<string, any>
        const event = await deps.plane.resetSession(
          sessionId,
          typeof body['reason'] === 'string' ? body['reason'] : undefined,
        )
        return json(res, 200, { event })
      }

      if (action === 'archive' && req.method === 'POST') {
        await deps.plane.archiveSession(sessionId)
        return json(res, 200, { archived: true })
      }

      throw new PobuddyError('BAD_REQUEST', `unsupported route ${req.method} ${path}`)
    }

    throw new PobuddyError('BAD_REQUEST', `unknown route ${req.method} ${path}`)
  } catch (error) {
    const shape = toErrorShape(error)
    const status = statusFor(shape.code)
    log(`http.error ${req.method} ${path} ${shape.code}: ${shape.message}`)
    // 429 统一带 retry-after（含 OFFICE_BUSY / QUOTA_EXCEEDED），客户端可据此退避。
    json(res, status, { error: shape }, status === 429 ? { 'retry-after': '30' } : undefined)
  }
}

/** 首屏 backlog：尾部窗口映射成 attach 事件。 */
export async function buildBacklog(
  store: SessionStore,
  sessionId: ReturnType<typeof asSessionId>,
  window: number,
): Promise<{ backlog: CommitEvent[]; fromSeq: number; headSeq: number; document: SessionDocument }> {
  const summary = await store.readSummary(sessionId)
  const head = Number(summary.headSeq)
  const since = Math.max(0, head - window)
  const page = await store.readEntries(sessionId, asSeq(since), window)
  const backlog: CommitEvent[] = []
  for (const entry of page.entries) {
    backlog.push({ kind: 'entries', sessionId, seq: entry.seq, entries: [entry] })
  }
  backlog.push({ kind: 'document', sessionId, seq: summary.headSeq, document: summary.document })
  return {
    backlog,
    fromSeq: page.entries[0] === undefined ? head : Number(page.entries[0].seq),
    headSeq: head,
    document: summary.document,
  }
}

export function statusFor(code: string): number {
  if (code === 'STORE_SESSION_NOT_FOUND') return 404
  if (code === 'STORE_SESSION_EXISTS') return 409
  if (code === 'STORE_DOCUMENT_VERSION_CONFLICT') return 409
  if (code === 'STORE_WRITER_HELD') return 423
  if (code === 'ATTACH_FORBIDDEN') return 403
  if (code === 'ADMIN_UNAUTHORIZED' || code === 'GATEWAY_UNAUTHORIZED') return 401
  if (code === 'ADMIN_FORBIDDEN' || code === 'ADMIN_POLICY_DENIED' || code === 'MODEL_NOT_VISIBLE') return 403
  if (code === 'PERMISSION_MODE_DENIED') return 403
  if (code === 'ADMIN_NOT_FOUND' || code === 'MODEL_NOT_FOUND') return 404
  if (code === 'ADMIN_CONFLICT') return 409
  if (code === 'RESOURCE_NOT_FOUND' || code === 'SKILL_NOT_FOUND' || code === 'EXPERT_NOT_FOUND') return 404
  if (
    code === 'RESOURCE_NOT_AUTHORIZED' ||
    code === 'SKILL_NOT_AUTHORIZED' ||
    code === 'SKILL_NOT_MOUNTED' ||
    code === 'EXPERT_NOT_AUTHORIZED'
  ) {
    return 403
  }
  if (
    code === 'RESOURCE_OFFLINE' ||
    code === 'SKILL_DISABLED' ||
    code === 'SKILL_INTEGRITY_FAILED' ||
    code === 'EXPERT_OFFLINE' ||
    code === 'EXPERT_NOT_READY'
  ) {
    return 409
  }
  if (code === 'EXPERT_GENERATE_FAILED') return 502
  if (code === 'SKILL_SCRIPTS_DISABLED' || code === 'SKILL_EXECUTION_DISABLED') return 403
  if (code === 'ADMIN_READ_ONLY' || code === 'KERNEL_UNAVAILABLE' || code === 'GATEWAY_CONFIG_STALE') return 503
  if (code === 'MODEL_DISABLED' || code === 'PROVIDER_UNAUTHORIZED' || code === 'PROVIDER_MODEL_NOT_FOUND') return 409
  if (code === 'QUOTA_EXCEEDED') return 429
  if (code === 'MODEL_CONTEXT_EXCEEDED') return 422
  if (code === 'SECRET_STORE_UNAVAILABLE') return 503
  if (code === 'ARTIFACT_NOT_FOUND') return 404
  if (code === 'ARTIFACT_EXPIRED') return 410
  if (code === 'ARTIFACT_INTEGRITY_FAILED') return 502
  if (code === 'ARTIFACT_QUOTA_EXCEEDED' || code === 'OFFICE_BUSY') return 429
  if (code === 'ARTIFACT_TOO_LARGE') return 413
  if (code === 'ARTIFACT_BAD_REQUEST' || code === 'ARTIFACT_TICKET_INVALID') return 400
  // 工作区（设计 §4.7）
  if (code === 'WORKSPACE_NOT_FOUND') return 404
  if (code === 'WORKSPACE_LIMIT_EXCEEDED' || code === 'WORKSPACE_DELETED') return 409
  if (code === 'WORKSPACE_PATH_UNAVAILABLE') return 503
  // 附件（设计 §6.3）
  if (code === 'UPLOAD_NOT_FOUND') return 404
  if (code === 'UPLOAD_TOO_LARGE' || code === 'UPLOAD_QUOTA_EXCEEDED') return 413
  if (code === 'UPLOAD_EXTRACT_TIMEOUT') return 504
  if (code === 'UPLOAD_EXTRACT_FAILED' || code === 'UPLOAD_ARCHIVE_UNSAFE') return 422
  if (code === 'OFFICE_SPEC_INVALID' || code === 'OFFICE_LIMIT_EXCEEDED' || code === 'OFFICE_UNSUPPORTED_FORMAT') return 422
  if (code === 'OFFICE_COMPILE_FAILED') return 502
  if (code === 'OFFICE_TIMEOUT') return 504
  if (code === 'OFFICE_DISABLED') return 503
  return 400
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0] ?? ''
  return ''
}

function json(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
