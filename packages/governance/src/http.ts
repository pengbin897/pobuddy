import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PobuddyError, toErrorShape, type PobuddyErrorShape } from '@pobuddy/protocol'
import { ADMIN_BOUNDARIES, permissionsFor } from './rbac.ts'
import type { GovernanceService, ExpertConfigInput } from './service.ts'
import type {
  AdminRole,
  ConnectorVisibility,
  ExpertVisibility,
  RequestContext,
  ResourceVisibility,
  SkillInvocation,
  TrustLevel,
} from './types.ts'

export interface AdminAssets {
  readonly index: string
  readonly css: string
  readonly js: string
}

/** 静态资源来源：传函数时每次请求重新解析，便于开发期免重启刷新。 */
export type AdminAssetsSource = AdminAssets | (() => AdminAssets)

export interface AdminHttpOptions {
  readonly service: GovernanceService
  readonly assets: AdminAssetsSource
  readonly logger?: (line: string) => void
  readonly loginMaxAttempts?: number
  readonly loginWindowMs?: number
  readonly now?: () => number
}

interface Failure {
  count: number
  resetAt: number
}

const API_PREFIX = '/admin/api'
const JSON_LIMIT = 2 * 1024 * 1024

/**
 * 管理台 HTTP 入口：静态 UI + `/admin/api`。
 *
 * - 令牌走 `Authorization: Bearer`，不接受 query 参数（避免进日志）；
 * - 登录失败有窗口限速；
 * - 所有响应 `no-store`；UI 资源带 CSP，无内联脚本。
 */
export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: AdminHttpOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  if (path === '/admin' || path === '/admin/') {
    sendAsset(res, resolveAssets(options).index, 'text/html; charset=utf-8', true)
    return true
  }
  if (path === '/admin/assets/app.css') {
    sendAsset(res, resolveAssets(options).css, 'text/css; charset=utf-8', true)
    return true
  }
  if (path === '/admin/assets/app.js') {
    sendAsset(res, resolveAssets(options).js, 'text/javascript; charset=utf-8', true)
    return true
  }
  if (path === API_PREFIX || !path.startsWith(`${API_PREFIX}/`)) return false

  const log = options.logger ?? (() => undefined)
  const method = req.method ?? 'GET'
  const subpath = path.slice(API_PREFIX.length)
  try {
    await handleApi(req, res, url, subpath, options, log)
  } catch (error) {
    const shape = toErrorShape(error)
    const status = statusFor(shape.code)
    if (status === 429) res.setHeader('retry-after', String(retryAfterFromShape(shape) ?? 60))
    if (status === 429 || status === 503) res.setHeader('cache-control', 'no-store')
    log(`admin.http.error ${req.method ?? 'GET'} ${path} ${shape.code}: ${shape.message}`)
    json(res, status, { error: shape })
  }
  return true
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  subpath: string,
  options: AdminHttpOptions,
  log: (line: string) => void,
): Promise<void> {
  const method = req.method ?? 'GET'
  const service = options.service

  // 多实例共享台账：每个管理 API 请求先对齐最新快照（MySQL 模式才真正查询）。
  await service.refresh()

  if (method === 'GET' && subpath === '/auth/meta') {
    return json(res, 200, service.meta())
  }

  if (method === 'POST' && subpath === '/auth/login') {
    const body = (await readJson(req)) as Record<string, unknown>
    const token = typeof body['token'] === 'string' ? body['token'] : null
    const ip = clientIp(req)
    applyLoginLimit(ip, options, log)
    const result = await service.login(token)
    resetFailures(ip)
    log(`admin.login member=${result.principal.id} role=${result.principal.role}`)
    return json(res, 200, result)
  }

  const token = bearerToken(req)
  let ctx: RequestContext
  try {
    const principal = await service.authenticate(token)
    ctx = { principal, requestId: randomUUID() }
  } catch (error) {
    const shape = toErrorShape(error)
    return json(res, 401, { error: shape })
  }

  if (method === 'GET' && subpath === '/auth/me') {
    return json(res, 200, {
      principal: ctx.principal,
      permissions: permissionsFor(ctx.principal.role),
      boundary: ADMIN_BOUNDARIES,
      devTokens: service.meta().devTokens,
    })
  }
  if (method === 'POST' && subpath === '/auth/logout') {
    await service.logout(ctx)
    return json(res, 200, { ok: true })
  }

  const body = async (): Promise<Record<string, unknown>> => {
    const parsed = (await readJson(req)) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PobuddyError('BAD_REQUEST', 'JSON object body is required')
    }
    return parsed as Record<string, unknown>
  }
  const query = (key: string): string | undefined => url.searchParams.get(key) ?? undefined

  // ── 概览 ──────────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/overview') return json(res, 200, await service.overview())

  // ── 组织、成员与设备 ──────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/members') return json(res, 200, service.listMembers())
  if (method === 'POST' && subpath === '/members') {
    const data = await body()
    const created = await service.createMember(ctx, {
      name: str(data['name']),
      email: str(data['email']),
      role: roleOf(data['role']),
    })
    return json(res, 201, created)
  }
  const memberMatch = /^\/members\/([^/]+)$/.exec(subpath)
  if (memberMatch !== null && method === 'PATCH') {
    const data = await body()
    const updated = await service.updateMember(ctx, decodeURIComponent(memberMatch[1] as string), {
      ...(data['role'] === undefined ? {} : { role: roleOf(data['role']) }),
      ...(data['status'] === undefined ? {} : { status: data['status'] === 'disabled' ? 'disabled' : 'active' }),
    })
    return json(res, 200, updated)
  }
  if (method === 'PUT' && subpath === '/identity') {
    const data = await body()
    return json(res, 200, await service.updateIdentity(ctx, pick(data, [
      'oidcIssuer',
      'oidcClientId',
      'oidcClientSecretSet',
      'redirectUri',
      'allowedEmailDomains',
      'mfaRequired',
      'passwordLoginEnabled',
      'sessionTtlMinutes',
    ])))
  }
  if (method === 'GET' && subpath === '/devices') {
    return json(res, 200, service.listDevices({ ...queryEntry(query, 'status'), ...queryEntry(query, 'version') }))
  }
  if (method === 'POST' && subpath === '/devices/enrollments') {
    const data = await body()
    return json(res, 201, await service.createEnrollment(ctx, {
      memberId: str(data['memberId']),
      name: str(data['name']),
      kind: data['kind'] === 'headless' ? 'headless' : data['kind'] === 'ssh' ? 'ssh' : 'desktop',
    }))
  }
  const enrollDecision = /^\/devices\/enrollments\/([^/]+)\/(approve|deny)$/.exec(subpath)
  if (enrollDecision !== null && method === 'POST') {
    const result = await service.decideEnrollment(ctx, decodeURIComponent(enrollDecision[1] as string), enrollDecision[2] === 'approve')
    return json(res, 200, result)
  }
  const deviceRevoke = /^\/devices\/([^/]+)\/revoke$/.exec(subpath)
  if (deviceRevoke !== null && method === 'POST') {
    return json(res, 200, await service.revokeDevice(ctx, decodeURIComponent(deviceRevoke[1] as string)))
  }

  // ── Worker 池 ─────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/workers') return json(res, 200, await service.listWorkers())
  if (method === 'POST' && subpath === '/workers') {
    const data = await body()
    const result = await service.registerWorker(ctx, {
      name: str(data['name']),
      kind: workerKind(data['kind']),
      poolId: str(data['poolId']),
      ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
      ...(Array.isArray(data['capabilities']) ? { capabilities: data['capabilities'].map(String) } : {}),
      ...(typeof data['capacity'] === 'number' ? { capacity: data['capacity'] } : {}),
      ...(typeof data['version'] === 'string' ? { version: data['version'] } : {}),
      ...(typeof data['contractStatus'] === 'string' ? { contractStatus: contractStatus(data['contractStatus']) } : {}),
      ...(typeof data['kernelLoaded'] === 'boolean' ? { kernelLoaded: data['kernelLoaded'] } : {}),
    })
    return json(res, 201, result)
  }
  const workerMatch = /^\/workers\/([^/]+)$/.exec(subpath)
  if (workerMatch !== null && method === 'PATCH') {
    const data = await body()
    const result = await service.updateWorker(ctx, decodeURIComponent(workerMatch[1] as string), pick(data, [
      'tags',
      'capabilities',
      'capacity',
      'status',
      'contractStatus',
      'kernelLoaded',
      'version',
      'pendingCalls',
      'used',
      'leases',
    ]))
    return json(res, 200, result)
  }
  const workerAction = /^\/workers\/([^/]+)\/(drain|decommission)$/.exec(subpath)
  if (workerAction !== null && method === 'POST') {
    const workerId = decodeURIComponent(workerAction[1] as string)
    if (workerAction[2] === 'decommission') return json(res, 200, await service.decommissionWorker(ctx, workerId))
    const data = await body()
    return json(res, 200, await service.setWorkerDrain(ctx, workerId, data['drain'] !== false))
  }
  if (method === 'POST' && subpath === '/pools') {
    const data = await body()
    return json(res, 201, await service.createPool(ctx, {
      name: str(data['name']),
      kind: workerKind(data['kind']),
      maxConcurrency: Number(data['maxConcurrency'] ?? 1),
      ...(typeof data['queueLimit'] === 'number' ? { queueLimit: data['queueLimit'] } : {}),
      ...(typeof data['queueTimeoutSeconds'] === 'number' ? { queueTimeoutSeconds: data['queueTimeoutSeconds'] } : {}),
      ...(typeof data['fairness'] === 'string' ? { fairness: data['fairness'] } : {}),
      ...(Array.isArray(data['egressAllowlist']) ? { egressAllowlist: data['egressAllowlist'].map(String) } : {}),
      ...(data['imagePolicy'] === null || typeof data['imagePolicy'] === 'string' ? { imagePolicy: data['imagePolicy'] } : {}),
      ...(data['recycleAfterCalls'] === null || typeof data['recycleAfterCalls'] === 'number'
        ? { recycleAfterCalls: data['recycleAfterCalls'] }
        : {}),
    }))
  }
  const poolMatch = /^\/pools\/([^/]+)$/.exec(subpath)
  if (poolMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.updatePool(ctx, decodeURIComponent(poolMatch[1] as string), pick(data, [
      'maxConcurrency',
      'queueLimit',
      'queueTimeoutSeconds',
      'fairness',
      'egressAllowlist',
      'imagePolicy',
      'recycleAfterCalls',
      'draining',
    ])))
  }

  // ── 能力注册表与路由 ──────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/capabilities') return json(res, 200, service.listCapabilities())
  if (method === 'POST' && subpath === '/capabilities') {
    const data = await body()
    return json(res, 200, await service.upsertCapability(ctx, {
      name: str(data['name']),
      trustLevel: trustLevel(data['trustLevel']),
      ...(typeof data['version'] === 'string' ? { version: data['version'] } : {}),
      ...(Array.isArray(data['allowedPools']) ? { allowedPools: data['allowedPools'].map(String) } : {}),
      ...(typeof data['allowDesktop'] === 'boolean' ? { allowDesktop: data['allowDesktop'] } : {}),
      ...(typeof data['allowSsh'] === 'boolean' ? { allowSsh: data['allowSsh'] } : {}),
      ...(data['defaultPool'] === null || typeof data['defaultPool'] === 'string' ? { defaultPool: data['defaultPool'] } : {}),
      ...(typeof data['enabled'] === 'boolean' ? { enabled: data['enabled'] } : {}),
      ...(data['denyReason'] === null || typeof data['denyReason'] === 'string' ? { denyReason: data['denyReason'] } : {}),
    }))
  }
  if (method === 'POST' && subpath === '/capabilities/simulate') {
    const data = await body()
    return json(res, 200, await service.simulateRoute(ctx, str(data['capability']), {
      mode: data['mode'] === 'local' ? 'local' : 'managed',
      complianceTier: data['complianceTier'] === 'high' ? 'high' : 'standard',
      ...(typeof data['pool'] === 'string' && data['pool'].length > 0 ? { pool: data['pool'] } : {}),
      ...(typeof data['desktop'] === 'string' && data['desktop'].length > 0 ? { desktop: data['desktop'] } : {}),
    }))
  }

  // ── 策略与 PEP ────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/policies') return json(res, 200, service.listPolicies())
  if (method === 'POST' && subpath === '/policies/dlp') {
    const data = await body()
    return json(res, 201, await service.addDlpRule(ctx, {
      name: str(data['name']),
      scope: data['scope'] === 'tool-output' ? 'tool-output' : 'context-pre',
      pattern: str(data['pattern']),
      action: data['action'] === 'redact' ? 'redact' : 'block',
      ...(data['severity'] === 'low' || data['severity'] === 'high' || data['severity'] === 'medium'
        ? { severity: data['severity'] }
        : {}),
    }))
  }
  const dlpMatch = /^\/policies\/dlp\/([^/]+)$/.exec(subpath)
  if (dlpMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.updateDlpRule(ctx, decodeURIComponent(dlpMatch[1] as string), pick(data, [
      'name',
      'scope',
      'pattern',
      'action',
      'severity',
      'enabled',
      'falsePositiveAppeal',
    ])))
  }
  if (dlpMatch !== null && method === 'DELETE') {
    return json(res, 200, await service.deleteDlpRule(ctx, decodeURIComponent(dlpMatch[1] as string)))
  }
  if (method === 'PUT' && subpath === '/policies/approval') {
    const data = await body()
    return json(res, 200, await service.updateApprovalPolicy(ctx, pick(data, [
      'enabled',
      'requireFor',
      'toolPatterns',
      'approvers',
      'delegates',
      'timeoutSeconds',
    ])))
  }
  if (method === 'PUT' && subpath === '/policies/routing') {
    const data = await body()
    return json(res, 200, await service.updateRoutingPolicy(ctx, pick(data, ['highCompliance'])))
  }
  if (method === 'PUT' && subpath === '/policies/egress') {
    const data = await body()
    return json(res, 200, await service.updateEgressPolicy(ctx, pick(data, ['containerAllowlist'])))
  }
  if (method === 'PUT' && subpath === '/policies/personal') {
    const data = await body()
    return json(res, 200, await service.updatePersonalPolicy(ctx, pick(data, ['enabled', 'allowedMembers', 'requiresOwnDevice'])))
  }
  if (method === 'PUT' && subpath === '/policies/permission') {
    const data = await body()
    return json(
      res,
      200,
      await service.updatePermissionPolicy(
        ctx,
        pick(data, ['allowedModes', 'fullAccessMinRole', 'denyFullAccessForHighCompliance']),
      ),
    )
  }
  const rollbackMatch = /^\/policies\/versions\/(\d+)\/rollback$/.exec(subpath)
  if (rollbackMatch !== null && method === 'POST') {
    return json(res, 200, await service.rollbackPolicy(ctx, Number(rollbackMatch[1])))
  }
  if (method === 'POST' && subpath === '/pep/dlp/test') {
    const data = await body()
    return json(res, 200, service.testDlp(str(data['text']), data['scope'] === 'tool-output' ? 'tool-output' : 'context-pre'))
  }
  if (method === 'POST' && subpath === '/pep/egress/check') {
    const data = await body()
    return json(res, 200, await service.checkEgress(ctx, str(data['host']), typeof data['poolId'] === 'string' ? data['poolId'] : undefined))
  }

  // ── 模型网关与配额 ────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/gateway') return json(res, 200, service.listGateway())
  if (method === 'GET' && subpath === '/providers') {
    return json(res, 200, { providers: service.listProviders() })
  }
  if (method === 'POST' && subpath === '/providers') {
    const data = await body()
    return json(res, 201, await service.createProvider(ctx, {
      name: str(data['name']),
      baseUrl: str(data['baseUrl']),
      ...(typeof data['apiKey'] === 'string' ? { apiKey: data['apiKey'] } : {}),
      ...(typeof data['timeoutMs'] === 'number' ? { timeoutMs: data['timeoutMs'] } : {}),
      ...(typeof data['maxRetries'] === 'number' ? { maxRetries: data['maxRetries'] } : {}),
    }))
  }
  const providerMatch = /^\/providers\/([^/]+)$/.exec(subpath)
  if (providerMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.updateProvider(ctx, decodeURIComponent(providerMatch[1] as string), pick(data, [
      'name',
      'baseUrl',
      'timeoutMs',
      'maxRetries',
    ])))
  }
  const providerAction = /^\/providers\/([^/]+)\/(secret|check|disable|enable)$/.exec(subpath)
  if (providerAction !== null) {
    const providerId = decodeURIComponent(providerAction[1] as string)
    const action = providerAction[2]
    if (action === 'secret' && method === 'PUT') {
      const data = await body()
      return json(res, 200, await service.setProviderSecret(ctx, providerId, str(data['apiKey'])))
    }
    if (action === 'check' && method === 'POST') return json(res, 200, await service.checkProvider(ctx, providerId))
    if (action === 'disable' && method === 'POST') return json(res, 200, await service.disableProvider(ctx, providerId))
    if (action === 'enable' && method === 'POST') return json(res, 200, await service.enableProvider(ctx, providerId))
  }
  if (method === 'GET' && subpath === '/models') return json(res, 200, { models: service.listModels() })
  if (method === 'POST' && subpath === '/models/preview') {
    const data = await body()
    return json(res, 200, service.previewModels(ctx, str(data['memberId'])))
  }
  if (method === 'POST' && subpath === '/models') {
    const data = await body()
    return json(res, 201, await service.createModel(ctx, {
      ...(typeof data['id'] === 'string' ? { id: data['id'] } : {}),
      ...(typeof data['modelId'] === 'string' ? { modelId: data['modelId'] } : {}),
      providerId: str(data['providerId']),
      displayName: str(data['displayName']),
      contextWindow: Number(data['contextWindow'] ?? 0),
      maxOutputTokens: Number(data['maxOutputTokens'] ?? 0),
      ...(typeof data['defaultMaxTokens'] === 'number' ? { defaultMaxTokens: data['defaultMaxTokens'] } : {}),
      ...(typeof data['supportsTools'] === 'boolean' ? { supportsTools: data['supportsTools'] } : {}),
      ...(typeof data['supportsReasoning'] === 'boolean' ? { supportsReasoning: data['supportsReasoning'] } : {}),
      ...(typeof data['supportsVision'] === 'boolean' ? { supportsVision: data['supportsVision'] } : {}),
    }))
  }
  const modelAction = /^\/models\/([^/]+)\/(visibility|status)$/.exec(subpath)
  if (modelAction !== null && method === 'PUT') {
    const modelId = decodeURIComponent(modelAction[1] as string)
    const data = await body()
    if (modelAction[2] === 'visibility') {
      return json(res, 200, await service.setModelVisibility(ctx, modelId, {
        allMembers: data['allMembers'] === true,
        ...(Array.isArray(data['memberIds']) ? { memberIds: data['memberIds'].map(String) } : {}),
      }))
    }
    return json(res, 200, await service.setModelStatus(ctx, modelId, modelStatus(data['status'])))
  }
  const modelMatch = /^\/models\/([^/]+)$/.exec(subpath)
  if (modelMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.updateModel(ctx, decodeURIComponent(modelMatch[1] as string), pick(data, [
      'displayName',
      'modelId',
      'providerId',
      'contextWindow',
      'maxOutputTokens',
      'defaultMaxTokens',
      'supportsTools',
      'supportsReasoning',
      'supportsVision',
    ])))
  }
  if (method === 'POST' && subpath === '/quotas') {
    const data = await body()
    return json(res, 200, await service.upsertQuota(ctx, {
      scope: quotaScope(data['scope']),
      subject: str(data['subject']),
      ...(typeof data['tokensPerMinute'] === 'number' ? { tokensPerMinute: data['tokensPerMinute'] } : {}),
      ...(typeof data['tokensPerDay'] === 'number' ? { tokensPerDay: data['tokensPerDay'] } : {}),
      ...(typeof data['concurrency'] === 'number' ? { concurrency: data['concurrency'] } : {}),
      ...(typeof data['requestsPerSecond'] === 'number' ? { requestsPerSecond: data['requestsPerSecond'] } : {}),
      ...(data['onExceed'] === 'queue' || data['onExceed'] === 'reject-429' ? { onExceed: data['onExceed'] } : {}),
    }))
  }
  if (method === 'POST' && subpath === '/quotas/check') {
    const data = await body()
    return json(res, 200, await service.checkQuota(ctx, {
      memberId: str(data['memberId']),
      sessionId: str(data['sessionId']),
      model: str(data['model']),
      tokens: Number(data['tokens'] ?? 0),
      ...(typeof data['concurrency'] === 'number' ? { concurrency: data['concurrency'] } : {}),
      ...(data['commit'] === true ? { commit: true } : {}),
    }))
  }
  const quotaMatch = /^\/quotas\/([^/]+)$/.exec(subpath)
  if (quotaMatch !== null && method === 'DELETE') {
    return json(res, 200, await service.deleteQuota(ctx, decodeURIComponent(quotaMatch[1] as string)))
  }
  if (method === 'GET' && subpath === '/reconciliation') return json(res, 200, await service.reconciliation())
  if (method === 'POST' && subpath === '/reconciliation/report') {
    const data = await body()
    return json(res, 200, await service.reportGatewayUsage(ctx, {
      model: str(data['model']),
      tokens: Number(data['tokens'] ?? 0),
      requests: Number(data['requests'] ?? 0),
    }))
  }
  if (method === 'PUT' && subpath === '/archive-policy') {
    const data = await body()
    return json(res, 200, await service.updateArchivePolicy(ctx, pick(data, ['mode', 'storage', 'location'])))
  }

  // ── 会话监管 ──────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/sessions') {
    return json(res, 200, await service.listSessions({
      ...queryEntry(query, 'mode'),
      ...queryEntry(query, 'status'),
      ...queryEntry(query, 'auditGrade'),
      ...queryEntry(query, 'compliance'),
      ...queryEntry(query, 'waiting'),
      ...queryEntry(query, 'readonly'),
      ...queryEntry(query, 'q'),
    }))
  }
  const sessionMatch = /^\/sessions\/([^/]+)(?:\/([a-z-]+))?$/.exec(subpath)
  if (sessionMatch !== null) {
    const sessionId = decodeURIComponent(sessionMatch[1] as string)
    const action = sessionMatch[2]
    if (action === undefined && method === 'GET') return json(res, 200, await service.sessionDetail(sessionId))
    if (action === 'projection' && method === 'GET') {
      return json(res, 200, await service.sessionProjection(sessionId, Number(query('limit') ?? 100)))
    }
    if (action === 'lease' && method === 'GET') return json(res, 200, await service.sessionLease(sessionId))
    if (action === 'stop' && method === 'POST') return json(res, 200, await service.stopSession(ctx, sessionId))
    if (action === 'archive' && method === 'POST') return json(res, 200, await service.archiveSession(ctx, sessionId))
    if (action === 'annotation' && method === 'PATCH') {
      const data = await body()
      return json(res, 200, await service.annotateSession(ctx, sessionId, {
        ...(data['complianceTier'] === 'high' || data['complianceTier'] === 'standard'
          ? { complianceTier: data['complianceTier'] }
          : {}),
        ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
      }))
    }
    if (action === 'revoke-tokens' && method === 'POST') {
      return json(res, 200, await service.revokeSessionTokens(ctx, sessionId))
    }
    if (action === 'takeover' && method === 'POST') {
      const data = await body()
      return json(res, 200, await service.reportTakeover(ctx, sessionId, {
        reason: str(data['reason']),
        direction: data['direction'] === 'outbound' ? 'outbound' : 'inbound',
        ...(typeof data['workspaceCommit'] === 'string' ? { workspaceCommit: data['workspaceCommit'] } : {}),
      }))
    }
    if (action === 'entries' && method === 'POST') {
      await service.denyBoundary(ctx, 'sessions.entries.write', sessionId)
    }
    if (action === 'transcript' && method === 'PATCH') {
      await service.denyBoundary(ctx, 'sessions.transcript.edit', sessionId)
    }
    if (action === 'lease' && (method === 'POST' || method === 'PUT')) {
      await service.denyBoundary(ctx, 'sessions.lease.force', sessionId)
    }
    if (action === 'entries' && method === 'PATCH') {
      await service.denyBoundary(ctx, 'sessions.transcript.edit', sessionId)
    }
    if (action === 'shares' && method === 'POST') {
      const data = await body()
      return json(res, 201, await service.reportShare(ctx, sessionId, {
        watermark: str(data['watermark']),
        ...(typeof data['expiresInMinutes'] === 'number' ? { expiresInMinutes: data['expiresInMinutes'] } : {}),
      }))
    }
    if (action === 'shares' && method === 'DELETE') {
      return json(res, 200, await service.revokeShares(ctx, sessionId))
    }
  }
  const shareRevoke = /^\/sessions\/([^/]+)\/shares\/([^/]+)\/revoke$/.exec(subpath)
  if (shareRevoke !== null && method === 'POST') {
    return json(res, 200, await service.revokeShares(ctx, decodeURIComponent(shareRevoke[1] as string), decodeURIComponent(shareRevoke[2] as string)))
  }

  // ── 审计与合规 ────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/audit') {
    const filters: Record<string, string | undefined> = {
      source: query('source'),
      actor: query('actor'),
      action: query('action'),
      target: query('target'),
      sessionId: query('sessionId'),
      result: query('result'),
      evidence: query('evidence'),
      from: query('from'),
      to: query('to'),
    }
    return json(res, 200, await service.audit(filters, Number(query('limit') ?? 50), Number(query('cursor') ?? 0)))
  }
  if (method === 'GET' && subpath === '/audit/approval-chain') {
    return json(res, 200, service.approvalChain(String(query('callId') ?? '')))
  }
  if (method === 'POST' && subpath === '/audit/exports') {
    const data = await body()
    const filters: Record<string, string | undefined> = {}
    for (const key of ['source', 'actor', 'action', 'target', 'sessionId', 'result', 'evidence', 'from', 'to']) {
      if (typeof data[key] === 'string') filters[key] = String(data[key])
    }
    return json(res, 201, await service.createExport(ctx, filters))
  }
  if (method === 'GET' && subpath === '/audit/exports') return json(res, 200, service.listExports())
  const downloadMatch = /^\/audit\/exports\/([^/]+)\/download$/.exec(subpath)
  if (downloadMatch !== null && method === 'GET') {
    const result = await service.downloadExport(ctx, decodeURIComponent(downloadMatch[1] as string))
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="${result.fileName}"`,
      'cache-control': 'no-store',
    })
    res.end(result.content)
    return
  }
  if (method === 'DELETE' && subpath === '/audit') {
    await service.denyBoundary(ctx, 'audit.mutate', null)
  }
  if (method === 'GET' && subpath === '/reports/compliance') return json(res, 200, await service.complianceReport())
  if (method === 'GET' && subpath === '/reports/shares') return json(res, 200, service.shareReport())

  // ── 共享资源 ──────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/resources') return json(res, 200, service.listResources())
  if (method === 'POST' && subpath === '/resources') {
    const data = await body()
    return json(res, 201, await service.upsertResource(ctx, {
      name: str(data['name']),
      kind: resourceKind(data['kind']),
      version: str(data['version']),
    }))
  }
  const resourceMatch = /^\/resources\/([^/]+)$/.exec(subpath)
  if (resourceMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.upsertResource(ctx, {
      id: decodeURIComponent(resourceMatch[1] as string),
      name: str(data['name']),
      kind: resourceKind(data['kind']),
      version: str(data['version']),
      ...(data['status'] === 'offline' || data['status'] === 'published' ? { status: data['status'] } : {}),
    }))
  }
  if (method === 'PUT' && subpath === '/resources/policy') {
    const data = await body()
    return json(res, 200, await service.updateMountPolicy(ctx, pick(data, [
      'lockVersionByDefault',
      'allowFollowLatest',
      'allowedScopes',
    ])))
  }
  const impactMatch = /^\/resources\/([^/]+)\/impact$/.exec(subpath)
  if (impactMatch !== null && method === 'GET') {
    return json(res, 200, service.resourceImpact(decodeURIComponent(impactMatch[1] as string)))
  }
  const upgradeMatch = /^\/resources\/([^/]+)\/upgrade$/.exec(subpath)
  if (upgradeMatch !== null && method === 'POST') {
    const data = await body()
    return json(res, 200, await service.upgradeResource(ctx, decodeURIComponent(upgradeMatch[1] as string), {
      version: str(data['version']),
      acknowledge: data['acknowledge'] === true,
    }))
  }
  const mountMatch = /^\/resources\/([^/]+)\/mounts$/.exec(subpath)
  if (mountMatch !== null && method === 'POST') {
    const data = await body()
    return json(res, 201, await service.reportMount(ctx, decodeURIComponent(mountMatch[1] as string), {
      sessionId: str(data['sessionId']),
      ...(data['mode'] === 'follow-latest' || data['mode'] === 'locked' ? { mode: data['mode'] } : {}),
    }))
  }

  // ── 技能包（S1–S7）────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/skills') return json(res, 200, service.listSkills())
  if (method === 'POST' && subpath === '/skills') {
    const data = await body()
    return json(
      res,
      201,
      await service.createSkill(ctx, {
        version: str(data['version']),
        ...(typeof data['markdown'] === 'string' ? { markdown: data['markdown'] } : {}),
        ...(isRecord(data['files']) ? { files: stringRecord(data['files']) } : {}),
        ...(typeof data['displayName'] === 'string' ? { displayName: data['displayName'] } : {}),
        ...(typeof data['category'] === 'string' ? { category: data['category'] } : {}),
        ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
        ...(data['status'] === 'published' ? { status: 'published' as const } : {}),
        ...(isRecord(data['visibility']) ? { visibility: resourceVisibility(data['visibility']) } : {}),
        ...(isRecord(data['invocation']) ? { invocation: skillInvocation(data['invocation']) } : {}),
        ...(typeof data['message'] === 'string' ? { message: data['message'] } : {}),
      }),
    )
  }
  const skillMatch = /^\/skills\/([^/]+)$/.exec(subpath)
  if (skillMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(
      res,
      200,
      await service.updateSkill(ctx, decodeURIComponent(skillMatch[1] as string), {
        ...(typeof data['displayName'] === 'string' ? { displayName: data['displayName'] } : {}),
        ...(typeof data['description'] === 'string' ? { description: data['description'] } : {}),
        ...(data['whenToUse'] === null || typeof data['whenToUse'] === 'string' ? { whenToUse: data['whenToUse'] } : {}),
        ...(data['category'] === null || typeof data['category'] === 'string' ? { category: data['category'] } : {}),
        ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
        ...(data['status'] === 'draft' || data['status'] === 'published' || data['status'] === 'offline'
          ? { status: data['status'] }
          : {}),
        ...(isRecord(data['visibility']) ? { visibility: resourceVisibility(data['visibility']) } : {}),
        ...(isRecord(data['invocation']) ? { invocation: skillInvocation(data['invocation']) } : {}),
      }),
    )
  }
  const skillVersionsMatch = /^\/skills\/([^/]+)\/versions$/.exec(subpath)
  if (skillVersionsMatch !== null && method === 'POST') {
    const data = await body()
    return json(
      res,
      201,
      await service.publishSkillVersion(ctx, decodeURIComponent(skillVersionsMatch[1] as string), {
        version: str(data['version']),
        ...(typeof data['markdown'] === 'string' ? { markdown: data['markdown'] } : {}),
        ...(isRecord(data['files']) ? { files: stringRecord(data['files']) } : {}),
        ...(typeof data['message'] === 'string' ? { message: data['message'] } : {}),
        ...(data['acknowledge'] === true ? { acknowledge: true } : {}),
      }),
    )
  }
  const skillRollbackMatch = /^\/skills\/([^/]+)\/rollback$/.exec(subpath)
  if (skillRollbackMatch !== null && method === 'POST') {
    const data = await body()
    return json(
      res,
      200,
      await service.rollbackSkill(ctx, decodeURIComponent(skillRollbackMatch[1] as string), {
        version: str(data['version']),
        ...(data['acknowledge'] === true ? { acknowledge: true } : {}),
      }),
    )
  }
  const skillVerifyMatch = /^\/skills\/([^/]+)\/verify$/.exec(subpath)
  if (skillVerifyMatch !== null && method === 'GET') {
    return json(
      res,
      200,
      await service.verifySkill(
        ctx,
        decodeURIComponent(skillVerifyMatch[1] as string),
        query('version') === undefined ? undefined : String(query('version')),
      ),
    )
  }
  const skillContentMatch = /^\/skills\/([^/]+)\/versions\/([^/]+)\/content$/.exec(subpath)
  if (skillContentMatch !== null && method === 'GET') {
    return json(
      res,
      200,
      await service.skillVersionContent(
        ctx,
        decodeURIComponent(skillContentMatch[1] as string),
        decodeURIComponent(skillContentMatch[2] as string),
      ),
    )
  }

  // ── 专家 / 自定义 Agent（E2/E6）──────────────────────────────────────
  if (method === 'GET' && subpath === '/experts') return json(res, 200, service.listExperts())
  if (method === 'POST' && subpath === '/experts') {
    const data = await body()
    return json(
      res,
      201,
      await service.createExpert(ctx, {
        displayName: str(data['displayName']),
        ...(typeof data['name'] === 'string' ? { name: data['name'] } : {}),
        ...(typeof data['description'] === 'string' ? { description: data['description'] } : {}),
        ...(typeof data['whenToUse'] === 'string' ? { whenToUse: data['whenToUse'] } : {}),
        ...(typeof data['category'] === 'string' ? { category: data['category'] } : {}),
        ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
        ...(typeof data['ownerId'] === 'string' ? { ownerId: data['ownerId'] } : {}),
        ...(isRecord(data['visibility']) ? { visibility: expertVisibility(data['visibility']) } : {}),
        ...(typeof data['sortOrder'] === 'number' ? { sortOrder: data['sortOrder'] } : {}),
        ...(typeof data['featured'] === 'boolean' ? { featured: data['featured'] } : {}),
        config: expertConfig(data['config']),
      }),
    )
  }
  const expertMatch = /^\/experts\/([^/]+)$/.exec(subpath)
  if (expertMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(
      res,
      200,
      await service.updateExpert(ctx, decodeURIComponent(expertMatch[1] as string), {
        ...(typeof data['displayName'] === 'string' ? { displayName: data['displayName'] } : {}),
        ...(typeof data['description'] === 'string' ? { description: data['description'] } : {}),
        ...(typeof data['whenToUse'] === 'string' ? { whenToUse: data['whenToUse'] } : {}),
        ...(typeof data['category'] === 'string' ? { category: data['category'] } : {}),
        ...(Array.isArray(data['tags']) ? { tags: data['tags'].map(String) } : {}),
        ...(isRecord(data['visibility']) ? { visibility: expertVisibility(data['visibility']) } : {}),
        ...(typeof data['sortOrder'] === 'number' ? { sortOrder: data['sortOrder'] } : {}),
        ...(typeof data['featured'] === 'boolean' ? { featured: data['featured'] } : {}),
        ...(isRecord(data['config']) ? { config: expertConfig(data['config']) } : {}),
      }),
    )
  }
  if (expertMatch !== null && method === 'DELETE') {
    return json(res, 200, await service.deleteExpert(ctx, decodeURIComponent(expertMatch[1] as string)))
  }
  const expertPublishMatch = /^\/experts\/([^/]+)\/publish$/.exec(subpath)
  if (expertPublishMatch !== null && method === 'POST') {
    const data = await body()
    return json(
      res,
      200,
      await service.publishExpert(ctx, decodeURIComponent(expertPublishMatch[1] as string), {
        ...(typeof data['version'] === 'string' ? { version: data['version'] } : {}),
        ...(typeof data['message'] === 'string' ? { message: data['message'] } : {}),
        ...(isRecord(data['config']) ? { config: expertConfig(data['config']) } : {}),
        ...(isRecord(data['visibility']) ? { visibility: expertVisibility(data['visibility']) } : {}),
      }),
    )
  }
  const expertOfflineMatch = /^\/experts\/([^/]+)\/offline$/.exec(subpath)
  if (expertOfflineMatch !== null && method === 'POST') {
    return json(res, 200, await service.offlineExpert(ctx, decodeURIComponent(expertOfflineMatch[1] as string)))
  }
  const expertVisibilityMatch = /^\/experts\/([^/]+)\/visibility$/.exec(subpath)
  if (expertVisibilityMatch !== null && method === 'PUT') {
    const data = await body()
    return json(
      res,
      200,
      await service.setExpertVisibility(
        ctx,
        decodeURIComponent(expertVisibilityMatch[1] as string),
        isRecord(data) ? expertVisibility(data) : { allMembers: false, memberIds: [], teamIds: [] },
      ),
    )
  }
  const expertOrderMatch = /^\/experts\/([^/]+)\/order$/.exec(subpath)
  if (expertOrderMatch !== null && method === 'PUT') {
    const data = await body()
    return json(
      res,
      200,
      await service.setExpertOrder(ctx, decodeURIComponent(expertOrderMatch[1] as string), {
        ...(typeof data['sortOrder'] === 'number' ? { sortOrder: data['sortOrder'] } : {}),
        ...(typeof data['featured'] === 'boolean' ? { featured: data['featured'] } : {}),
      }),
    )
  }

  // ── 连接器 / MCP（M2–M7）─────────────────────────────────────────────
  if (method === 'GET' && subpath === '/connectors') return json(res, 200, service.listConnectors())
  if (method === 'POST' && subpath === '/connectors') {
    const data = await body()
    return json(res, 201, await service.createConnector(ctx, {
      name: str(data['name']),
      serverName: str(data['serverName']),
      transport: connectorTransport(data['transport']),
      ...(data['command'] === null || typeof data['command'] === 'string' ? { command: data['command'] } : {}),
      ...(Array.isArray(data['args']) ? { args: data['args'].map(String) } : {}),
      ...(data['cwd'] === null || typeof data['cwd'] === 'string' ? { cwd: data['cwd'] } : {}),
      ...(data['url'] === null || typeof data['url'] === 'string' ? { url: data['url'] } : {}),
      ...(Array.isArray(data['headerNames']) ? { headerNames: data['headerNames'].map(String) } : {}),
      ...(typeof data['toolCallTimeoutMs'] === 'number' ? { toolCallTimeoutMs: data['toolCallTimeoutMs'] } : {}),
      ...(isRecord(data['visibility']) ? { visibility: connectorVisibility(data['visibility']) } : {}),
    }))
  }
  const connectorMatch = /^\/connectors\/([^/]+)$/.exec(subpath)
  if (connectorMatch !== null && method === 'PATCH') {
    const data = await body()
    return json(res, 200, await service.updateConnector(ctx, decodeURIComponent(connectorMatch[1] as string), {
      ...(typeof data['name'] === 'string' ? { name: data['name'] } : {}),
      ...(data['command'] === null || typeof data['command'] === 'string' ? { command: data['command'] } : {}),
      ...(Array.isArray(data['args']) ? { args: data['args'].map(String) } : {}),
      ...(data['cwd'] === null || typeof data['cwd'] === 'string' ? { cwd: data['cwd'] } : {}),
      ...(data['url'] === null || typeof data['url'] === 'string' ? { url: data['url'] } : {}),
      ...(Array.isArray(data['headerNames']) ? { headerNames: data['headerNames'].map(String) } : {}),
      ...(typeof data['toolCallTimeoutMs'] === 'number' ? { toolCallTimeoutMs: data['toolCallTimeoutMs'] } : {}),
      ...(typeof data['enabled'] === 'boolean' ? { enabled: data['enabled'] } : {}),
      ...(isRecord(data['visibility']) ? { visibility: connectorVisibility(data['visibility']) } : {}),
    }))
  }
  if (connectorMatch !== null && method === 'DELETE') {
    return json(res, 200, await service.deleteConnector(ctx, decodeURIComponent(connectorMatch[1] as string)))
  }
  const connectorSecretMatch = /^\/connectors\/([^/]+)\/secret$/.exec(subpath)
  if (connectorSecretMatch !== null && method === 'PUT') {
    const data = await body()
    return json(res, 200, await service.setConnectorSecret(ctx, decodeURIComponent(connectorSecretMatch[1] as string), {
      ...(typeof data['token'] === 'string' ? { token: data['token'] } : {}),
      ...(isRecord(data['headers']) ? { headers: Object.fromEntries(Object.entries(data['headers']).map(([k, v]) => [k, String(v)])) } : {}),
    }))
  }
  const connectorProbeMatch = /^\/connectors\/([^/]+)\/probe$/.exec(subpath)
  if (connectorProbeMatch !== null && method === 'POST') {
    return json(res, 200, await service.probeConnector(ctx, decodeURIComponent(connectorProbeMatch[1] as string)))
  }
  const connectorConnectMatch = /^\/connectors\/([^/]+)\/connect$/.exec(subpath)
  if (connectorConnectMatch !== null && method === 'POST') {
    return json(res, 200, await service.connectConnector(ctx, decodeURIComponent(connectorConnectMatch[1] as string)))
  }
  const connectorDisconnectMatch = /^\/connectors\/([^/]+)\/disconnect$/.exec(subpath)
  if (connectorDisconnectMatch !== null && method === 'POST') {
    return json(res, 200, await service.disconnectConnector(ctx, decodeURIComponent(connectorDisconnectMatch[1] as string)))
  }
  const connectorRevokeMatch = /^\/connectors\/([^/]+)\/revoke$/.exec(subpath)
  if (connectorRevokeMatch !== null && method === 'POST') {
    return json(res, 200, await service.revokeConnector(ctx, decodeURIComponent(connectorRevokeMatch[1] as string)))
  }
  const connectorVisibilityMatch = /^\/connectors\/([^/]+)\/visibility$/.exec(subpath)
  if (connectorVisibilityMatch !== null && method === 'PUT') {
    const data = await body()
    return json(res, 200, await service.updateConnectorVisibility(
      ctx,
      decodeURIComponent(connectorVisibilityMatch[1] as string),
      connectorVisibility(data),
    ))
  }

  // ── 审批与产物 ────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/approvals') return json(res, 200, service.listApprovals(query('status')))
  if (method === 'POST' && subpath === '/approvals') {
    const data = await body()
    return json(res, 201, await service.reportApproval(ctx, {
      sessionId: str(data['sessionId']),
      callId: str(data['callId']),
      tool: str(data['tool']),
      trustLevel: trustLevel(data['trustLevel']),
      paramsSummary: str(data['paramsSummary']),
      ...(typeof data['target'] === 'string' ? { target: data['target'] } : {}),
      ...(data['highCompliance'] === true ? { highCompliance: true } : {}),
    }))
  }
  const approvalMatch = /^\/approvals\/([^/]+)\/decide$/.exec(subpath)
  if (approvalMatch !== null && method === 'POST') {
    const data = await body()
    return json(res, 200, await service.decideApproval(ctx, decodeURIComponent(approvalMatch[1] as string), {
      decision: data['decision'] === 'approve' ? 'approve' : 'deny',
      ...(typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
      ...(typeof data['resultSummary'] === 'string' ? { resultSummary: data['resultSummary'] } : {}),
    }))
  }
  if (method === 'POST' && subpath === '/approvals/sweep') {
    return json(res, 200, await service.sweepApprovals(ctx))
  }
  const bypassMatch = /^\/approvals\/([^/]+)\/bypass$/.exec(subpath)
  if (bypassMatch !== null && method === 'POST') {
    await service.denyBoundary(ctx, 'approvals.bypass', decodeURIComponent(bypassMatch[1] as string))
  }
  if (method === 'GET' && subpath === '/artifacts') return json(res, 200, await service.listArtifacts())
  if (method === 'POST' && subpath === '/artifacts') {
    const data = await body()
    return json(res, 201, await service.reportArtifact(ctx, {
      sessionId: str(data['sessionId']),
      digest: str(data['digest']),
      size: Number(data['size'] ?? 0),
      mime: str(data['mime']),
      ...(typeof data['id'] === 'string' ? { id: data['id'] } : {}),
    }))
  }
  if (method === 'PUT' && subpath === '/artifacts/policy') {
    const data = await body()
    return json(res, 200, await service.updateArtifactPolicy(ctx, pick(data, [
      'retentionDays',
      'quotaGiB',
      'presignedTtlSeconds',
      'authProxy',
    ])))
  }
  if (method === 'POST' && subpath === '/artifacts/cleanup') {
    const data = await body()
    return json(res, 200, await service.cleanup(
      ctx,
      data['kind'] === 'archived-sessions' ? 'archived-sessions' : 'artifacts',
      data['dryRun'] !== false,
    ))
  }

  // ── 系统与运维 ────────────────────────────────────────────────────────
  if (method === 'GET' && subpath === '/system') return json(res, 200, service.system())
  if (method === 'PUT' && subpath === '/system/state') {
    const data = await body()
    if (data['degraded'] !== 'normal' && data['degraded'] !== 'read-only' && data['degraded'] !== 'degraded') {
      throw new PobuddyError('BAD_REQUEST', 'degraded must be normal | read-only | degraded')
    }
    return json(res, 200, await service.updateSystemState(ctx, data['degraded']))
  }
  if (method === 'PUT' && subpath === '/system/settings') {
    const data = await body()
    return json(res, 200, await service.updateSettings(ctx, pick(data, [
      'auditRetentionDays',
      'workerBudgetCents',
      'sessionQueueLimit',
      'reconciliationThresholdPct',
      'featureFlags',
      'notificationTemplates',
    ])))
  }
  if (method === 'POST' && subpath === '/system/contracts') {
    const data = await body()
    if (!Array.isArray(data['checks'])) throw new PobuddyError('BAD_REQUEST', 'checks array is required')
    return json(res, 201, await service.createContractTest(ctx, {
      candidateVersion: str(data['candidateVersion']),
      checks: data['checks'].map((item) => {
        const check = item as Record<string, unknown>
        return { name: str(check['name']), ok: check['ok'] === true, detail: str(check['detail']) }
      }),
    }))
  }
  const contractUpgrade = /^\/system\/contracts\/([^/]+)\/upgrade$/.exec(subpath)
  if (contractUpgrade !== null && method === 'POST') {
    return json(res, 200, await service.upgradeDsh(ctx, decodeURIComponent(contractUpgrade[1] as string)))
  }
  if (method === 'GET' && subpath === '/boundary') {
    return json(res, 200, {
      boundary: ADMIN_BOUNDARIES,
      denied: [
        'POST /admin/api/sessions/:id/entries',
        'PATCH /admin/api/sessions/:id/transcript',
        'POST /admin/api/sessions/:id/lease',
        'DELETE /admin/api/audit',
        'POST /admin/api/approvals/:id/bypass',
      ],
      credentials: 'provider/OIDC/MCP 凭证明文不经过管理台；密钥只在网关或 Vault 内解析。',
    })
  }

  throw new PobuddyError('ADMIN_NOT_FOUND', `unknown admin route ${method} ${subpath}`)
}

function resolveAssets(options: AdminHttpOptions): AdminAssets {
  return typeof options.assets === 'function' ? options.assets() : options.assets
}

function sendAsset(
  res: ServerResponse,
  content: string,
  contentType: string,
  ui: boolean,
): void {
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(ui
      ? {
          'content-security-policy':
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        }
      : {}),
  })
  res.end(content)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function statusFor(code: string): number {
  switch (code) {
    case 'ADMIN_UNAUTHORIZED':
      return 401
    case 'ADMIN_FORBIDDEN':
    case 'ADMIN_POLICY_DENIED':
    case 'ATTACH_FORBIDDEN':
      return 403
    case 'ADMIN_NOT_FOUND':
    case 'STORE_SESSION_NOT_FOUND':
    case 'RESOURCE_NOT_FOUND':
    case 'SKILL_NOT_FOUND':
    case 'EXPERT_NOT_FOUND':
      return 404
    case 'RESOURCE_NOT_AUTHORIZED':
    case 'SKILL_NOT_AUTHORIZED':
    case 'SKILL_NOT_MOUNTED':
    case 'SKILL_SCRIPTS_DISABLED':
    case 'SKILL_EXECUTION_DISABLED':
    case 'EXPERT_NOT_AUTHORIZED':
      return 403
    case 'RESOURCE_OFFLINE':
    case 'SKILL_DISABLED':
    case 'SKILL_INTEGRITY_FAILED':
    case 'EXPERT_OFFLINE':
    case 'EXPERT_NOT_READY':
      return 409
    case 'ADMIN_CONFLICT':
      return 409
    case 'ADMIN_READ_ONLY':
      return 503
    case 'QUOTA_EXCEEDED':
      return 429
    default:
      return 400
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > JSON_LIMIT) throw new PobuddyError('BAD_REQUEST', 'request body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new PobuddyError('BAD_REQUEST', 'invalid JSON body')
  }
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization
  const raw = Array.isArray(header) ? header[0] : header
  if (raw !== undefined && raw.startsWith('Bearer ')) return raw.slice(7).trim()
  const direct = req.headers['x-pobuddy-admin-token']
  const value = Array.isArray(direct) ? direct[0] : direct
  return typeof value === 'string' && value.length > 0 ? value : null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function queryEntry(
  query: (key: string) => string | undefined,
  key: string,
): Record<string, string> {
  const value = query(key)
  return value === undefined || value.length === 0 ? {} : { [key]: value }
}

// 边界层只做键白名单裁剪；具体类型与校验交给 service 方法。
function pick(data: Record<string, unknown>, keys: readonly string[]): any {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (data[key] !== undefined) out[key] = data[key]
  }
  return out
}

function roleOf(value: unknown): AdminRole {
  return value === 'owner' || value === 'admin' || value === 'member' || value === 'viewer' ? value : 'viewer'
}

function trustLevel(value: unknown): TrustLevel {
  return value === 'trusted' || value === 'code' || value === 'device' ? value : 'device'
}

function workerKind(value: unknown): 'desktop' | 'headless' | 'ssh' | 'container' {
  return value === 'desktop' || value === 'headless' || value === 'ssh' || value === 'container' ? value : 'desktop'
}

function contractStatus(value: string): 'passed' | 'failed' | 'pending' {
  return value === 'passed' || value === 'failed' ? value : 'pending'
}

function quotaScope(value: unknown): 'org' | 'member' | 'session' | 'model' {
  return value === 'member' || value === 'session' || value === 'model' ? value : 'org'
}

function modelStatus(value: unknown): 'enabled' | 'deprecated' | 'disabled' {
  if (value === 'deprecated' || value === 'disabled') return value
  return 'enabled'
}

function resourceKind(value: unknown): 'skill' | 'knowledge' | 'prompt' {
  return value === 'knowledge' || value === 'prompt' ? value : 'skill'
}

function resourceVisibility(value: Record<string, unknown>): Partial<ResourceVisibility> {
  return {
    allMembers: value['allMembers'] === true,
    ...(Array.isArray(value['memberIds']) ? { memberIds: value['memberIds'].map(String) } : {}),
    ...(Array.isArray(value['teamIds']) ? { teamIds: value['teamIds'].map(String) } : {}),
  }
}

function skillInvocation(value: Record<string, unknown>): Partial<SkillInvocation> {
  return {
    ...(typeof value['modelInvocable'] === 'boolean' ? { modelInvocable: value['modelInvocable'] } : {}),
    ...(typeof value['userInvocable'] === 'boolean' ? { userInvocable: value['userInvocable'] } : {}),
  }
}

function stringRecord(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

function connectorTransport(value: unknown): 'stdio' | 'streamable-http' {
  return value === 'streamable-http' ? 'streamable-http' : 'stdio'
}

function connectorVisibility(value: unknown): Partial<ConnectorVisibility> {
  const record = isRecord(value) ? value : {}
  return {
    ...(typeof record['allMembers'] === 'boolean' ? { allMembers: record['allMembers'] } : {}),
    ...(Array.isArray(record['memberIds']) ? { memberIds: record['memberIds'].map(String) } : {}),
    ...(Array.isArray(record['teamIds']) ? { teamIds: record['teamIds'].map(String) } : {}),
  }
}

function expertVisibility(value: unknown): Partial<ExpertVisibility> {
  const record = isRecord(value) ? value : {}
  return {
    ...(typeof record['allMembers'] === 'boolean' ? { allMembers: record['allMembers'] } : {}),
    ...(Array.isArray(record['memberIds']) ? { memberIds: record['memberIds'].map(String) } : {}),
    ...(Array.isArray(record['teamIds']) ? { teamIds: record['teamIds'].map(String) } : {}),
  }
}

/** 专家配置只做键白名单裁剪；模型/工具/技能的真实性由 service 校验。 */
function expertConfig(value: unknown): ExpertConfigInput {
  const record = isRecord(value) ? value : {}
  return {
    ...(typeof record['modelId'] === 'string' ? { modelId: record['modelId'] } : {}),
    ...(typeof record['systemPrompt'] === 'string' ? { systemPrompt: record['systemPrompt'] } : {}),
    ...(Array.isArray(record['tools']) ? { tools: record['tools'].map(String) } : {}),
    ...(Array.isArray(record['skills']) ? { skills: record['skills'].map(String) } : {}),
    ...(Array.isArray(record['knowledge']) ? { knowledge: record['knowledge'].map(String) } : {}),
    ...(record['reasoningEffort'] === null || typeof record['reasoningEffort'] === 'string'
      ? { reasoningEffort: record['reasoningEffort'] }
      : {}),
    ...(typeof record['greeting'] === 'string' ? { greeting: record['greeting'] } : {}),
    ...(Array.isArray(record['starters']) ? { starters: record['starters'].map(String) } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 429 的 retry-after 优先用判定结果里的真实等待时间，缺失时退回 60 秒。 */
function retryAfterFromShape(shape: PobuddyErrorShape): number | undefined {
  if (!isRecord(shape.detail)) return undefined
  const direct = shape.detail['retryAfterSeconds']
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return Math.ceil(direct)
  const decision = shape.detail['decision']
  if (!isRecord(decision)) return undefined
  const fromDecision = decision['retryAfterSeconds']
  return typeof fromDecision === 'number' && Number.isFinite(fromDecision) && fromDecision > 0
    ? Math.ceil(fromDecision)
    : undefined
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded
  if (typeof raw === 'string' && raw.length > 0) return raw.split(',')[0]?.trim() ?? 'unknown'
  return req.socket.remoteAddress ?? 'unknown'
}

const failures = new Map<string, Failure>()

function applyLoginLimit(ip: string, options: AdminHttpOptions, log: (line: string) => void): void {
  const now = (options.now ?? Date.now)()
  const max = options.loginMaxAttempts ?? 10
  const windowMs = options.loginWindowMs ?? 60_000
  const key = createHash('sha256').update(ip).digest('hex').slice(0, 16)
  const current = failures.get(key)
  if (current !== undefined && current.resetAt > now && current.count >= max) {
    log(`admin.login.rate_limited ip=${key}`)
    throw new PobuddyError('QUOTA_EXCEEDED', 'too many login attempts; retry later')
  }
  if (current === undefined || current.resetAt <= now) failures.set(key, { count: 1, resetAt: now + windowMs })
  else failures.set(key, { count: current.count + 1, resetAt: current.resetAt })
}

function resetFailures(ip: string): void {
  const key = createHash('sha256').update(ip).digest('hex').slice(0, 16)
  failures.delete(key)
}
