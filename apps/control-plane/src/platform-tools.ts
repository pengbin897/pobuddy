import type { LocalToolHandler } from '@pobuddy/exec-host'
import type { KernelToolDescriptor } from '@pobuddy/dsh-kernel'
import type { JsonObject, TrustLevel } from '@pobuddy/protocol'
import { PobuddyError } from '@pobuddy/protocol'
import type { ArtifactStore } from '@pobuddy/artifact-store'

/**
 * 本部署可用的工具（G1）。
 *
 * 目录是显式注入的：没有登记的工具不会暴露给模型，也不存在"隐式内置工具"。
 * 真实工具（fs/bash/browser/MCP）按 M/S 组工作项逐步补齐；`platform.echo`
 * 只用于自检与端到端验收（可信、只读、无副作用）。
 */
export interface PlatformTool {
  readonly name: string
  readonly description: string
  readonly trust: TrustLevel
  readonly parameters: JsonObject
  readonly timeoutMs?: number
  readonly execute: LocalToolHandler
}

export function toToolDescriptor(tool: PlatformTool): KernelToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    trust: tool.trust,
    parameters: tool.parameters,
    ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }),
  }
}

/** 端到端自检工具：回显参数，验证"声明 → 暴露 → 执行 → 落库"。 */
export function createEchoTool(): PlatformTool {
  return {
    name: 'platform.echo',
    description: '回显传入的文本。只读、无副作用，用于验证工具执行链路。',
    trust: 'trusted',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要回显的文本' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (request) => {
      const text = typeof request.args['text'] === 'string' ? request.args['text'] : ''
      return { output: { echoed: text } }
    },
  }
}

const MAX_DEMO_TEXT = 100_000

/**
 * 产物链自检工具（O1）：写一个真实文件到 Artifact Store，并把引用放进
 * `ExecInvokeResult.artifacts`。它用于在接入 Office 编译器前先验证
 * 「工具产出 → tool.result.artifactRefs → 端侧产物卡 → 鉴权下载 → 审计」全链路。
 */
export function createArtifactDemoTool(options: { readonly store: ArtifactStore; readonly ttlMs?: number }): PlatformTool {
  return {
    name: 'platform.artifact.demo',
    description: '生成一个演示用文本产物（txt），用于验证产物存储、引用与下载链路。只写产物，不改工作区。',
    trust: 'trusted',
    timeoutMs: 15_000,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: `产物内容，最多 ${MAX_DEMO_TEXT} 字符` },
        fileName: { type: 'string', description: '下载文件名；省略时自动生成' },
      },
      additionalProperties: false,
    },
    execute: async (request) => {
      const text = typeof request.args['text'] === 'string' ? request.args['text'] : 'pobuddy artifact demo\n'
      if (Buffer.byteLength(text, 'utf8') > MAX_DEMO_TEXT) {
        throw new PobuddyError('ARTIFACT_TOO_LARGE', `demo artifact exceeds ${MAX_DEMO_TEXT} bytes`)
      }
      const requestedName = typeof request.args['fileName'] === 'string' ? request.args['fileName'].trim() : ''
      const fileName =
        requestedName.length === 0 ? `artifact-demo-${new Date().toISOString().replace(/[:.]/g, '-')}.txt` : requestedName
      const record = await options.store.put({
        sessionId: request.sessionId,
        name: fileName,
        mime: 'text/plain; charset=utf-8',
        bytes: Buffer.from(text, 'utf8'),
        tool: 'platform.artifact.demo',
        callId: String(request.callId),
        ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
        meta: { demo: true },
      })
      return {
        output: {
          artifactId: record.id,
          name: record.name,
          mime: record.mime,
          size: record.size,
          digest: record.digest,
        },
        artifacts: [
          {
            id: record.id,
            digest: record.digest,
            size: record.size,
            mime: record.mime,
            name: record.name,
            createdAt: record.createdAt,
          },
        ],
      }
    },
  }
}
