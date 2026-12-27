import type { LocalToolHandler } from '@pobuddy/exec-host'
import type { JsonObject } from '@pobuddy/protocol'
import { PobuddyError } from '@pobuddy/protocol'
import type { PlatformTool } from '../platform-tools.ts'
import { OfficeService, type OfficeServiceOptions, type OfficeWriteOp, type RenderResult } from './service.ts'

function argString(args: JsonObject, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

function requiredString(args: JsonObject, key: string): string {
  const value = argString(args, key)
  if (value === undefined || value.trim().length === 0) {
    throw new PobuddyError('OFFICE_SPEC_INVALID', `"${key}" is required`)
  }
  return value
}

function requiredOps(args: JsonObject): OfficeWriteOp[] {
  const value = args['ops']
  if (!Array.isArray(value) || value.length === 0) {
    throw new PobuddyError('OFFICE_SPEC_INVALID', '"ops" must be a non-empty array')
  }
  return value as unknown as OfficeWriteOp[]
}

function renderOutput(result: RenderResult): JsonObject {
  return {
    artifactId: result.artifactId,
    name: result.name,
    mime: result.mime,
    size: result.size,
    digest: result.digest,
    pages: result.pages,
    issues: result.issues as unknown as JsonObject[],
    version: result.version,
    revision: result.revision,
    specDigest: result.specDigest,
  } as unknown as JsonObject
}

function artifactRef(result: RenderResult): {
  id: string
  digest: string
  size: number
  mime: string
  name: string
} {
  return { id: result.artifactId, digest: result.digest, size: result.size, mime: result.mime, name: result.name }
}

export const OFFICE_TOOL_NAMES = [
  'office.begin',
  'office.write',
  'office.validate',
  'office.render',
  'office.inspect',
  'office.list',
  'office.revise',
] as const

const OPS_SCHEMA: JsonObject = {
  type: 'array',
  description: 'JSON Pointer 补丁：set / append / remove；path 形如 /slides/0/title',
  items: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['set', 'append', 'remove'] },
      path: { type: 'string' },
      value: {},
    },
    required: ['op', 'path'],
    additionalProperties: false,
  },
}

function handler(fn: LocalToolHandler): LocalToolHandler {
  return fn
}

export function createOfficeTools(service: OfficeService): PlatformTool[] {
  return [
    {
      name: 'office.begin',
      description:
        '创建 Office 文档草稿（PPTX/DOCX/XLSX）。模型只写结构化 Spec，不写 XML 或文件路径；随后用 office.write 填内容、office.render 生成可下载文件。',
      trust: 'trusted',
      timeoutMs: 5_000,
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['pptx', 'docx', 'xlsx'], description: '文档类型' },
          title: { type: 'string', description: '文档标题，≤ 60 字' },
          theme: { type: 'string', description: '主题 id；缺省 gov-blue' },
          template: { type: 'string', description: 'v1 模板未启用；传入非空值会被拒绝' },
        },
        required: ['kind', 'title'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const template = argString(request.args, 'template')
        const result = service.begin({
          sessionId: request.sessionId,
          kind: requiredString(request.args, 'kind'),
          title: requiredString(request.args, 'title'),
          ...(argString(request.args, 'theme') === undefined ? {} : { theme: argString(request.args, 'theme') ?? '' }),
          ...(template === undefined ? {} : { template }),
        })
        return { output: result as unknown as JsonObject }
      }),
    },
    {
      name: 'office.write',
      description:
        '向文档草稿应用 JSON Pointer 补丁（set/append/remove）。追加页面/段落/工作表用 append；kind 与 specVersion 不可修改。',
      trust: 'trusted',
      timeoutMs: 5_000,
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string' },
          ops: OPS_SCHEMA,
        },
        required: ['docId', 'ops'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const result = service.write({
          sessionId: request.sessionId,
          docId: requiredString(request.args, 'docId'),
          ops: requiredOps(request.args),
        })
        return { output: result as unknown as JsonObject }
      }),
    },
    {
      name: 'office.validate',
      description: '只跑 schema 与 lint，不编译、不产文件。模型自检用；返回结构化 issues（含 TEXT_OVERFLOW 等警告）。',
      trust: 'trusted',
      timeoutMs: 5_000,
      parameters: {
        type: 'object',
        properties: { docId: { type: 'string' } },
        required: ['docId'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const result = service.validate({
          sessionId: request.sessionId,
          docId: requiredString(request.args, 'docId'),
        })
        return { output: result as unknown as JsonObject }
      }),
    },
    {
      name: 'office.render',
      description:
        '把草稿编译成 PPTX/DOCX/XLSX 并写入产物库，返回 artifactId 与可下载产物卡。有 error 级 lint 时不产文件。',
      trust: 'trusted',
      timeoutMs: 30_000,
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string' },
          fileName: { type: 'string', description: '下载文件名；扩展名由 kind 强制' },
          parentId: { type: 'string', description: '可选：基于哪个旧产物生成新版本' },
        },
        required: ['docId'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const fileName = argString(request.args, 'fileName')
        const parentId = argString(request.args, 'parentId')
        const result = await service.render({
          sessionId: request.sessionId,
          docId: requiredString(request.args, 'docId'),
          callId: String(request.callId),
          ...(fileName === undefined ? {} : { fileName }),
          ...(parentId === undefined ? {} : { parentId }),
        })
        return { output: renderOutput(result), artifacts: [artifactRef(result)] }
      }),
    },
    {
      name: 'office.inspect',
      description:
        '读取已落库产物的 Spec 大纲（页码/段落/工作表路径与标题），用于跨轮改稿。只返回大纲，不返回正文。',
      trust: 'trusted',
      timeoutMs: 5_000,
      parameters: {
        type: 'object',
        properties: { artifactId: { type: 'string' } },
        required: ['artifactId'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const result = await service.inspect({
          sessionId: request.sessionId,
          artifactId: requiredString(request.args, 'artifactId'),
        })
        return { output: result as unknown as JsonObject }
      }),
    },
    {
      name: 'office.list',
      description: '列出本会话最近的 Office 产物（默认 10、上限 50），上下文被裁剪后用于找回 artifactId。',
      trust: 'trusted',
      timeoutMs: 5_000,
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const rawLimit = request.args['limit']
        const result = await service.list({
          sessionId: request.sessionId,
          ...(typeof rawLimit === 'number' ? { limit: rawLimit } : {}),
        })
        return { output: result as unknown as JsonObject }
      }),
    },
    {
      name: 'office.revise',
      description:
        '基于已有产物改稿：读回原 Spec，应用 JSON Pointer 补丁后重新编译为新版本（parentId 指向旧产物）。kind 不可变。',
      trust: 'trusted',
      timeoutMs: 30_000,
      parameters: {
        type: 'object',
        properties: {
          artifactId: { type: 'string' },
          ops: OPS_SCHEMA,
          fileName: { type: 'string' },
        },
        required: ['artifactId', 'ops'],
        additionalProperties: false,
      },
      execute: handler(async (request) => {
        const fileName = argString(request.args, 'fileName')
        const result = await service.revise({
          sessionId: request.sessionId,
          artifactId: requiredString(request.args, 'artifactId'),
          ops: requiredOps(request.args),
          callId: String(request.callId),
          ...(fileName === undefined ? {} : { fileName }),
        })
        return { output: renderOutput(result), artifacts: [artifactRef(result)] }
      }),
    },
  ]
}

export interface OfficeSuite {
  readonly service: OfficeService
  readonly tools: readonly PlatformTool[]
}

export function createOfficeSuite(options: OfficeServiceOptions): OfficeSuite {
  const service = new OfficeService(options)
  return { service, tools: createOfficeTools(service) }
}
