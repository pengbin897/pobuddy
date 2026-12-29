import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  PobuddyError,
  WORKSPACE_LIMIT_PER_MEMBER,
  normalizeWorkspaceName,
  type Workspace,
  type WorkspaceId,
  type WorkspaceKind,
} from '@pobuddy/protocol'
import type { WorkspaceStore, WorkspaceView } from './types.ts'

export interface WorkspaceServiceOptions {
  readonly store: WorkspaceStore
  /** 服务端工作区根；每个成员一个子目录，目录名不使用用户输入。 */
  readonly root: string
  readonly now?: () => string
  readonly maxPerMember?: number
  readonly logger?: (line: string) => void
}

const SAFE_MEMBER = /^[A-Za-z0-9_-]{1,64}$/

/**
 * 工作区服务（设计 §4）。
 *
 * 不变量：
 * 1. `id` 与 `path` 创建后不可变；改名只影响展示；
 * 2. server-scope 路径必须是 `<root>/<member>/ws-<uuid>` 的 canonical 结果，
 *    客户端不能传路径；
 * 3. canonical 后必须仍在前缀内，防止符号链接把工作区指到根外；
 * 4. 删除只删注册，目录与会话都保留；
 * 5. 同一成员最多一个 active 的默认工作区，并发创建靠"先查后插 + 冲突重查"收敛。
 */
export class WorkspaceService {
  private readonly store: WorkspaceStore
  private readonly root: string
  private readonly now: () => string
  private readonly maxPerMember: number
  private readonly log: (line: string) => void
  private rootPromise: Promise<string> | null = null
  /** realpath 后的根；与 `this.root` 可能不同（如 macOS `/var` → `/private/var`）。 */
  private rootCanonical: string | null = null
  /** 按成员的默认工作区收敛：同一进程内的并发请求共享一次创建。 */
  private readonly defaultInflight = new Map<string, Promise<Workspace>>()

  constructor(options: WorkspaceServiceOptions) {
    this.store = options.store
    this.root = resolve(options.root)
    this.now = options.now ?? (() => new Date().toISOString())
    this.maxPerMember = options.maxPerMember ?? WORKSPACE_LIMIT_PER_MEMBER
    this.log = options.logger ?? (() => undefined)
  }

  async list(owner: string): Promise<Workspace[]> {
    return this.store.list(owner)
  }

  async get(owner: string, id: WorkspaceId): Promise<Workspace | null> {
    const workspace = await this.store.get(id)
    if (workspace === null || workspace.owner !== owner) return null
    return workspace
  }

  /** 会话创建入口：显式 id 必须有效；省略时使用（或创建）默认工作区。 */
  async resolveForSession(owner: string, workspaceId?: string): Promise<Workspace> {
    if (workspaceId === undefined || workspaceId.trim().length === 0) return this.ensureDefault(owner)
    return this.require(owner, workspaceId)
  }

  /** 读取可用工作区：不存在/他人一律 `WORKSPACE_NOT_FOUND`，不泄露存在性。 */
  async require(owner: string, id: string): Promise<Workspace> {
    const workspace = await this.get(owner, id)
    if (workspace === null) throw new PobuddyError('WORKSPACE_NOT_FOUND', 'workspace not found')
    if (workspace.status === 'deleted') throw new PobuddyError('WORKSPACE_DELETED', 'workspace has been deleted')
    return workspace
  }

  async create(owner: string, rawName?: string, kind: WorkspaceKind = 'custom'): Promise<Workspace> {
    const active = await this.store.list(owner)
    if (active.length >= this.maxPerMember) {
      throw new PobuddyError('WORKSPACE_LIMIT_EXCEEDED', `最多 ${this.maxPerMember} 个工作区，请先删除不用的`)
    }
    const name = this.resolveName(rawName, kind)
    const now = this.now()
    const id = `ws-${randomUUID()}`
    const path = await this.createDirectory(owner, id)
    const workspace: Workspace = {
      id,
      owner,
      name,
      kind,
      scope: 'server',
      path,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    }
    try {
      return await this.store.create(workspace)
    } catch (error) {
      this.log(`workspace.create_failed owner=${owner} id=${id} ${String(error)}`)
      throw new PobuddyError('WORKSPACE_PATH_UNAVAILABLE', '工作区目录暂不可用，请重试或联系管理员', {
        cause: error,
      })
    }
  }

  /** 默认工作区幂等：已有则复用并自愈目录，没有则创建。 */
  async ensureDefault(owner: string): Promise<Workspace> {
    const running = this.defaultInflight.get(owner)
    if (running !== undefined) return running
    const task = this.ensureDefaultOnce(owner).finally(() => {
      this.defaultInflight.delete(owner)
    })
    this.defaultInflight.set(owner, task)
    return task
  }

  private async ensureDefaultOnce(owner: string): Promise<Workspace> {
    const existing = (await this.store.list(owner)).find((workspace) => workspace.kind === 'default')
    if (existing !== undefined) {
      await this.ensureDirectory(existing)
      return existing
    }
    try {
      const created = await this.create(owner, '我的工作区', 'default')
      this.log(`workspace.default owner=${owner} id=${created.id}`)
      return created
    } catch (error) {
      // 并发创建：另一请求先落库时复用其记录，不把 409 暴露给用户。
      const again = (await this.store.list(owner)).find((workspace) => workspace.kind === 'default')
      if (again !== undefined) return again
      throw error
    }
  }

  async rename(owner: string, id: string, rawName: string): Promise<Workspace> {
    const workspace = await this.require(owner, id)
    const name = normalizeWorkspaceName(rawName ?? '')
    if (name.length === 0) throw new PobuddyError('WORKSPACE_NAME_INVALID', '工作区名称不能为空（1–40 字符）')
    return this.store.update({ ...workspace, name, updatedAt: this.now() })
  }

  /** 软删除：目录与会话保留；端侧把该工作区下的会话投影为未分组。 */
  async remove(owner: string, id: string): Promise<void> {
    const workspace = await this.require(owner, id)
    const now = this.now()
    await this.store.update({ ...workspace, status: 'deleted', deletedAt: now, updatedAt: now })
    this.log(`workspace.delete owner=${owner} id=${id}`)
  }

  /** 目录缺失时重建空目录；失败返回 false，由调用方决定是否阻断。 */
  async ensureDirectory(workspace: Workspace): Promise<boolean> {
    try {
      await this.canonicalRoot()
      await mkdir(workspace.path, { recursive: true })
      const canonical = await realpath(workspace.path)
      if (!this.insideRoot(canonical)) throw new Error(`workspace path escaped root: ${canonical}`)
      return true
    } catch (error) {
      this.log(`workspace.mkdir_failed id=${workspace.id} ${String(error)}`)
      return false
    }
  }

  async isAvailable(workspace: Workspace): Promise<boolean> {
    try {
      const info = await stat(workspace.path)
      return info.isDirectory()
    } catch {
      return false
    }
  }

  view(workspace: Workspace, extra: { sessionCount?: number; lastActiveAt?: string | null; available?: boolean } = {}): WorkspaceView {
    return {
      id: workspace.id,
      name: workspace.name,
      kind: workspace.kind,
      scope: workspace.scope,
      status: extra.available === false ? 'missing' : 'ok',
      sessionCount: extra.sessionCount ?? 0,
      lastActiveAt: extra.lastActiveAt ?? null,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    }
  }

  async close(): Promise<void> {
    await this.store.close()
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private resolveName(rawName: string | undefined, kind: WorkspaceKind): string {
    const trimmed = typeof rawName === 'string' ? normalizeWorkspaceName(rawName) : ''
    if (trimmed.length > 0) return trimmed
    if (kind === 'default') return '我的工作区'
    return '未命名工作区'
  }

  private async createDirectory(owner: string, id: string): Promise<string> {
    const root = await this.canonicalRoot()
    const memberRoot = join(root, memberDirectory(owner))
    const dir = join(memberRoot, id)
    try {
      await mkdir(memberRoot, { recursive: true })
      await mkdir(dir, { recursive: true })
      const canonical = await realpath(dir)
      if (!this.insideRoot(canonical)) throw new Error(`workspace path escaped root: ${canonical}`)
      return canonical
    } catch (error) {
      this.log(`workspace.dir_failed owner=${owner} id=${id} ${String(error)}`)
      throw new PobuddyError('WORKSPACE_PATH_UNAVAILABLE', '工作区目录暂不可用，请重试或联系管理员', {
        cause: error,
      })
    }
  }

  private async canonicalRoot(): Promise<string> {
    if (this.rootPromise !== null) return this.rootPromise
    this.rootPromise = (async () => {
      await mkdir(this.root, { recursive: true })
      const canonical = await realpath(this.root)
      this.rootCanonical = canonical
      return canonical
    })().catch((error: unknown) => {
      this.rootPromise = null
      throw new PobuddyError('WORKSPACE_PATH_UNAVAILABLE', '工作区根目录不可用', { cause: error })
    })
    return this.rootPromise
  }

  private insideRoot(target: string): boolean {
    const root = this.rootCanonical ?? this.root
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`
    return target === root || target.startsWith(prefix)
  }
}

/** 成员目录名：严格白名单，否则退回 memberId 的哈希前缀。 */
function memberDirectory(owner: string): string {
  if (SAFE_MEMBER.test(owner)) return owner
  return createHash('sha256').update(owner).digest('hex').slice(0, 16)
}
