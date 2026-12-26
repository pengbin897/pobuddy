import type { LocalToolHandler } from '@pobuddy/exec-host'
import type { KernelToolDescriptor } from '@pobuddy/dsh-kernel'
import type { JsonObject, TrustLevel } from '@pobuddy/protocol'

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
