import type { GatewayMessage, GatewayToolSchema } from '@pobuddy/protocol'

/**
 * 输入 token 估算（管理端 §6.5.2 / §6.11）。
 *
 * 只用于「请求前超限判断」这个量级：按字符数/4 估算，再叠加每条消息与工具定义的固定开销。
 * 真实用量以上游返回的 usage 为准；估算偏保守（宁可提前拒绝，也不把必然超限的请求发出去）。
 */
export function estimateInputTokens(
  messages: readonly GatewayMessage[],
  tools: readonly GatewayToolSchema[] | undefined,
): number {
  let characters = 0
  for (const message of messages) {
    characters += contentCharacters(message.content)
    characters += 8
    if (message.toolCallId !== undefined) characters += message.toolCallId.length
    for (const call of message.toolCalls ?? []) {
      characters += call.id.length + call.name.length + call.arguments.length
    }
  }
  if (tools !== undefined && tools.length > 0) characters += JSON.stringify(tools).length
  return Math.ceil(characters / 4) + 16
}

/**
 * 图片按固定等价字符折算。
 *
 * 直接累加 base64 长度会把一张图算成上万 token，导致明明在窗口内的请求被提前拒绝；
 * 这里按「一张图约一千 token」的保守经验值计入。
 */
const IMAGE_CHARACTER_EQUIVALENT = 4_000

function contentCharacters(content: GatewayMessage['content']): number {
  if (typeof content === 'string') return content.length
  let total = 0
  for (const part of content) {
    total += part.type === 'text' ? part.text.length : IMAGE_CHARACTER_EQUIVALENT
  }
  return total
}

/** 输出上限：请求值不得超过模型硬上限；未指定时取模型默认值。 */
export function clampMaxOutputTokens(requested: number | undefined, maxOutputTokens: number, defaultMaxTokens: number): number {
  const value = requested ?? defaultMaxTokens
  if (!Number.isFinite(value)) return Math.min(defaultMaxTokens, maxOutputTokens)
  return Math.max(1, Math.min(Math.floor(value), maxOutputTokens))
}
