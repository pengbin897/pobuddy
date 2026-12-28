import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Platform } from '@pobuddy/control-plane'
import { startTestPlatform, type TestPlatform } from './helpers.ts'

interface AdminResponse {
  status: number
  headers: Headers
  text: string
  json: any
}

async function adminFetch(
  platform: Platform,
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<AdminResponse> {
  const headers: Record<string, string> = {}
  if (init.token !== undefined) headers['authorization'] = `Bearer ${init.token}`
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

const OWNER = 'dev-owner-token'
const ADMIN = 'dev-admin-token'
const MEMBER = 'dev-member-token'
const VIEWER = 'dev-viewer-token'

describe('管理台 HTTP', () => {
  let test: TestPlatform
  let platform: Platform

  beforeAll(async () => {
    test = await startTestPlatform({ turns: [{ text: 'hello' }] })
    platform = test.platform
  })

  afterAll(async () => {
    await test.close()
  })

  it('/admin 下发静态 UI 且带严格 CSP，资源可独立加载', async () => {
    const page = await adminFetch(platform, '/admin')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('cache-control')).toBe('no-store')
    const csp = page.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(page.text).toContain('/admin/assets/app.js')
    expect(page.text).not.toContain('<script>')

    const script = await adminFetch(platform, '/admin/assets/app.js')
    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toContain('text/javascript')
    expect(script.text).toContain('pobuddy')
  })

  it('未认证 401；开发令牌可登录并返回权限与边界', async () => {
    const anonymous = await adminFetch(platform, '/admin/api/overview')
    expect(anonymous.status).toBe(401)
    expect(anonymous.json.error.code).toBe('ADMIN_UNAUTHORIZED')

    const meta = await adminFetch(platform, '/admin/api/auth/meta')
    expect(meta.status).toBe(200)
    expect(meta.json.devTokens).toBe(true)
    expect(meta.json.devAccounts.length).toBe(4)
    expect(meta.json.boundary.length).toBeGreaterThan(0)

    const login = await adminFetch(platform, '/admin/api/auth/login', {
      method: 'POST',
      body: { token: OWNER },
    })
    expect(login.status).toBe(200)
    expect(login.json.principal.role).toBe('owner')
    expect(login.json.permissions).toContain('policies:rollback')

    const bad = await adminFetch(platform, '/admin/api/auth/login', {
      method: 'POST',
      body: { token: 'not-a-token' },
    })
    expect(bad.status).toBe(401)
  })

  it('viewer 只读，写操作 403', async () => {
    const overview = await adminFetch(platform, '/admin/api/overview', { token: VIEWER })
    expect(overview.status).toBe(200)
    expect(overview.json.auditGrades).toBeDefined()

    const created = await adminFetch(platform, '/admin/api/members', {
      method: 'POST',
      token: VIEWER,
      body: { name: '越权成员', role: 'member' },
    })
    expect(created.status).toBe(403)
    expect(created.json.error.code).toBe('ADMIN_FORBIDDEN')

    const boundary = await adminFetch(platform, '/admin/api/boundary', { token: VIEWER })
    expect(boundary.status).toBe(200)
    expect(boundary.json.denied.length).toBe(5)
  })

  it('越权端点 403 并写入 boundary.denied 审计', async () => {
    const entries = await adminFetch(platform, '/admin/api/sessions/sess-x/entries', {
      method: 'POST',
      token: MEMBER,
      body: { type: 'user.message' },
    })
    expect(entries.status).toBe(403)

    const transcript = await adminFetch(platform, '/admin/api/sessions/sess-x/transcript', {
      method: 'PATCH',
      token: MEMBER,
      body: { text: 'rewrite' },
    })
    expect(transcript.status).toBe(403)

    const bypass = await adminFetch(platform, '/admin/api/approvals/appr-x/bypass', {
      method: 'POST',
      token: ADMIN,
      body: {},
    })
    expect(bypass.status).toBe(403)

    const revokeAudit = await adminFetch(platform, '/admin/api/audit', {
      method: 'DELETE',
      token: OWNER,
    })
    expect(revokeAudit.status).toBe(403)

    const audit = await adminFetch(platform, '/admin/api/audit?action=boundary.denied', { token: OWNER })
    expect(audit.status).toBe(200)
    expect(audit.json.total).toBeGreaterThanOrEqual(3)
    expect(audit.json.events[0].evidence).toBe('strong')
  })

  it('配额超限走 429 且不伪装上下文溢出', async () => {
    const quota = await adminFetch(platform, '/admin/api/quotas', {
      method: 'POST',
      token: OWNER,
      body: {
        scope: 'member',
        subject: 'u-chen',
        tokensPerMinute: 100,
        tokensPerDay: 1000,
        onExceed: 'reject-429',
      },
    })
    expect(quota.status).toBe(200)

    const check = await adminFetch(platform, '/admin/api/quotas/check', {
      method: 'POST',
      token: OWNER,
      body: { memberId: 'u-chen', sessionId: 'sess-q', model: 'prov-deepseek/deepseek-flash', tokens: 500 },
    })
    expect(check.status).toBe(429)
    expect(check.json.error.code).toBe('QUOTA_EXCEEDED')
    expect(check.headers.get('retry-after')).toBe('60')

    const forbidden = await adminFetch(platform, `/admin/api/quotas/${quota.json.id}`, {
      method: 'DELETE',
      token: MEMBER,
    })
    expect(forbidden.status).toBe(403)

    const removed = await adminFetch(platform, `/admin/api/quotas/${quota.json.id}`, {
      method: 'DELETE',
      token: OWNER,
    })
    expect(removed.status).toBe(200)
    expect(removed.json.deleted).toBe(true)

    const afterDelete = await adminFetch(platform, '/admin/api/quotas/check', {
      method: 'POST',
      token: OWNER,
      body: { memberId: 'u-chen', sessionId: 'sess-q', model: 'prov-deepseek/deepseek-flash', tokens: 500 },
    })
    expect(afterDelete.status).toBe(200)
    expect(afterDelete.json.decision.allowed).toBe(true)

    const missing = await adminFetch(platform, `/admin/api/quotas/${quota.json.id}`, {
      method: 'DELETE',
      token: OWNER,
    })
    expect(missing.status).toBe(404)
  })

  it('DLP 与 egress 检查在 HTTP 层可用', async () => {
    const dlp = await adminFetch(platform, '/admin/api/pep/dlp/test', {
      method: 'POST',
      token: MEMBER,
      body: { text: '-----BEGIN RSA PRIVATE KEY----- x', scope: 'context-pre' },
    })
    expect(dlp.status).toBe(200)
    expect(dlp.json.blocked).toBe(true)

    const egress = await adminFetch(platform, '/admin/api/pep/egress/check', {
      method: 'POST',
      token: MEMBER,
      body: { host: '192.168.1.5' },
    })
    expect(egress.status).toBe(200)
    expect(egress.json.allowed).toBe(false)
    expect(egress.json.privateHost).toBe(true)
  })

  it('只读降级后控制面拒绝新建会话，恢复后放行', async () => {
    const degraded = await adminFetch(platform, '/admin/api/system/state', {
      method: 'PUT',
      token: OWNER,
      body: { degraded: 'read-only' },
    })
    expect(degraded.status).toBe(200)
    expect(degraded.json.degraded).toBe('read-only')

    const rejected = await adminFetch(platform, '/sessions', {
      method: 'POST',
      body: { model: 'prov-deepseek/deepseek-flash', cwd: '/tmp/project' },
    })
    expect(rejected.status).toBe(503)
    expect(rejected.json.error.code).toBe('ADMIN_READ_ONLY')

    await adminFetch(platform, '/admin/api/system/state', {
      method: 'PUT',
      token: OWNER,
      body: { degraded: 'normal' },
    })
    const created = await adminFetch(platform, '/sessions', {
      method: 'POST',
      body: { model: 'prov-deepseek/deepseek-flash', cwd: '/tmp/project' },
    })
    expect(created.status).toBe(201)
  })

  it('local 会话默认被拒，开启个人模式后只返回弱投影', async () => {
    const denied = await adminFetch(platform, '/sessions', {
      method: 'POST',
      body: { model: 'prov-deepseek/deepseek-flash', cwd: '/tmp/project', owner: 'u-chen', executionMode: 'local' },
    })
    expect(denied.status).toBe(403)
    expect(denied.json.error.code).toBe('ADMIN_POLICY_DENIED')

    const policy = await adminFetch(platform, '/admin/api/policies/personal', {
      method: 'PUT',
      token: OWNER,
      body: { enabled: true, allowedMembers: ['u-chen'] },
    })
    expect(policy.status).toBe(200)

    const created = await adminFetch(platform, '/sessions', {
      method: 'POST',
      body: { model: 'prov-deepseek/deepseek-flash', cwd: '/tmp/project', owner: 'u-chen', executionMode: 'local' },
    })
    expect(created.status).toBe(201)
    const sessionId = created.json.sessionId as string

    const projection = await adminFetch(platform, `/admin/api/sessions/${sessionId}/projection`, { token: MEMBER })
    expect(projection.status).toBe(200)
    expect(projection.json.grade).toBe('weak')
    expect(projection.json.entries).toHaveLength(0)
    expect(projection.json.warning).toContain('弱投影')

    const stop = await adminFetch(platform, `/admin/api/sessions/${sessionId}/stop`, {
      method: 'POST',
      token: MEMBER,
    })
    expect(stop.status).toBe(200)
    const audit = await adminFetch(platform, '/admin/api/audit?action=session.stop', { token: OWNER })
    expect(audit.json.events[0].evidence).toBe('weak')
  })
})

describe('管理台 break-glass', () => {
  it('设置 token 后关闭开发令牌，仅该令牌可登录', async () => {
    const test = await startTestPlatform({
      turns: [{ text: 'hello' }],
      admin: { token: 'break-glass-secret' },
    })
    try {
      const meta = await adminFetch(test.platform, '/admin/api/auth/meta')
      expect(meta.status).toBe(200)
      expect(meta.json.devTokens).toBe(false)
      expect(meta.json.devAccounts).toHaveLength(0)

      const dev = await adminFetch(test.platform, '/admin/api/auth/login', {
        method: 'POST',
        body: { token: OWNER },
      })
      expect(dev.status).toBe(401)

      const glass = await adminFetch(test.platform, '/admin/api/auth/login', {
        method: 'POST',
        body: { token: 'break-glass-secret' },
      })
      expect(glass.status).toBe(200)
      expect(glass.json.principal.role).toBe('owner')
      expect(glass.json.principal.breakGlass).toBe(true)
    } finally {
      await test.close()
    }
  })
})
