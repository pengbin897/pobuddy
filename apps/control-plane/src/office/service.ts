import { randomUUID } from 'node:crypto'
import { PobuddyError } from '@pobuddy/protocol'
import type { ArtifactRecord, ArtifactStore } from '@pobuddy/artifact-store'
import {
  compileSpec,
  DEFAULT_THEME,
  lintSpec,
  previewHtml,
  sha256Hex as specSha256,
  validateSpec,
  type CompileResult,
  type ImageAsset,
  type LintIssue,
  type OfficeKind,
  type OfficeSpec,
} from '@pobuddy/office-compiler'
import { MemorySpecStore, type SpecStore } from './spec-store.ts'

export interface OfficeAuditPort {
  artifactCreate?(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly kind: OfficeKind
    readonly pages: number
    readonly bytes: number
    readonly digest: string
    readonly compilerVersion: string
    readonly ms: number
  }): Promise<void> | void
  renderFailed?(input: {
    readonly sessionId: string
    readonly kind: string
    readonly code: string
    readonly issueCodes: readonly string[]
    readonly specDigest: string
    readonly ms: number
  }): Promise<void> | void
  revise?(input: {
    readonly sessionId: string
    readonly artifactId: string
    readonly parentId: string | null
    readonly ops: number
    readonly specDigest: string
    readonly ms: number
  }): Promise<void> | void
}

export interface OfficeServiceOptions {
  readonly store: ArtifactStore
  readonly specStore?: SpecStore
  readonly compilerVersion?: string
  readonly themeWhitelist?: readonly string[]
  readonly maxDraftsPerSession?: number
  readonly draftIdleMs?: number
  readonly maxSpecBytes?: number
  readonly now?: () => number
  readonly logger?: (line: string) => void
  readonly audit?: OfficeAuditPort
  /** DLP 预检：命中 block 规则返回 true（不落正文）。 */
  readonly dlp?: (text: string) => { readonly blocked: boolean; readonly matches: readonly { readonly id: string }[] }
  /** 进程内并发编译数；默认 2。 */
  readonly concurrency?: number
  /** 排队上限；默认 16。 */
  readonly queueLimit?: number
  /** 单次编译超时；默认 30s。 */
  readonly compileTimeoutMs?: number
  /** 产物保留期（毫秒）：来自治理 artifactPolicy，省略时用 Store 默认。 */
  readonly retentionMs?: () => number | undefined
}

export interface OfficeWriteOp {
  readonly op: 'set' | 'append' | 'remove'
  readonly path: string
  readonly value?: unknown
}

export interface RenderResult {
  readonly artifactId: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly digest: string
  readonly pages: number
  readonly issues: readonly LintIssue[]
  readonly version: number
  readonly revision: number
  readonly specDigest: string
}

export interface RenderOptions {
  readonly fileName?: string
  readonly parentId?: string
  readonly version?: number
  readonly revision?: number
  readonly tool?: string
}

/** Spec 预览：不解析 OOXML，只把已落库的规范化 Spec 渲成自包含 HTML。 */
export interface PreviewResult {
  readonly html: string
  readonly title: string
  readonly kind: OfficeKind
  readonly version: number
}

interface Draft {
  readonly docId: string
  readonly sessionId: string
  readonly createdAt: number
  spec: OfficeSpec
  revision: number
  updatedAt: number
  lastRender?: { readonly revision: number; readonly compilerVersion: string; readonly result: RenderResult }
}

const MAX_OPS = 100
const MAX_POINTER_DEPTH = 32
const MAX_PATH_LENGTH = 512
const DEFAULT_MAX_SPEC_BYTES = 512 * 1024
const DEFAULT_DRAFT_IDLE_MS = 60 * 60 * 1000
const DEFAULT_MAX_DRAFTS = 20
const OFFICE_KINDS = new Set<string>(['pptx', 'docx', 'xlsx'])
const BLOCKED_POINTER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

class CompilePool {
  private active = 0
  private readonly waiting: (() => void)[] = []

  constructor(
    private readonly limit: number,
    private readonly queueLimit: number,
  ) {}

  async run<T>(task: () => T | Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiting.length >= this.queueLimit) {
        throw new PobuddyError('OFFICE_BUSY', 'office compiler is busy; retry later', { retryable: true })
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    this.active += 1
    try {
      // 必须 await：否则 finally 会先于异步任务完成执行，并发计数失去意义。
      return await task()
    } finally {
      this.active -= 1
      this.waiting.shift()?.()
    }
  }
}

type JsonContainer = Record<string, unknown> | unknown[]

function cloneSpec(spec: OfficeSpec): OfficeSpec {
  return structuredClone(spec) as OfficeSpec
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pointerTokens(path: string, issuePath: string): string[] {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH_LENGTH) {
    throw new PobuddyError('OFFICE_SPEC_INVALID', `invalid JSON Pointer "${path}"`, {
      detail: { path: issuePath },
    })
  }
  const tokens = path
    .slice(1)
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'))
  if (tokens.length > MAX_POINTER_DEPTH) {
    throw new PobuddyError('OFFICE_SPEC_INVALID', `JSON Pointer is too deep`, { detail: { path: issuePath } })
  }
  for (const token of tokens) {
    if (BLOCKED_POINTER_KEYS.has(token)) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `JSON Pointer key "${token}" is not allowed`, {
        detail: { path: issuePath },
      })
    }
  }
  return tokens
}

function resolveParent(root: JsonContainer, tokens: readonly string[], path: string): { parent: JsonContainer; key: string } {
  let current: unknown = root
  for (const token of tokens.slice(0, -1)) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(token)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `array index "${token}" is not a number`, { detail: { path } })
      }
      const index = Number(token)
      if (index >= current.length) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
      }
      current = current[index]
      continue
    }
    if (!isRecord(current) || !(token in current)) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
    }
    current = current[token]
  }
  if (!Array.isArray(current) && !isRecord(current)) {
    throw new PobuddyError('OFFICE_SPEC_INVALID', `path parent is not a container: ${path}`, { detail: { path } })
  }
  const key = tokens[tokens.length - 1] ?? ''
  return { parent: current as JsonContainer, key }
}

function resolveNode(root: JsonContainer, tokens: readonly string[], path: string): unknown {
  let current: unknown = root
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(token)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `array index "${token}" is not a number`, { detail: { path } })
      }
      const index = Number(token)
      if (index >= current.length) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
      }
      current = current[index]
      continue
    }
    if (!isRecord(current) || !(token in current)) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
    }
    current = current[token]
  }
  return current
}

function applyWriteOps(spec: OfficeSpec, ops: readonly OfficeWriteOp[]): OfficeSpec {
  const root = cloneSpec(spec) as unknown as JsonContainer
  for (const op of ops) {
    const path = op.path
    const tokens = pointerTokens(path, path)
    if (tokens.length === 0) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'root replacement is not allowed', { detail: { path: '' } })
    }
    if (tokens[0] === 'kind' || tokens[0] === 'specVersion') {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `"${tokens[0]}" is immutable`, { detail: { path } })
    }
    if (op.op === 'append') {
      const target = resolveNode(root, tokens, path)
      if (!Array.isArray(target)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `append target is not an array: ${path}`, { detail: { path } })
      }
      if (!('value' in op)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `append requires a value: ${path}`, { detail: { path } })
      }
      target.push(structuredClone(op.value))
      continue
    }
    const { parent, key } = resolveParent(root, tokens, path)
    if (op.op === 'remove') {
      if (Array.isArray(parent)) {
        if (!/^\d+$/.test(key)) {
          throw new PobuddyError('OFFICE_SPEC_INVALID', `array index "${key}" is not a number`, { detail: { path } })
        }
        const index = Number(key)
        if (index >= parent.length) {
          throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
        }
        parent.splice(index, 1)
        continue
      }
      if (!(key in parent)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `path does not exist: ${path}`, { detail: { path } })
      }
      delete parent[key]
      continue
    }
    if (!('value' in op)) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `set requires a value: ${path}`, { detail: { path } })
    }
    if (Array.isArray(parent)) {
      if (!/^\d+$/.test(key)) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `array index "${key}" is not a number`, { detail: { path } })
      }
      const index = Number(key)
      if (index > parent.length) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `array index ${index} is out of range`, { detail: { path } })
      }
      parent[index] = structuredClone(op.value)
      continue
    }
    parent[key] = structuredClone(op.value)
  }
  return root as unknown as OfficeSpec
}

function specStats(spec: OfficeSpec): { readonly pages: number; readonly theme: string; readonly count: number } {
  if (spec.kind === 'pptx') {
    return { pages: spec.slides.length, theme: spec.theme ?? DEFAULT_THEME, count: spec.slides.length }
  }
  if (spec.kind === 'docx') {
    return { pages: 1 + spec.blocks.filter((block) => block.type === 'pagebreak').length, theme: spec.theme ?? DEFAULT_THEME, count: spec.blocks.length }
  }
  return { pages: spec.sheets.length, theme: spec.theme ?? DEFAULT_THEME, count: spec.sheets.length }
}

function coalesceIssues(issues: readonly LintIssue[]): readonly LintIssue[] {
  const seen = new Set<string>()
  const out: LintIssue[] = []
  for (const issue of issues) {
    const key = `${issue.path}\u0000${issue.code}\u0000${issue.severity}\u0000${issue.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(issue)
  }
  return out
}

function reviewSpec(spec: OfficeSpec, themeWhitelist: readonly string[]): {
  readonly ok: boolean
  readonly spec?: OfficeSpec
  readonly issues: readonly LintIssue[]
} {
  const result = validateSpec(spec, { themeWhitelist })
  const issues = coalesceIssues(result.spec === undefined ? result.issues : [...result.issues, ...lintSpec(result.spec)])
  return {
    ok: !issues.some((issue) => issue.severity === 'error'),
    ...(result.spec === undefined ? {} : { spec: result.spec }),
    issues,
  }
}

function formatIssues(issues: readonly LintIssue[], limit = 8): string {
  return issues
    .slice(0, limit)
    .map((issue) => `${issue.path} ${issue.code}: ${issue.message}`)
    .join('; ')
}

function immutableMeta(record: ArtifactRecord): Record<string, unknown> {
  return isRecord(record.meta) ? record.meta : {}
}

function specRefOf(record: ArtifactRecord): { readonly digest: string; readonly bytes: number } | undefined {
  const meta = immutableMeta(record)
  const ref = meta['specRef']
  if (!isRecord(ref)) return undefined
  const digest = ref['digest']
  const bytes = ref['bytes']
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return undefined
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return undefined
  return { digest, bytes }
}

function kindOf(record: ArtifactRecord): OfficeKind | undefined {
  const kind = immutableMeta(record)['kind']
  return typeof kind === 'string' && OFFICE_KINDS.has(kind) ? (kind as OfficeKind) : undefined
}

function versionOf(record: ArtifactRecord): number {
  const version = immutableMeta(record)['version']
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : 1
}

function revisionOf(record: ArtifactRecord): number {
  const revision = immutableMeta(record)['revision']
  return typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? revision : 0
}

/** 文档与 Spec 的标题/正文可能含 DLP 规则命中内容；只在内存中拼接文本，不落日志。 */
function specText(spec: unknown): string {
  return JSON.stringify(spec)
}

export class OfficeService {
  readonly specStore: SpecStore
  private readonly store: ArtifactStore
  private readonly compilerVersion: string
  private readonly themeWhitelist: readonly string[]
  private readonly maxDrafts: number
  private readonly draftIdleMs: number
  private readonly maxSpecBytes: number
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly audit: OfficeAuditPort
  private readonly dlpCheck: OfficeServiceOptions['dlp']
  private readonly pool: CompilePool
  private readonly compileTimeoutMs: number
  private readonly retentionMs: () => number | undefined
  private readonly drafts = new Map<string, Draft>()

  constructor(options: OfficeServiceOptions) {
    this.store = options.store
    this.specStore = options.specStore ?? new MemorySpecStore()
    this.compilerVersion = options.compilerVersion ?? 'office-compiler@1.0.0'
    this.themeWhitelist = options.themeWhitelist ?? [DEFAULT_THEME]
    this.maxDrafts = options.maxDraftsPerSession ?? DEFAULT_MAX_DRAFTS
    this.draftIdleMs = options.draftIdleMs ?? DEFAULT_DRAFT_IDLE_MS
    this.maxSpecBytes = options.maxSpecBytes ?? DEFAULT_MAX_SPEC_BYTES
    this.now = options.now ?? (() => Date.now())
    this.log = options.logger ?? (() => undefined)
    this.audit = options.audit ?? {}
    this.dlpCheck = options.dlp
    this.pool = new CompilePool(options.concurrency ?? 2, options.queueLimit ?? 16)
    this.compileTimeoutMs = options.compileTimeoutMs ?? 30_000
    this.retentionMs = options.retentionMs ?? (() => undefined)
  }

  begin(input: { sessionId: string; kind: string; title: string; theme?: string; template?: string }): {
    readonly docId: string
    readonly limits: Record<string, number>
    readonly specVersion: 1
  } {
    this.purgeIdle()
    const kind = input.kind
    if (kind !== 'pptx' && kind !== 'docx' && kind !== 'xlsx') {
      throw new PobuddyError('OFFICE_UNSUPPORTED_FORMAT', 'kind must be pptx|docx|xlsx')
    }
    if (input.template !== undefined && input.template.trim().length > 0) {
      throw new PobuddyError('OFFICE_UNSUPPORTED_FORMAT', 'templates are not enabled in this deployment')
    }
    const title = input.title.normalize('NFC').trim()
    if (title.length === 0) throw new PobuddyError('OFFICE_SPEC_INVALID', 'title is required')
    if (title.length > 60) throw new PobuddyError('OFFICE_SPEC_INVALID', 'title exceeds 60 characters')
    const theme = (input.theme ?? DEFAULT_THEME).trim() || DEFAULT_THEME
    if (!this.themeWhitelist.includes(theme)) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', `theme "${theme}" is not in the deployment whitelist`, {
        detail: { path: '/theme' },
      })
    }
    const sessionDrafts = [...this.drafts.values()].filter((draft) => draft.sessionId === input.sessionId)
    if (sessionDrafts.length >= this.maxDrafts) {
      throw new PobuddyError('OFFICE_LIMIT_EXCEEDED', `drafts per session exceed ${this.maxDrafts}`)
    }
    const now = this.now()
    const docId = `doc-${randomUUID()}`
    const base = { specVersion: 1 as const, kind, title, theme }
    const spec: OfficeSpec =
      kind === 'pptx'
        ? { ...base, kind: 'pptx', slides: [] }
        : kind === 'docx'
          ? { ...base, kind: 'docx', blocks: [] }
          : { ...base, kind: 'xlsx', sheets: [] }
    this.drafts.set(docId, {
      docId,
      sessionId: input.sessionId,
      createdAt: now,
      spec,
      revision: 0,
      updatedAt: now,
    })
    this.log(`office.begin session=${input.sessionId} doc=${docId} kind=${kind}`)
    return {
      docId,
      specVersion: 1,
      limits: {
        specBytes: this.maxSpecBytes,
        slides: 30,
        blocks: 80,
        sheets: 10,
        sheetRows: 5_000,
        sheetCells: 50_000,
        draftsPerSession: this.maxDrafts,
      },
    }
  }

  write(input: { sessionId: string; docId: string; ops: readonly OfficeWriteOp[] }): {
    readonly docId: string
    readonly revision: number
    readonly summary: Record<string, unknown>
  } {
    const draft = this.requireDraft(input.sessionId, input.docId)
    if (!Array.isArray(input.ops) || input.ops.length === 0) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'ops must be a non-empty array')
    }
    if (input.ops.length > MAX_OPS) {
      throw new PobuddyError('OFFICE_LIMIT_EXCEEDED', `ops exceed ${MAX_OPS}`)
    }
    for (const [index, op] of input.ops.entries()) {
      if (op === null || typeof op !== 'object') {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `op ${index} must be an object`, { detail: { path: `/ops/${index}` } })
      }
      if (op.op !== 'set' && op.op !== 'append' && op.op !== 'remove') {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `op ${index} has unsupported action`, {
          detail: { path: `/ops/${index}/op` },
        })
      }
      if (typeof op.path !== 'string') {
        throw new PobuddyError('OFFICE_SPEC_INVALID', `op ${index} is missing path`, {
          detail: { path: `/ops/${index}/path` },
        })
      }
    }
    const spec = applyWriteOps(draft.spec, input.ops)
    const serialized = JSON.stringify(spec)
    if (Buffer.byteLength(serialized, 'utf8') > this.maxSpecBytes) {
      throw new PobuddyError('OFFICE_LIMIT_EXCEEDED', `spec exceeds ${this.maxSpecBytes} bytes`)
    }
    draft.spec = spec
    draft.revision += 1
    draft.updatedAt = this.now()
    const stats = specStats(spec)
    return {
      docId: draft.docId,
      revision: draft.revision,
      summary: { kind: spec.kind, count: stats.count, pages: stats.pages },
    }
  }

  validate(input: { sessionId: string; docId: string }): {
    readonly ok: boolean
    readonly issues: readonly LintIssue[]
    readonly stats: Record<string, unknown>
  } {
    const draft = this.requireDraft(input.sessionId, input.docId)
    const review = reviewSpec(draft.spec, this.themeWhitelist)
    const stats = specStats(draft.spec)
    return {
      ok: review.ok,
      issues: review.issues,
      stats: {
        kind: draft.spec.kind,
        pages: stats.pages,
        theme: stats.theme,
        revision: draft.revision,
        specBytes: Buffer.byteLength(JSON.stringify(draft.spec), 'utf8'),
      },
    }
  }

  async render(input: {
    sessionId: string
    docId: string
    callId: string
    fileName?: string
    parentId?: string
  }): Promise<RenderResult> {
    const draft = this.requireDraft(input.sessionId, input.docId)
    const cached = draft.lastRender
    if (
      cached !== undefined &&
      cached.revision === draft.revision &&
      cached.compilerVersion === this.compilerVersion
    ) {
      const existing = await this.store.get(cached.result.artifactId)
      if (existing !== undefined && existing.status === 'available') return cached.result
    }

    let parentId: string | undefined
    let version = 1
    if (input.parentId !== undefined) {
      const parent = await this.loadOwnedArtifact(input.sessionId, input.parentId)
      if (kindOf(parent) !== draft.spec.kind) {
        throw new PobuddyError('OFFICE_SPEC_INVALID', 'parent artifact kind does not match draft kind', {
          detail: { path: '/kind' },
        })
      }
      parentId = parent.id
      version = versionOf(parent) + 1
    }

    const result = await this.compileAndStore({
      sessionId: input.sessionId,
      spec: draft.spec,
      callId: input.callId,
      tool: 'office.render',
      revision: draft.revision,
      version,
      ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
      ...(parentId === undefined ? {} : { parentId }),
    })
    draft.lastRender = { revision: draft.revision, compilerVersion: this.compilerVersion, result }
    return result
  }

  async inspect(input: { sessionId: string; artifactId: string }): Promise<Record<string, unknown>> {
    const record = await this.loadOwnedArtifact(input.sessionId, input.artifactId)
    if (record.status === 'expired') {
      throw new PobuddyError('ARTIFACT_EXPIRED', 'artifact expired; generate it again')
    }
    const kind = kindOf(record)
    const ref = specRefOf(record)
    if (kind === undefined || ref === undefined) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'artifact does not carry an Office spec')
    }
    const spec = await this.loadSpec(ref.digest)
    const outline = this.buildOutline(spec)
    return {
      artifactId: record.id,
      kind,
      revision: revisionOf(record),
      version: versionOf(record),
      theme: spec.theme ?? DEFAULT_THEME,
      outline: this.fitOutline(outline),
    }
  }

  /**
   * 产物预览：只读 `meta.specRef` 指向的 Spec，渲成无脚本 HTML。
   *
   * 预览是「降级视图」：不解析 OOXML、不调用 LibreOffice，因此不会因为外部
   * 转换器缺失而影响下载；同会话图片以 data URL 内联，缺图时保留占位说明。
   */
  async preview(input: { sessionId: string; artifactId: string }): Promise<PreviewResult> {
    const record = await this.loadOwnedArtifact(input.sessionId, input.artifactId)
    if (record.status !== 'available') {
      throw new PobuddyError(
        record.status === 'expired' ? 'ARTIFACT_EXPIRED' : 'ARTIFACT_NOT_FOUND',
        record.status === 'expired' ? 'artifact expired; generate it again' : 'artifact not found',
      )
    }
    const kind = kindOf(record)
    const ref = specRefOf(record)
    if (kind === undefined || ref === undefined) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'artifact does not carry an Office spec')
    }
    const spec = await this.loadSpec(ref.digest)
    return {
      html: previewHtml(spec, { images: await this.resolvePreviewImages(spec, input.sessionId) }),
      title: spec.title,
      kind,
      version: versionOf(record),
    }
  }

  async list(input: { sessionId: string; limit?: number }): Promise<Record<string, unknown>> {
    const limit = Number.isInteger(input.limit) && (input.limit ?? 0) > 0 ? Math.min(50, input.limit ?? 10) : 10
    const records = await this.store.listBySession(input.sessionId)
    const artifacts = records
      .filter((record) => kindOf(record) !== undefined && record.status === 'available')
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map((record) => ({
        artifactId: record.id,
        name: record.name,
        kind: kindOf(record),
        version: versionOf(record),
        parentId: record.parentId ?? null,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      }))
    return { artifacts }
  }

  async revise(input: {
    sessionId: string
    artifactId: string
    ops: readonly OfficeWriteOp[]
    callId: string
    fileName?: string
  }): Promise<RenderResult> {
    const startedAt = this.now()
    const record = await this.loadOwnedArtifact(input.sessionId, input.artifactId)
    if (record.status === 'expired') {
      throw new PobuddyError('ARTIFACT_EXPIRED', 'artifact expired; generate it again')
    }
    const kind = kindOf(record)
    const ref = specRefOf(record)
    if (kind === undefined || ref === undefined) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'artifact does not carry an Office spec')
    }
    const spec = await this.loadSpec(ref.digest)
    if (!Array.isArray(input.ops) || input.ops.length === 0) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'ops must be a non-empty array')
    }
    if (input.ops.length > MAX_OPS) {
      throw new PobuddyError('OFFICE_LIMIT_EXCEEDED', `ops exceed ${MAX_OPS}`)
    }
    const revised = applyWriteOps(spec, input.ops)
    if (revised.kind !== spec.kind) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'kind cannot change when revising a document', {
        detail: { path: '/kind' },
      })
    }
    const result = await this.compileAndStore({
      sessionId: input.sessionId,
      spec: revised,
      callId: input.callId,
      tool: 'office.revise',
      revision: revisionOf(record),
      version: versionOf(record) + 1,
      parentId: record.id,
      ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
    })
    try {
      await this.audit.revise?.({
        sessionId: input.sessionId,
        artifactId: result.artifactId,
        parentId: record.id,
        ops: input.ops.length,
        specDigest: result.specDigest,
        ms: this.now() - startedAt,
      })
    } catch (error) {
      this.log(`office.audit_failed action=office.revise ${String(error)}`)
    }
    return result
  }

  private async compileAndStore(input: {
    sessionId: string
    spec: OfficeSpec
    callId: string
    tool: string
    revision: number
    version: number
    fileName?: string
    parentId?: string
  }): Promise<RenderResult> {
    const startedAt = this.now()
    const review = reviewSpec(input.spec, this.themeWhitelist)
    const specDigest = specSha256(new TextEncoder().encode(JSON.stringify(input.spec)))
    if (!review.ok || review.spec === undefined) {
      const codes = [...new Set(review.issues.filter((issue) => issue.severity === 'error').map((issue) => issue.code))]
      await this.safeAuditRenderFailed({
        sessionId: input.sessionId,
        kind: input.spec.kind,
        code: 'OFFICE_SPEC_INVALID',
        issueCodes: codes,
        specDigest,
        ms: this.now() - startedAt,
      })
      throw new PobuddyError('OFFICE_SPEC_INVALID', `spec invalid: ${formatIssues(review.issues)}`, {
        detail: { issues: review.issues },
      })
    }
    const spec = review.spec

    const { assets, issues: assetIssues } = await this.resolveAssets(spec, input.sessionId)
    const errors = assetIssues.filter((issue) => issue.severity === 'error')
    if (errors.length > 0) {
      await this.safeAuditRenderFailed({
        sessionId: input.sessionId,
        kind: spec.kind,
        code: 'OFFICE_SPEC_INVALID',
        issueCodes: [...new Set(errors.map((issue) => issue.code))],
        specDigest,
        ms: this.now() - startedAt,
      })
      throw new PobuddyError('OFFICE_SPEC_INVALID', `spec invalid: ${formatIssues(errors)}`, {
        detail: { issues: [...review.issues, ...assetIssues] },
      })
    }

    if (this.dlpCheck !== undefined) {
      const check = this.dlpCheck(specText(spec))
      if (check.blocked) {
        await this.safeAuditRenderFailed({
          sessionId: input.sessionId,
          kind: spec.kind,
          code: 'OFFICE_DISABLED',
          issueCodes: check.matches.map((match) => match.id),
          specDigest,
          ms: this.now() - startedAt,
        })
        throw new PobuddyError('OFFICE_DISABLED', 'document content is blocked by DLP policy')
      }
    }

    let compiled: CompileResult
    try {
      compiled = await this.pool.run(async () => {
        // 让出一次事件循环，令并发 render 真正进入排队分支（编译本身是同步纯函数）。
        await new Promise<void>((resolve) => setImmediate(resolve))
        const compileStarted = Date.now()
        const result = compileSpec(spec, { images: assets })
        const elapsed = Date.now() - compileStarted
        if (elapsed > this.compileTimeoutMs) {
          throw new PobuddyError('OFFICE_TIMEOUT', `office compile exceeded ${this.compileTimeoutMs}ms`)
        }
        return result
      })
    } catch (error) {
      if (error instanceof PobuddyError) throw error
      await this.safeAuditRenderFailed({
        sessionId: input.sessionId,
        kind: spec.kind,
        code: 'OFFICE_COMPILE_FAILED',
        issueCodes: [],
        specDigest,
        ms: this.now() - startedAt,
      })
      throw new PobuddyError('OFFICE_COMPILE_FAILED', 'office compiler failed', { cause: error })
    }

    const issues = coalesceIssues([...review.issues, ...assetIssues, ...compiled.issues])
    let specRef
    try {
      specRef = await this.specStore.put(compiled.canonicalSpec)
    } catch (error) {
      throw new PobuddyError('OFFICE_COMPILE_FAILED', 'failed to persist document spec', { cause: error })
    }
    let record: ArtifactRecord
    try {
      const ttlMs = this.retentionMs()
      record = await this.store.put({
        sessionId: input.sessionId,
        name: artifactName(input.fileName, spec.title, spec.kind),
        mime: compiled.mime,
        bytes: compiled.bytes,
        tool: input.tool,
        callId: input.callId,
        ...(ttlMs === undefined ? {} : { ttlMs }),
        ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
        meta: {
          kind: spec.kind,
          pages: compiled.pages,
          theme: spec.theme ?? DEFAULT_THEME,
          version: input.version,
          revision: input.revision,
          compilerVersion: this.compilerVersion,
          specRef,
          warnings: issues.filter((issue) => issue.severity === 'warning').length,
        },
      })
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'OFFICE_COMPILE_FAILED'
      throw new PobuddyError(code === 'ARTIFACT_TOO_LARGE' ? 'ARTIFACT_TOO_LARGE' : 'OFFICE_COMPILE_FAILED', 'failed to store generated document', {
        cause: error,
      })
    }

    try {
      await this.audit.artifactCreate?.({
        sessionId: input.sessionId,
        artifactId: record.id,
        kind: spec.kind,
        pages: compiled.pages,
        bytes: record.size,
        digest: record.digest,
        compilerVersion: this.compilerVersion,
        ms: this.now() - startedAt,
      })
    } catch (error) {
      this.log(`office.audit_failed action=artifact.create ${String(error)}`)
    }

    return {
      artifactId: record.id,
      name: record.name,
      mime: record.mime,
      size: record.size,
      digest: record.digest,
      pages: compiled.pages,
      issues,
      version: input.version,
      revision: input.revision,
      specDigest: specRef.digest,
    }
  }

  private async resolveAssets(
    spec: OfficeSpec,
    sessionId: string,
  ): Promise<{ readonly assets: Record<string, ImageAsset>; readonly issues: LintIssue[] }> {
    if (spec.kind !== 'pptx') return { assets: {}, issues: [] }
    const assets: Record<string, ImageAsset> = {}
    const issues: LintIssue[] = []
    for (const [index, slide] of spec.slides.entries()) {
      if (slide.layout !== 'image') continue
      const blobId = slide.image.blobId
      const path = `/slides/${index}/image/blobId`
      if (assets[blobId] !== undefined) continue
      const record = await this.store.get(blobId)
      if (record === undefined || record.sessionId !== sessionId) {
        issues.push({ path, code: 'SPEC_INVALID', severity: 'error', message: 'image artifact is not available in this session' })
        continue
      }
      if (record.status === 'expired') {
        issues.push({ path, code: 'SPEC_INVALID', severity: 'error', message: 'image artifact has expired' })
        continue
      }
      const mime = record.mime.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!IMAGE_MIMES.has(mime)) {
        issues.push({ path, code: 'SPEC_INVALID', severity: 'error', message: 'image must be png|jpeg|webp' })
        continue
      }
      try {
        const loaded = await this.store.read(blobId)
        assets[blobId] = { bytes: loaded.bytes, mime: mime as ImageAsset['mime'] }
      } catch {
        issues.push({ path, code: 'SPEC_INVALID', severity: 'error', message: 'image artifact could not be read' })
      }
    }
    return { assets, issues }
  }

  /** 预览用图片：仅同会话、已就绪且 MIME 白名单内的产物，总预算 16 MiB。 */
  private async resolvePreviewImages(spec: OfficeSpec, sessionId: string): Promise<Record<string, string>> {
    if (spec.kind !== 'pptx') return {}
    const images: Record<string, string> = {}
    let budget = 16 * 1024 * 1024
    for (const slide of spec.slides) {
      if (slide.layout !== 'image') continue
      const blobId = slide.image.blobId
      if (images[blobId] !== undefined) continue
      const record = await this.store.get(blobId)
      if (record === undefined || record.sessionId !== sessionId || record.status !== 'available') continue
      const mime = record.mime.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!IMAGE_MIMES.has(mime) || record.size > budget) continue
      try {
        const loaded = await this.store.read(blobId)
        if (loaded.bytes.byteLength > budget) continue
        budget -= loaded.bytes.byteLength
        images[blobId] = `data:${mime};base64,${Buffer.from(loaded.bytes).toString('base64')}`
      } catch {
        // 预览缺图不阻断：渲染器会显示占位说明。
      }
    }
    return images
  }

  private async loadOwnedArtifact(sessionId: string, artifactId: string): Promise<ArtifactRecord> {
    const record = await this.store.get(artifactId)
    if (record === undefined || record.sessionId !== sessionId || record.status === 'deleted') {
      throw new PobuddyError('ARTIFACT_NOT_FOUND', 'artifact not found')
    }
    return record
  }

  private async loadSpec(digest: string): Promise<OfficeSpec> {
    const bytes = await this.specStore.get(digest)
    if (bytes === undefined) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'document spec is no longer available; generate it again')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    } catch {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'document spec is corrupted')
    }
    if (!isRecord(parsed) || typeof parsed['kind'] !== 'string' || !OFFICE_KINDS.has(parsed['kind'])) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'document spec is invalid')
    }
    return parsed as unknown as OfficeSpec
  }

  private buildOutline(spec: OfficeSpec): Record<string, unknown>[] {
    if (spec.kind === 'pptx') {
      return spec.slides.map((slide, index) => {
        const count =
          slide.layout === 'bullets'
            ? slide.bullets.length
            : slide.layout === 'summary'
              ? slide.points.length
              : slide.layout === 'table'
                ? slide.rows.length
                : slide.layout === 'chart'
                  ? slide.chart.categories.length
                  : slide.layout === 'two-column'
                    ? slide.left.bullets.length + slide.right.bullets.length
                    : slide.layout === 'image'
                      ? 1
                      : 0
        return { path: `/slides/${index}`, layout: slide.layout, title: slide.title, count }
      })
    }
    if (spec.kind === 'docx') {
      return spec.blocks.map((block, index) => ({
        path: `/blocks/${index}`,
        type: block.type,
        title: block.type === 'heading' ? block.text : '',
        count:
          block.type === 'heading' || block.type === 'paragraph' || block.type === 'quote'
            ? 1
            : block.type === 'pagebreak'
              ? 0
              : block.type === 'table'
                ? block.rows.length
                : block.items.length,
      }))
    }
    return spec.sheets.map((sheet, index) => ({
      path: `/sheets/${index}`,
      type: 'sheet',
      title: sheet.name,
      count: sheet.rows.length,
    }))
  }

  private fitOutline(outline: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
    let items = [...outline]
    while (items.length > 1 && Buffer.byteLength(JSON.stringify(items), 'utf8') > 8 * 1024) {
      items = items.slice(0, Math.max(1, Math.floor(items.length * 0.8)))
    }
    return items
  }

  private requireDraft(sessionId: string, docId: string): Draft {
    const draft = this.drafts.get(docId)
    if (draft === undefined || draft.sessionId !== sessionId) {
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'draft not found for this session')
    }
    if (this.now() - draft.updatedAt > this.draftIdleMs) {
      this.drafts.delete(docId)
      throw new PobuddyError('OFFICE_SPEC_INVALID', 'draft expired after idle timeout')
    }
    return draft
  }

  private purgeIdle(): void {
    const cutoff = this.now() - this.draftIdleMs
    for (const [docId, draft] of this.drafts) {
      if (draft.updatedAt <= cutoff) this.drafts.delete(docId)
    }
  }

  private async safeAuditRenderFailed(input: Parameters<NonNullable<OfficeAuditPort['renderFailed']>>[0]): Promise<void> {
    try {
      await this.audit.renderFailed?.(input)
    } catch (error) {
      this.log(`office.audit_failed action=office.render.failed ${String(error)}`)
    }
  }
}

function artifactName(fileName: string | undefined, title: string, kind: OfficeKind): string {
  const raw = (fileName !== undefined && fileName.trim().length > 0 ? fileName : title).normalize('NFC')
  const base = raw
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.[A-Za-z0-9]{1,8}$/u, '')
    .trim()
  return `${base === undefined || base.length === 0 ? 'document' : base}.${kind}`
}
