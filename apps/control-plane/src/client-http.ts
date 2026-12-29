import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import {
  PERMISSION_PRESETS,
  PobuddyError,
  asSessionId,
  asSeq,
  isPermissionMode,
  permissionLabel,
  permissionModeOf,
  permissionPreset,
  toErrorShape,
  type Entry,
  type PermissionMode,
  type PobuddyErrorCode,
  type SessionDocument,
  type SessionId,
  type SessionStore,
  type UploadRecord,
} from '@pobuddy/protocol'
import type { UploadService } from '@pobuddy/attachments'
import type { WorkspaceService, WorkspaceView } from '@pobuddy/workspaces'
import type { ControlPlane } from './runtime.ts'
import { statusFor } from './http.ts'
import type {
  ExpertConfigInput,
  ExpertDraft,
  ExpertListPage,
  ExpertVersionView,
  MemberExpertView,
  MemberPermissionModeView,
  MemberResourceView,
  ResolvedExpert,
  ResourceMount,
  SessionExpertRef,
  SharedResource,
  SessionResourceRef,
} from '@pobuddy/governance'
import { resourceScopeOf } from '@pobuddy/governance'
import { ArtifactStoreError, type ArtifactRecord, type ArtifactStore } from '@pobuddy/artifact-store'
import type { ArtifactTicketSigner } from './artifact-ticket.ts'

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
  /** 是否接受图片输入；端侧据此决定该模型下图片能否提交。 */
  readonly supportsVision: boolean
}

export interface ClientConnectorSummary {
  readonly id: string
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly status: 'disconnected' | 'connected' | 'error'
  readonly toolCount: number
  readonly tools: readonly { readonly name: string; readonly title: string; readonly description: string }[]
  readonly credentialSet: boolean
  readonly lastProbeAt: string | null
}

/** 端侧身份 → 治理域请求上下文（写操作审计用）。 */
type ClientCtx = {
  principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
  requestId: string
}

export interface ClientGovernance {
  lookupMember(memberId: string): ClientMember | null
  clientAccounts(): { id: string; name: string; role: string }[]
  /** 部署里是否存在任何可用的视觉模型（meta 免身份，因此不看成员可见性）。 */
  anyModelSupportsVision(): boolean
  listMemberModels(memberId: string | null): {
    models: ClientModelView[]
    default: string | null
    note: string | null
  }
  listMemberConnectors(
    memberId: string | null,
    filter: 'all' | 'connected',
  ): { connectors: ClientConnectorSummary[]; note: string }
  disconnectMemberConnector(
    ctx: {
      principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
      requestId: string
    },
    connectorId: string,
  ): Promise<ClientConnectorSummary>
  /** 资源目录（S4/S5）：只返回已授权资源。 */
  listMemberResources(
    memberId: string,
    options: { filter?: 'all' | 'mounted'; sessionId?: string },
  ): Promise<{ resources: MemberResourceView[]; note: string }>
  /** 内置技能免挂载即进目录（design §0.2）；建会话前据此决定是否声明 `skill`。 */
  builtinSkills(): readonly SharedResource[]
  skillExecutionEnabled(): boolean
  memberResourceDetail(
    memberId: string,
    resourceId: string,
    sessionId?: string,
  ): { resource: SharedResource; visibilityNote: string; mounted: boolean }
  resolveSkillSelection(
    ctx: {
      principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
      requestId: string
    },
    memberId: string,
    selection: readonly string[],
  ): Promise<readonly SharedResource[]>
  mountSkillsOnCreate(
    ctx: {
      principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
      requestId: string
    },
    sessionId: string,
    selection: readonly SharedResource[],
    mode?: 'locked' | 'follow-latest',
  ): Promise<ResourceMount[]>
  mountResource(
    ctx: {
      principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
      requestId: string
    },
    resourceId: string,
    input: { sessionId: string; mode?: 'locked' | 'follow-latest' },
  ): Promise<MemberResourceView>
  unmountResource(
    ctx: {
      principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
      requestId: string
    },
    sessionId: string,
    resourceId: string,
  ): Promise<{ removed: number }>
  sessionResourceRefs(sessionId: string): SessionResourceRef[]
  /** 专家目录（E4）：我的/广场、领域筛选、分页；未授权不返回。 */
  listMemberExperts(
    memberId: string,
    options: { filter?: 'mine' | 'all'; category?: string; q?: string; limit?: number; cursor?: string },
  ): Promise<ExpertListPage>
  memberExpertDetail(
    memberId: string,
    expertId: string,
  ): Promise<{
    expert: MemberExpertView
    systemPrompt: string | null
    versions: readonly ExpertVersionView[]
    visibilityNote: string
  }>
  /** 创建会话前的专家解析（E3/E7/E8）；失败已审计。 */
  resolveExpertForSession(ctx: ClientCtx, memberId: string, expertId: string): Promise<ResolvedExpert>
  /** 创建会话后的专家统计、技能挂载与审计。 */
  bindExpertOnCreate(ctx: ClientCtx, sessionId: string, memberId: string, resolved: ResolvedExpert): Promise<void>
  /** 对话生成专家草稿（E5）；只回显不落库。 */
  generateExpertDraft(
    memberId: string,
    input: { description: string; modelId?: string },
  ): Promise<{ draft: ExpertDraft; modelId: string; note: string }>
  createMemberExpert(
    ctx: ClientCtx,
    input: {
      name?: string
      displayName: string
      description?: string
      whenToUse?: string
      category?: string
      tags?: readonly string[]
      config: ExpertConfigInput
    },
  ): Promise<MemberExpertView>
  updateMemberExpert(
    ctx: ClientCtx,
    expertId: string,
    patch: {
      displayName?: string
      description?: string
      whenToUse?: string
      category?: string
      tags?: readonly string[]
      config?: ExpertConfigInput
    },
  ): Promise<MemberExpertView>
  expertRefOf(binding: { id: string; version: string } | undefined): SessionExpertRef | null
  /** 产物下载票据 TTL（治理域 `artifactPolicy.presignedTtlSeconds`）。 */
  artifactTicketTtlSeconds(): number
  /** 下载审计；实现可省略（例如最小化部署）。 */
  recordArtifactDownload?(input: {
    readonly memberId: string
    readonly artifactId: string
    readonly sessionId: string
    readonly bytes: number
    readonly via: 'ticket' | 'session'
  }): Promise<void>
  isReadOnly(): boolean
  /** 工具执行功能开关；关闭时端侧不能为会话自动声明工具。 */
  toolExecutionEnabled(): boolean
  /** 权限模式菜单（设计 §5.6）：按角色与合规等级给出可选项。 */
  permissionModesFor(role: ClientMember['role'], complianceTier?: 'standard' | 'high'): MemberPermissionModeView[]
  /** 会话合规等级（full-access 收紧依据）。 */
  sessionComplianceTier(sessionId: string): 'standard' | 'high'
  /** 切权门禁：策略不允许时抛 `PERMISSION_MODE_DENIED` 并审计。 */
  assertPermissionChange(input: {
    readonly sessionId: string
    readonly owner: string | null
    readonly role: ClientMember['role']
    readonly mode: PermissionMode
    readonly complianceTier: 'standard' | 'high'
  }): Promise<void>
  /** 切权成功审计（`session.permission.change`）。 */
  recordPermissionChange(
    ctx: ClientCtx,
    input: {
      readonly sessionId: string
      readonly previous: PermissionMode
      readonly mode: PermissionMode
      readonly reason?: string
    },
  ): Promise<void>
}

export interface ClientHttpOptions {
  readonly plane: ControlPlane
  readonly store: SessionStore
  readonly governance: ClientGovernance
  /** 服务端工作区根：只用于路径脱敏，不下发端侧。 */
  readonly workspace: string
  /** 工作区服务（设计 §4）：列表/创建/改名/删除与会话 cwd 解析。 */
  readonly workspaces: WorkspaceService
  /** 附件服务（设计 §6）：提供时启用上传与附件上下文装配。 */
  readonly uploads?: UploadService
  readonly envLabel: string
  readonly version: string
  readonly artifacts?: {
    readonly store: ArtifactStore
    readonly tickets: ArtifactTicketSigner
  }
  /**
   * Office 工具与 Spec 预览：启用时端侧建会话自动声明这些工具，
   * 并允许 owner 读取产物预览（只返回 HTML，不暴露存储路径）。
   */
  readonly office?: {
    readonly toolNames: readonly string[]
    readonly preview: (input: {
      readonly sessionId: string
      readonly artifactId: string
    }) => Promise<{ readonly html: string; readonly title: string; readonly kind: string; readonly version: number }>
  }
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
  /** 会话绑定的专家（E3）；未绑定为 null。 */
  readonly expert: SessionExpertRef | null
  /** 会话挂载的资源（技能等）；端侧侧栏与升级提示用。 */
  readonly resources: readonly SessionResourceRef[]
  /** 工作区归属（设计 §4.5）；旧会话或损坏归属为 null。 */
  readonly workspaceId: string | null
  readonly workspaceName: string | null
  /** 文档记录了工作区但路径对不上：按损坏处理，端侧归入未分组。 */
  readonly workspaceMissing: boolean
  /** 权限模式（设计 §5）：创建后只能通过切权 API 修改。 */
  readonly permissionMode: PermissionMode
  readonly permissionLabel: string
  /** 执行面是否真正拦截：工具执行已启用且本会话声明了工具。 */
  readonly permissionEnforced: boolean
}

const MAX_INPUT_CHARS = 8_000
const MAX_TITLE_CHARS = 40
const DEFAULT_PAGE = 50
const MAX_PAGE = 100
const MAX_ENTRY_PAGE = 100
const TITLE_SCAN = 200

/**
 * Office 会话提示（dsh `skill-office` 的精简替代）：工具声明之外再给模型一条
 * 明确的工作流，避免它把「生成文档」理解成输出 python-docx / python-pptx 代码。
 */
const OFFICE_AGENT_GUIDE = [
  '当用户要求生成 PowerPoint、Word 或 Excel 文档（如汇报材料、通知、统计表）时，优先使用 office.* 工具直接产出可下载文件：',
  'office.begin 建草稿 → office.write 用 JSON Pointer 填内容 → office.render 生成产物，按 lint 反馈修正。',
  '不要输出 python-docx / python-pptx / openpyxl 代码；没有 artifactId 时不要声称文件已经生成。',
].join('')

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
        features: {
          attachments: options.uploads !== undefined,
          workspaces: true,
          // 部署层面是否存在视觉模型；具体模型是否接受图片由 /app/api/models 给出。
          vision: options.governance.anyModelSupportsVision(),
          artifacts: options.artifacts !== undefined,
          office: options.office !== undefined,
          officePreview: options.office !== undefined,
          execHost: false,
          approvals: false,
          multiUser: false,
          connectors: true,
          skills: true,
          experts: true,
          permissions: true,
        },
        workspaceLabel: '测试工作区',
        permissionModes: PERMISSION_PRESETS.map((preset) => ({
          id: preset.id,
          label: preset.label,
          description: preset.description,
          requiresConfirm: preset.requiresConfirm,
          riskNote: preset.riskNote,
        })),
        limits: {
          maxInputChars: MAX_INPUT_CHARS,
          ...(options.uploads === undefined
            ? {}
            : {
                upload: {
                  maxFileBytes: options.uploads.currentLimits.maxFileBytes,
                  maxImageBytes: options.uploads.currentLimits.maxImageBytes,
                  maxArchiveBytes: options.uploads.currentLimits.maxArchiveBytes,
                  maxMessageBytes: options.uploads.currentLimits.maxMessageBytes,
                  maxPerMessage: options.uploads.currentLimits.maxPerMessage,
                  memberQuotaBytes: options.uploads.currentLimits.memberQuotaBytes,
                  vision: options.governance.anyModelSupportsVision(),
                  kinds: ['text', 'image', 'office', 'archive'],
                },
              }),
        },
      })
    }

    const artifactMatch = /^\/app\/api\/artifacts\/([^/]+)(?:\/(ticket|content|preview))?$/.exec(path)
    if (artifactMatch !== null) return await handleArtifactRoute(req, res, url, options, artifactMatch)

    const member = requireMember(req, options)

    if (path === '/app/api/permissions' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId')
      let complianceTier: 'standard' | 'high' = 'standard'
      if (sessionId !== null && sessionId.length > 0) {
        const ownedSession = asSessionId(sessionId)
        await assertOwned(ownedSession, member, options)
        complianceTier = options.governance.sessionComplianceTier(ownedSession)
      }
      return json(res, 200, {
        modes: options.governance.permissionModesFor(member.role, complianceTier),
        // 部署级执行面开关：关闭时端侧明确显示"执行面未启用"，不宣称已拦截。
        enforced: options.governance.toolExecutionEnabled(),
      })
    }

    // 工作区（设计 §4.4）：列表/创建/改名/软删除；路径不下发端侧。
    if (path === '/app/api/workspaces') {
      if (req.method === 'GET') {
        return json(res, 200, { workspaces: await workspaceViews(member, options) })
      }
      if (req.method === 'POST') {
        await assertWritable(member, options, 'create workspace')
        const body = (await readJson(req)) as Record<string, unknown>
        const name = typeof body['name'] === 'string' ? body['name'] : undefined
        const workspace = await options.workspaces.create(member.id, name)
        return json(res, 201, options.workspaces.view(workspace, { sessionCount: 0, lastActiveAt: null }))
      }
      throw new PobuddyError('NOT_IMPLEMENTED', `unsupported route ${req.method} ${path}`)
    }

    const workspaceMatch = /^\/app\/api\/workspaces\/([^/]+)$/.exec(path)
    if (workspaceMatch !== null) {
      const workspaceId = decodeURIComponent(workspaceMatch[1] as string)
      await assertWritable(member, options, 'update workspace')
      if (req.method === 'PATCH') {
        const body = (await readJson(req)) as Record<string, unknown>
        const name = typeof body['name'] === 'string' ? body['name'] : ''
        const updated = await options.workspaces.rename(member.id, workspaceId, name)
        const counts = await workspaceCounts(member.id, options)
        return json(
          res,
          200,
          options.workspaces.view(updated, {
            sessionCount: counts.get(updated.id)?.sessionCount ?? 0,
            lastActiveAt: counts.get(updated.id)?.lastActiveAt ?? null,
            available: await options.workspaces.isAvailable(updated),
          }),
        )
      }
      if (req.method === 'DELETE') {
        await options.workspaces.remove(member.id, workspaceId)
        return json(res, 200, { deleted: true })
      }
      throw new PobuddyError('NOT_IMPLEMENTED', `unsupported route ${req.method} ${path}`)
    }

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
          supportsVision: model.supportsVision,
        })),
        default: catalog.default,
        note: catalog.note,
      })
    }

    // 连接器（M6）：未授权不返回；断开即时生效。
    if (path === '/app/api/connectors' && req.method === 'GET') {
      const filter = url.searchParams.get('filter') === 'connected' ? 'connected' : 'all'
      return json(res, 200, options.governance.listMemberConnectors(member.id, filter))
    }

    const connectorMatch = /^\/app\/api\/connectors\/([^/]+)\/disconnect$/.exec(path)
    if (connectorMatch !== null && req.method === 'POST') {
      await assertWritable(member, options, 'disconnect connector')
      const connector = await options.governance.disconnectMemberConnector(
        {
          principal: { id: member.id, name: member.name, role: member.role, email: null, breakGlass: false },
          requestId: randomUUID(),
        },
        decodeURIComponent(connectorMatch[1] as string),
      )
      return json(res, 200, connector)
    }

    // 专家目录（E4）：我的 = 本人创建（含草稿）；广场 = 已发布且授权。
    if (path === '/app/api/experts' && req.method === 'GET') {
      const filter = url.searchParams.get('filter') === 'mine' ? 'mine' : 'all'
      const category = url.searchParams.get('category')
      const q = url.searchParams.get('q')
      const limitRaw = Number(url.searchParams.get('limit') ?? 20)
      const cursor = url.searchParams.get('cursor')
      return json(
        res,
        200,
        await options.governance.listMemberExperts(member.id, {
          filter,
          ...(category === null || category.length === 0 ? {} : { category }),
          ...(q === null || q.length === 0 ? {} : { q }),
          limit: Number.isFinite(limitRaw) ? limitRaw : 20,
          ...(cursor === null || cursor.length === 0 ? {} : { cursor }),
        }),
      )
    }

    // 对话生成专家草稿（E5）：只回显，不落库、不自动发布。
    if (path === '/app/api/experts/draft' && req.method === 'POST') {
      await assertWritable(member, options, 'generate expert draft')
      const body = (await readJson(req)) as Record<string, unknown>
      const description = typeof body['description'] === 'string' ? body['description'].trim() : ''
      if (description.length === 0) throw new PobuddyError('BAD_REQUEST', 'description is required')
      const modelId = typeof body['modelId'] === 'string' ? body['modelId'].trim() : ''
      return json(
        res,
        200,
        await options.governance.generateExpertDraft(member.id, {
          description,
          ...(modelId.length === 0 ? {} : { modelId }),
        }),
      )
    }

    if (path === '/app/api/experts' && req.method === 'POST') {
      await assertWritable(member, options, 'create expert')
      const body = (await readJson(req)) as Record<string, unknown>
      const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
      if (displayName.length === 0) throw new PobuddyError('BAD_REQUEST', 'displayName is required')
      return json(
        res,
        201,
        await options.governance.createMemberExpert(clientCtx(member), {
          displayName,
          ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
          ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
          ...(typeof body['whenToUse'] === 'string' ? { whenToUse: body['whenToUse'] } : {}),
          ...(typeof body['category'] === 'string' ? { category: body['category'] } : {}),
          ...(Array.isArray(body['tags']) ? { tags: body['tags'].map(String) } : {}),
          config: expertConfigFromBody(body),
        }),
      )
    }

    const expertMatch = /^\/app\/api\/experts\/([^/]+)$/.exec(path)
    if (expertMatch !== null && req.method === 'GET') {
      return json(
        res,
        200,
        await options.governance.memberExpertDetail(member.id, decodeURIComponent(expertMatch[1] as string)),
      )
    }
    if (expertMatch !== null && req.method === 'PATCH') {
      await assertWritable(member, options, 'update expert')
      const body = (await readJson(req)) as Record<string, unknown>
      return json(
        res,
        200,
        await options.governance.updateMemberExpert(
          clientCtx(member),
          decodeURIComponent(expertMatch[1] as string),
          {
            ...(typeof body['displayName'] === 'string' ? { displayName: body['displayName'] } : {}),
            ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
            ...(typeof body['whenToUse'] === 'string' ? { whenToUse: body['whenToUse'] } : {}),
            ...(typeof body['category'] === 'string' ? { category: body['category'] } : {}),
            ...(Array.isArray(body['tags']) ? { tags: body['tags'].map(String) } : {}),
            ...(body['config'] !== null && typeof body['config'] === 'object' && !Array.isArray(body['config'])
              ? { config: expertConfigFromBody(body['config'] as Record<string, unknown>) }
              : {}),
          },
        ),
      )
    }

    // 资源目录（S4/S5）：只返回已发布且授权的资源；未授权按不存在处理。
    if (path === '/app/api/resources' && req.method === 'GET') {
      const filter = url.searchParams.get('filter') === 'mounted' ? 'mounted' : 'all'
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId !== null && sessionId.length > 0) await assertOwned(asSessionId(sessionId), member, options)
      return json(
        res,
        200,
        await options.governance.listMemberResources(member.id, {
          filter,
          ...(sessionId === null || sessionId.length === 0 ? {} : { sessionId }),
        }),
      )
    }

    const resourceDetailMatch = /^\/app\/api\/resources\/([^/]+)$/.exec(path)
    if (resourceDetailMatch !== null && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId !== null && sessionId.length > 0) await assertOwned(asSessionId(sessionId), member, options)
      const detail = options.governance.memberResourceDetail(
        member.id,
        decodeURIComponent(resourceDetailMatch[1] as string),
        sessionId === null || sessionId.length === 0 ? undefined : sessionId,
      )
      return json(res, 200, {
        resource: projectResourceDetail(detail.resource),
        visibilityNote: detail.visibilityNote,
        mounted: detail.mounted,
      })
    }

    const resourceMountMatch = /^\/app\/api\/resources\/([^/]+)\/mount$/.exec(path)
    if (resourceMountMatch !== null && req.method === 'POST') {
      await assertWritable(member, options, 'mount resource')
      const body = (await readJson(req)) as Record<string, unknown>
      const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : ''
      if (sessionId.length === 0) throw new PobuddyError('BAD_REQUEST', 'sessionId is required')
      const mode =
        body['mode'] === 'follow-latest' ? 'follow-latest' : body['mode'] === 'locked' ? 'locked' : undefined
      const view = await options.governance.mountResource(
        clientCtx(member),
        decodeURIComponent(resourceMountMatch[1] as string),
        { sessionId, ...(mode === undefined ? {} : { mode }) },
      )
      return json(res, 200, view)
    }

    const resourceUnmountMatch = /^\/app\/api\/resources\/([^/]+)\/unmount$/.exec(path)
    if (resourceUnmountMatch !== null && req.method === 'POST') {
      await assertWritable(member, options, 'unmount resource')
      const body = (await readJson(req)) as Record<string, unknown>
      const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : ''
      if (sessionId.length === 0) throw new PobuddyError('BAD_REQUEST', 'sessionId is required')
      return json(
        res,
        200,
        await options.governance.unmountResource(
          clientCtx(member),
          sessionId,
          decodeURIComponent(resourceUnmountMatch[1] as string),
        ),
      )
    }

    if (path === '/app/api/sessions') {
      if (req.method === 'POST') {
        await assertWritable(member, options, 'create')
        const body = (await readJson(req)) as Record<string, unknown>
        const requestModel = typeof body['model'] === 'string' ? body['model'].trim() : ''
        const expertId = typeof body['expertId'] === 'string' ? body['expertId'].trim() : ''
        if (expertId.length === 0 && requestModel.length === 0) {
          throw new PobuddyError('BAD_REQUEST', 'model is required')
        }
        const rawTitle = typeof body['title'] === 'string' ? body['title'].trim() : ''
        const permissionRaw = body['permissionMode']
        if (
          permissionRaw !== undefined &&
          permissionRaw !== null &&
          permissionRaw !== '' &&
          !isPermissionMode(permissionRaw)
        ) {
          throw new PobuddyError('PERMISSION_MODE_INVALID', 'permissionMode must be default or full-access')
        }
        const permissionMode: PermissionMode | undefined = isPermissionMode(permissionRaw) ? permissionRaw : undefined
        const workspaceRaw = typeof body['workspaceId'] === 'string' ? body['workspaceId'].trim() : ''
        // 工作区先解析：创建会话的 cwd 只能来自工作区，客户端不能直接传路径。
        const workspace = await options.workspaces.resolveForSession(
          member.id,
          workspaceRaw.length === 0 ? undefined : workspaceRaw,
        )
        await options.workspaces.ensureDirectory(workspace)
        const skillSelection = Array.isArray(body['skills']) ? body['skills'].map(String).filter((id) => id.length > 0) : []
        const mode = body['skillMode'] === 'follow-latest' ? 'follow-latest' : body['skillMode'] === 'locked' ? 'locked' : undefined
        const ctx = clientCtx(member)
        // 专家解析先于落库：模型、工具、技能与配额全部校验通过才创建会话（E3/E7/E8）。
        const expert =
          expertId.length === 0
            ? null
            : await options.governance.resolveExpertForSession(ctx, member.id, expertId)
        // 先校验技能授权，再落会话：避免创建出「声明了 skill 却没有挂载」的半成品。
        const explicitSkills =
          skillSelection.length === 0
            ? []
            : await options.governance.resolveSkillSelection(ctx, member.id, skillSelection)
        const skills: SharedResource[] = expert === null ? [...explicitSkills] : [...expert.skills]
        for (const skill of explicitSkills) {
          if (!skills.some((item) => item.id === skill.id)) skills.push(skill)
        }
        const tools: string[] = expert === null ? [] : [...expert.version.config.tools]
        const model = expert === null ? requestModel : expert.version.config.modelId
        let systemPrompt = expert === null ? undefined : expert.version.config.systemPrompt
        const modelSupportsTools = options.governance
          .listMemberModels(member.id)
          .models.some((item) => item.id === model && item.supportsTools)
        // 对话页不提供工具选择：Office 已启用时，为支持工具调用的模型自动声明，
        // 让模型直接生成文档而不是输出 python-docx 代码。功能开关关闭时不加，
        // 避免把「工具执行被禁用」变成建会话失败。
        if (expert === null && options.office !== undefined && options.governance.toolExecutionEnabled()) {
          if (modelSupportsTools) {
            for (const tool of options.office.toolNames) {
              if (!tools.includes(tool)) tools.push(tool)
            }
            // 只登记部分 office.* 时不要给完整工作流提示，避免引用未声明的工具。
            if (['office.begin', 'office.write', 'office.render'].every((tool) => options.office?.toolNames.includes(tool))) {
              systemPrompt = OFFICE_AGENT_GUIDE
            }
          }
        }
        // 内置技能免挂载即进目录（design §0.2）：有内置技能就声明 `skill`，
        // 否则模型看不到可用技能。不支持工具调用的模型、工具执行开关或技能开关关闭时
        // 都不声明——否则建会话会被门禁直接拒绝。
        const hasBuiltinSkills =
          modelSupportsTools &&
          options.governance.toolExecutionEnabled() &&
          options.governance.skillExecutionEnabled() &&
          options.governance.builtinSkills().length > 0
        if ((skills.length > 0 || hasBuiltinSkills) && !tools.includes('skill')) tools.push('skill')
        const title = rawTitle.length > 0 ? rawTitle.slice(0, 60) : expert?.profile.displayName
        const summary = await options.plane.createSession({
          owner: member.id,
          agent: {
            model,
            cwd: workspace.path,
            tools,
            ...(systemPrompt === undefined ? {} : { systemPrompt }),
          },
          ...(title === undefined ? {} : { title }),
          ...(permissionMode === undefined ? {} : { permissionMode }),
          workspaceId: workspace.id,
          ...(expert === null ? {} : { expert: { id: expert.profile.id, version: expert.version.version } }),
        })
        // 读回校验归属（设计 §4.5）：路径不一致属于损坏，拒绝继续而不是静默归组。
        if (summary.document.agent.cwd !== workspace.path) {
          throw new PobuddyError('WORKSPACE_PATH_UNAVAILABLE', '工作区路径校验失败，请重新创建工作区')
        }
        if (expert !== null) {
          await options.governance.bindExpertOnCreate(ctx, summary.document.sessionId, member.id, expert)
        }
        const remainingSkills =
          expert === null
            ? skills
            : skills.filter((skill) => !expert.skills.some((item) => item.id === skill.id))
        if (remainingSkills.length > 0) {
          await options.governance.mountSkillsOnCreate(ctx, summary.document.sessionId, remainingSkills, mode)
        }
        const projected = await projectSummary(summary.document, summary.headSeq, member, options)
        return json(res, 201, projected)
      }
      if (req.method === 'GET') {
        return listSessions(url, res, member, options)
      }
      throw new PobuddyError('NOT_IMPLEMENTED', `unsupported route ${req.method} ${path}`)
    }

    // 附件（设计 §6.3）：上传、列表、内容、提取文本与删除。
    const uploadMatch = /^\/app\/api\/sessions\/([^/]+)\/uploads(?:\/([^/]+)(?:\/(content|extract))?)?$/.exec(path)
    if (uploadMatch !== null && options.uploads !== undefined) {
      const uploads = options.uploads
      const sessionForUpload = asSessionId(decodeURIComponent(uploadMatch[1] as string))
      await assertOwned(sessionForUpload, member, options)
      const uploadId = uploadMatch[2] === undefined ? null : decodeURIComponent(uploadMatch[2])
      const action = uploadMatch[3]

      if (uploadId === null) {
        if (req.method === 'GET') {
          return json(res, 200, {
            uploads: (await uploads.list(sessionForUpload, member.id)).map(projectUpload),
          })
        }
        if (req.method === 'POST') {
          await assertWritable(member, options, 'upload attachment')
          const name = url.searchParams.get('name') ?? 'file'
          const declared = url.searchParams.get('declaredType') ?? header(req, 'content-type')
          const result = await uploads.receive({
            sessionId: sessionForUpload,
            owner: member.id,
            name,
            ...(declared.length === 0 ? {} : { declaredMime: declared }),
            stream: req,
          })
          return json(res, 201, {
            upload: { ...projectUpload(result.record), deduplicated: result.deduplicated },
          })
        }
        throw new PobuddyError('NOT_IMPLEMENTED', `unsupported route ${req.method} ${path}`)
      }

      if (action === 'content' && req.method === 'GET') {
        const record = await uploads.require(member.id, sessionForUpload, uploadId)
        const filePath = await uploads.contentPath(record)
        const info = await stat(filePath)
        const base = record.mime.split(';')[0]?.trim().toLowerCase() ?? ''
        const inline = url.searchParams.get('inline') === '1' && /^image\/(png|jpeg|gif|webp)$/.test(base)
        res.writeHead(200, {
          'content-type': record.mime,
          'content-length': String(info.size),
          'content-disposition': contentDisposition(record.name, inline),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        })
        await pipeline(createReadStream(filePath), res).catch(() => undefined)
        return true
      }

      if (action === 'extract' && req.method === 'GET') {
        const record = await uploads.require(member.id, sessionForUpload, uploadId)
        const text = await uploads.readExtract(record)
        if (text === null) throw new PobuddyError('UPLOAD_NOT_FOUND', '该附件没有可预览的提取文本')
        const body = Buffer.from(text, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(body.byteLength),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(body)
        return true
      }

      if (action === undefined && req.method === 'GET') {
        const record = await uploads.require(member.id, sessionForUpload, uploadId)
        return json(res, 200, { upload: projectUpload(record) })
      }

      if (action === undefined && req.method === 'DELETE') {
        await assertWritable(member, options, 'delete attachment')
        await uploads.deleteStaged(member.id, sessionForUpload, uploadId)
        return json(res, 200, { deleted: true })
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

      // 切权（设计 §5.6）：文档立即更新；活跃内核在 next turn 前重建，进行中的调用不受影响。
      if (action === 'permission' && req.method === 'POST') {
        await assertWritable(member, options, 'change permission mode')
        const body = (await readJson(req)) as Record<string, unknown>
        const target = body['mode']
        if (!isPermissionMode(target)) {
          throw new PobuddyError('PERMISSION_MODE_INVALID', 'mode must be default or full-access')
        }
        const preset = permissionPreset(target)
        if (preset.requiresConfirm && body['confirm'] !== true) {
          throw new PobuddyError('PERMISSION_CONFIRM_REQUIRED', `${preset.label} requires explicit confirmation`)
        }
        const current = await options.store.readDocument(sessionId)
        if (current.status !== 'active') {
          throw new PobuddyError('BAD_REQUEST', `session ${sessionId} is ${current.status}`)
        }
        const previous = permissionModeOf(current)
        if (previous !== target) {
          await options.governance.assertPermissionChange({
            sessionId,
            owner: current.owner,
            role: member.role,
            mode: target,
            complianceTier: options.governance.sessionComplianceTier(sessionId),
          })
          const updated = await options.plane.setPermissionMode(sessionId, target)
          await options.governance.recordPermissionChange(clientCtx(member), {
            sessionId,
            previous,
            mode: target,
          })
          return json(res, 200, await projectSummary(updated.document, updated.headSeq, member, options))
        }
        const summary = await options.store.readSummary(sessionId)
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

/** 产物下载可内联返回的 MIME；白名单外一律降级为 octet-stream。 */
const ARTIFACT_INLINE_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
])

/**
 * 产物路由：`/app/api/artifacts/:id`（元数据）、`/ticket`（签发下载票据）、
 * `/content?ticket=`（下载字节）。
 *
 * 权限不独立授权：产物记录只带会话 ID，读取会话 Document 后按 owner 判定；
 * 非 owner 一律按“不存在”处理，不泄露他人产物是否存在。
 */
async function handleArtifactRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: ClientHttpOptions,
  match: RegExpExecArray,
): Promise<boolean> {
  const log = options.logger ?? (() => undefined)
  const artifacts = options.artifacts
  if (artifacts === undefined) throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact store is not configured')
  const action = match[2]
  let artifactId: string
  try {
    artifactId = decodeURIComponent(match[1] as string)
  } catch {
    throw new PobuddyError('ARTIFACT_BAD_REQUEST', 'artifact id is not valid')
  }
  try {
    if (action === undefined) {
      if (req.method !== 'GET') throw new PobuddyError('ARTIFACT_BAD_REQUEST', 'use GET for artifact metadata')
      const member = requireMember(req, options)
      const record = await loadOwnedArtifact(artifactId, member, options)
      return json(res, 200, { artifact: projectArtifact(record) })
    }

    if (action === 'ticket') {
      if (req.method !== 'POST') throw new PobuddyError('ARTIFACT_BAD_REQUEST', 'use POST to issue a ticket')
      const member = requireMember(req, options)
      const record = await loadOwnedArtifact(artifactId, member, options)
      if (record.status === 'deleted') throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
      if (record.status !== 'available') throw new PobuddyError('ARTIFACT_EXPIRED', 'artifact is no longer available')
      const ttlSeconds = options.governance.artifactTicketTtlSeconds()
      const issued = artifacts.tickets.issue({ artifactId, memberId: member.id, ttlSeconds })
      log(`app.artifact.ticket ${artifactId} member=${member.id} ttl=${ttlSeconds}`)
      return json(res, 200, {
        artifactId,
        name: record.name,
        mime: record.mime,
        size: record.size,
        expiresAt: issued.expiresAt,
        token: issued.token,
        url: issued.url,
      })
    }

    if (action === 'preview') {
      if (req.method !== 'GET') throw new PobuddyError('ARTIFACT_BAD_REQUEST', 'use GET for artifact preview')
      const office = options.office
      if (office === undefined) throw new PobuddyError('ARTIFACT_NOT_FOUND', 'office preview is not configured')
      const member = requireMember(req, options)
      const record = await loadOwnedArtifact(artifactId, member, options)
      if (record.status === 'deleted') throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
      if (record.status !== 'available') throw new PobuddyError('ARTIFACT_EXPIRED', 'artifact is no longer available')
      const preview = await office.preview({ sessionId: record.sessionId, artifactId })
      const html = Buffer.from(preview.html, 'utf8')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
      })
      res.end(html)
      log(`app.artifact.preview ${artifactId} member=${member.id} kind=${preview.kind} version=${preview.version}`)
      return true
    }

    if (req.method !== 'GET') throw new PobuddyError('ARTIFACT_BAD_REQUEST', 'use GET to download artifact content')
    const ticketRaw = url.searchParams.get('ticket')
    let member: ClientMember
    let via: 'ticket' | 'session'
    if (ticketRaw !== null && ticketRaw.length > 0) {
      const ticket = artifacts.tickets.verify(ticketRaw, artifactId)
      if (ticket === null) throw new PobuddyError('ARTIFACT_TICKET_INVALID', 'ticket is invalid or expired')
      const resolved = options.governance.lookupMember(ticket.memberId)
      if (resolved === null || resolved.status !== 'active') {
        throw new PobuddyError('ARTIFACT_TICKET_INVALID', 'ticket member is unavailable')
      }
      member = resolved
      via = 'ticket'
    } else {
      member = requireMember(req, options)
      via = 'session'
    }

    await loadOwnedArtifact(artifactId, member, options)
    const loaded = await artifacts.store.read(artifactId)
    if (options.governance.recordArtifactDownload !== undefined) {
      try {
        await options.governance.recordArtifactDownload({
          memberId: member.id,
          artifactId,
          sessionId: loaded.record.sessionId,
          bytes: loaded.bytes.byteLength,
          via,
        })
      } catch (error) {
        // 审计失败不阻断已授权的下载，但必须留痕供排障。
        log(`app.artifact.audit_failed ${artifactId} ${String(error)}`)
      }
    }
    sendArtifactBytes(res, loaded.record, loaded.bytes)
    return true
  } catch (error) {
    if (error instanceof ArtifactStoreError) throw new PobuddyError(error.code, error.message)
    throw error
  }
}

async function loadOwnedArtifact(
  artifactId: string,
  member: ClientMember,
  options: ClientHttpOptions,
): Promise<ArtifactRecord> {
  const artifacts = options.artifacts
  if (artifacts === undefined) throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact store is not configured')
  const record = await artifacts.store.get(artifactId)
  if (record === undefined) throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
  let owner: string
  try {
    owner = (await options.store.readDocument(asSessionId(record.sessionId))).owner
  } catch {
    throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
  }
  if (owner !== member.id) throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
  return record
}

function projectArtifact(record: ArtifactRecord): Record<string, unknown> {
  const meta = record.meta
  const version =
    typeof meta === 'object' && meta !== null && typeof (meta as Record<string, unknown>)['version'] === 'number'
      ? (meta as Record<string, unknown>)['version']
      : 1
  return {
    id: record.id,
    sessionId: record.sessionId,
    name: record.name,
    mime: record.mime,
    size: record.size,
    digest: record.digest,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    status: record.status,
    tool: record.tool ?? null,
    parentId: record.parentId ?? null,
    version,
  }
}

function sendArtifactBytes(res: ServerResponse, record: ArtifactRecord, bytes: Uint8Array): void {  const base = record.mime.split(';')[0]?.trim().toLowerCase() ?? ''
  const mime = ARTIFACT_INLINE_MIMES.has(base) ? record.mime : 'application/octet-stream'
  const ascii = record.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  // RFC 5987 ext-value：encodeURIComponent 不转义 ' ( ) *，需补一次百分号编码。
  const encoded = encodeURIComponent(record.name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  res.writeHead(200, {
    'content-type': mime,
    'content-length': String(bytes.byteLength),
    'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  res.end(Buffer.from(bytes))
}

/** 上传记录投影：不返回对象存储路径与 owner 之外的内部字段。 */
function projectUpload(record: UploadRecord): Record<string, unknown> {
  return {
    id: record.id,
    sessionId: record.sessionId,
    name: record.name,
    mime: record.mime,
    kind: record.kind,
    bytes: record.bytes,
    digest: record.digest,
    state: record.state,
    extract: record.extract,
    ...(record.image === undefined ? {} : { image: record.image }),
    createdAt: record.createdAt,
    ...(record.boundAt === undefined ? {} : { boundAt: record.boundAt }),
  }
}

function contentDisposition(name: string, inline: boolean): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** 工作区会话计数：只统计归属校验通过的会话（路径与文档一致）。 */
async function workspaceCounts(
  owner: string,
  options: ClientHttpOptions,
): Promise<Map<string, { sessionCount: number; lastActiveAt: string | null }>> {
  const counts = new Map<string, { sessionCount: number; lastActiveAt: string | null }>()
  const summaries = (await options.store.listSessions()).filter(
    (summary) => summary.document.owner === owner && summary.document.workspaceId !== undefined,
  )
  const workspaces = new Map<string, Awaited<ReturnType<WorkspaceService['get']>>>()
  for (const summary of summaries) {
    const workspaceId = summary.document.workspaceId as string
    let workspace = workspaces.get(workspaceId)
    if (workspace === undefined) {
      workspace = await options.workspaces.get(owner, workspaceId)
      workspaces.set(workspaceId, workspace)
    }
    if (workspace === null || workspace.path !== summary.document.agent.cwd) continue
    const entry = counts.get(workspaceId) ?? { sessionCount: 0, lastActiveAt: null }
    entry.sessionCount += 1
    const updatedAt = summary.document.updatedAt
    if (entry.lastActiveAt === null || updatedAt > entry.lastActiveAt) entry.lastActiveAt = updatedAt
    counts.set(workspaceId, entry)
  }
  return counts
}

async function workspaceViews(
  member: ClientMember,
  options: ClientHttpOptions,
): Promise<WorkspaceView[]> {
  const counts = await workspaceCounts(member.id, options)
  const workspaces = await options.workspaces.list(member.id)
  const views: WorkspaceView[] = []
  for (const workspace of workspaces) {
    const count = counts.get(workspace.id)
    views.push(
      options.workspaces.view(workspace, {
        sessionCount: count?.sessionCount ?? 0,
        lastActiveAt: count?.lastActiveAt ?? null,
        available: await options.workspaces.isAvailable(workspace),
      }),
    )
  }
  return views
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

/** 端侧身份 → 治理域请求上下文（只用于挂载/卸载等需要审计的写操作）。 */
function clientCtx(member: ClientMember): {
  principal: { id: string; name: string; role: ClientMember['role']; email: null; breakGlass: false }
  requestId: string
} {
  return {
    principal: { id: member.id, name: member.name, role: member.role, email: null, breakGlass: false },
    requestId: randomUUID(),
  }
}

/** 端侧资源详情：去掉内容引用、签名与授权名单，只保留展示所需字段。 */
function projectResourceDetail(resource: SharedResource): Record<string, unknown> {
  const versions = resource.versions ?? []
  const current = versions.find((version) => version.version === resource.version)
  return {
    id: resource.id,
    name: resource.name,
    displayName: resource.displayName ?? resource.name,
    kind: resource.kind,
    description: resource.description ?? '',
    whenToUse: resource.whenToUse ?? null,
    category: resource.category ?? null,
    tags: resource.tags ?? [],
    version: resource.version,
    status: resource.status,
    source: resourceScopeOf(resource),
    checksum: resource.checksum,
    invocation: resource.invocation ?? { modelInvocable: true, userInvocable: true },
    updatedAt: resource.updatedAt,
    versions: versions.map((version) => ({
      version: version.version,
      createdAt: version.createdAt,
      message: version.message,
      size: version.size,
    })),
    files: (current?.files ?? []).map((file) => ({ path: file.path, size: file.size })),
  }
}

/** 端侧专家配置：只做键白名单裁剪，模型/工具/技能校验交给治理服务。 */
function expertConfigFromBody(body: Record<string, unknown>): ExpertConfigInput {
  const config =
    body['config'] !== null && typeof body['config'] === 'object' && !Array.isArray(body['config'])
      ? (body['config'] as Record<string, unknown>)
      : body
  return {
    ...(typeof config['modelId'] === 'string' ? { modelId: config['modelId'] } : {}),
    ...(typeof config['systemPrompt'] === 'string' ? { systemPrompt: config['systemPrompt'] } : {}),
    ...(Array.isArray(config['tools']) ? { tools: config['tools'].map(String) } : {}),
    ...(Array.isArray(config['skills']) ? { skills: config['skills'].map(String) } : {}),
    ...(Array.isArray(config['knowledge']) ? { knowledge: config['knowledge'].map(String) } : {}),
    ...(config['reasoningEffort'] === null || typeof config['reasoningEffort'] === 'string'
      ? { reasoningEffort: config['reasoningEffort'] }
      : {}),
    ...(typeof config['greeting'] === 'string' ? { greeting: config['greeting'] } : {}),
    ...(Array.isArray(config['starters']) ? { starters: config['starters'].map(String) } : {}),
  }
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
      entries: page.map((entry) => projectEntry(entry, [options.workspace, summary.document.agent.cwd])),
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
  const mode = permissionModeOf(document)
  const workspace =
    document.workspaceId === undefined ? null : await options.workspaces.get(document.owner, document.workspaceId)
  // 归属一致（设计 §4.2）：路径对不上按损坏处理，投影为未分组，不静默归组。
  const workspaceValid =
    workspace !== null &&
    workspace.status === 'active' &&
    workspace.path === document.agent.cwd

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
    expert: options.governance.expertRefOf(document.expert),
    resources: options.governance.sessionResourceRefs(document.sessionId),
    workspaceId: workspaceValid ? workspace.id : null,
    workspaceName: workspaceValid ? workspace.name : null,
    workspaceMissing: document.workspaceId !== undefined && !workspaceValid,
    permissionMode: mode,
    permissionLabel: permissionLabel(mode),
    // `skill` 是内置的只读加载工具，任何会话都会声明；权限模式是否「生效」
    // 仍按能对工作区动手的工具判定，避免每个会话都显示生效。
    permissionEnforced:
      options.governance.toolExecutionEnabled() && document.agent.tools.some((tool) => tool !== 'skill'),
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
function projectEntry(entry: Entry, workspaces: readonly string[]): Record<string, unknown> {
  return {
    id: entry.id,
    seq: Number(entry.seq),
    type: entry.type,
    at: entry.at,
    data: maskPaths(projectData(entry), workspaces),
  }
}

function projectData(entry: Entry): Record<string, unknown> {
  const data = entry.data
  switch (entry.type) {
    case 'user.message':
      return pick(data, ['role', 'text', 'source', 'attachments', 'context'])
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

function maskPaths(value: unknown, workspaces: readonly string[], depth = 0): unknown {
  if (typeof value === 'string') return maskString(value, workspaces)
  if (depth >= 6) return value
  if (Array.isArray(value)) return value.map((item) => maskPaths(item, workspaces, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = maskPaths(item, workspaces, depth + 1)
    }
    return out
  }
  return value
}

function maskString(text: string, workspaces: readonly string[]): string {
  let out = text
  for (const workspace of workspaces) {
    if (workspace.length === 0) continue
    out = out.split(workspace).join('<path>')
  }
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
