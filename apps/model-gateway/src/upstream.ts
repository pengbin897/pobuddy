import type { GatewayChunk, GatewayMessage, GatewayRequest, GatewayToolSchema } from '@pobuddy/protocol'
import type { GatewayModelRoute } from './catalog.ts'

export interface UpstreamRequest {
  readonly request: GatewayRequest
  readonly messages: readonly GatewayMessage[]
  readonly tools: readonly GatewayToolSchema[] | undefined
  readonly apiKey: string
  readonly signal: AbortSignal
  /** 目录解析出的 Provider 路由；省略时回落到构造参数（兼容旧调用）。 */
  readonly route?: GatewayModelRoute
  /** 网关截断后的输出上限；省略时使用请求本身的值。 */
  readonly maxTokens?: number
}

/** 上游 provider 适配：把网关请求变成统一的下行帧流。 */
export interface Upstream {
  readonly id: string
  stream(request: UpstreamRequest): AsyncIterable<GatewayChunk>
}

export interface OpenAiCompatibleOptions {
  /** 静态基址；目录模式下由每条路由自带 baseUrl，可省略。 */
  readonly baseUrl?: string
  readonly provider?: string
  readonly fetchImpl?: typeof fetch
}

/**
 * OpenAI 兼容上游（DeepSeek / vLLM / 内部推理服务同构）。
 * 负责把 SSE 增量翻译成网关下行帧；`signal` 中止时立即结束并给出 aborted 终结帧。
 */
export class OpenAiCompatibleUpstream implements Upstream {
  readonly id: string
  private readonly baseUrl: string | undefined
  private readonly provider: string
  private readonly fetchImpl: typeof fetch

  constructor(options: OpenAiCompatibleOptions = {}) {
    this.baseUrl = options.baseUrl === undefined ? undefined : options.baseUrl.replace(/\/+$/, '')
    this.provider = options.provider ?? 'openai-compatible'
    this.id = `openai-compatible:${this.provider}`
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async *stream(request: UpstreamRequest): AsyncIterable<GatewayChunk> {
    const baseUrl = request.route?.baseUrl ?? this.baseUrl
    if (baseUrl === undefined || baseUrl.length === 0) {
      yield {
        type: 'error',
        code: 'PROVIDER_UNREACHABLE',
        message: `provider ${request.route?.providerName ?? this.provider} has no base url`,
        retryable: false,
      }
      return
    }
    const providerName = request.route?.providerName ?? this.provider
    // 目录模型 ID 只是网关对外的别名；上游只认 Provider 侧登记的模型 ID。
    const upstreamModel = request.route?.upstreamModel ?? request.route?.modelId ?? request.request.model
    // 内部工具名允许点号（office.render）；上游函数名只接受 [a-zA-Z0-9_-]，需双向映射。
    const toolNames = buildToolNameMap(request.tools, request.messages)
    const wireName = (name: string): string => toolNames.toWire.get(name) ?? name
    const body: Record<string, unknown> = {
      model: upstreamModel,
      messages: request.messages.map((message) => ({
        role: message.role,
        content: toUpstreamContent(message.content),
        ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
        ...(message.toolCalls === undefined
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: wireName(call.name), arguments: call.arguments },
              })),
            }),
      })),
      stream: true,
      stream_options: { include_usage: true },
    }
    if (request.tools !== undefined && request.tools.length > 0) {
      // 内部工具 schema 只有 name/description/parameters；上游 OpenAI 协议还要外层
      // `{type: "function", function: {...}}`，严格实现会以 422 拒绝缺 type 的请求。
      body['tools'] = request.tools.map((tool) => ({
        type: 'function',
        function: { name: wireName(tool.name), description: tool.description, parameters: tool.parameters },
      }))
    }
    const maxTokens = request.maxTokens ?? request.request.maxTokens
    if (maxTokens !== undefined) body['max_tokens'] = maxTokens
    if (request.request.reasoningEffort !== undefined) body['reasoning_effort'] = request.request.reasoningEffort

    let response: Response
    try {
      response = await this.postWithRetry(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, body, request, providerName)
    } catch (error) {
      yield abortOrError(error, request.signal)
      return
    }

    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => '')
      yield classifyUpstreamError(response.status, text, providerName)
      return
    }

    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>()
    let finishReason: 'stop' | 'tool-calls' | 'max-tokens' = 'stop'

    try {
      for await (const event of parseSse(response.body)) {
        const choice = event['choices']?.[0]
        // 增量帧普遍带 "usage": null（只有末帧才填值），null 不等于未提供。
        const usage = event['usage']
        if (usage !== null && usage !== undefined && typeof usage === 'object') {
          const record = usage as Record<string, unknown>
          yield {
            type: 'usage',
            inputTokens: Number(record['prompt_tokens'] ?? 0),
            outputTokens: Number(record['completion_tokens'] ?? 0),
          }
        }
        if (choice === undefined) continue
        const delta = choice['delta'] ?? {}
        const reasoning = delta['reasoning_content'] ?? delta['reasoning']
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          yield { type: 'reasoning-delta', text: reasoning }
        }
        const content = delta['content']
        if (typeof content === 'string' && content.length > 0) {
          yield { type: 'text-delta', text: content }
        }
        const calls = delta['tool_calls']
        if (Array.isArray(calls)) {
          for (const raw of calls) {
            const index = Number(raw['index'] ?? 0)
            const existing = toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
            const fn = raw['function'] ?? {}
            const next = {
              id: typeof raw['id'] === 'string' && raw['id'].length > 0 ? raw['id'] : existing.id,
              name: typeof fn['name'] === 'string' && fn['name'].length > 0 ? fn['name'] : existing.name,
              arguments: existing.arguments + (typeof fn['arguments'] === 'string' ? fn['arguments'] : ''),
            }
            toolCalls.set(index, next)
          }
        }
        const reason = choice['finish_reason']
        if (reason === 'length') finishReason = 'max-tokens'
        else if (reason === 'tool_calls') finishReason = 'tool-calls'
        else if (reason === 'stop') finishReason = 'stop'
      }
    } catch (error) {
      yield abortOrError(error, request.signal)
      return
    }

    for (const [index, call] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: 'tool-call',
        id: call.id.length > 0 ? call.id : `call_${index}`,
        // 模型返回的是线上名（office_render），交回内核前还原成内部名（office.render）。
        name: toolNames.toOriginal.get(call.name) ?? call.name,
        arguments: call.arguments.length > 0 ? call.arguments : '{}',
      }
    }
    if (toolCalls.size > 0 && finishReason === 'stop') finishReason = 'tool-calls'
    yield { type: 'finish', reason: finishReason, model: request.request.model }
  }

  /** 仅对网络失败与 5xx 重试；4xx（鉴权/参数）不重试，避免放大错误。 */
  private async postWithRetry(
    url: string,
    body: Record<string, unknown>,
    request: UpstreamRequest,
    providerName: string,
  ): Promise<Response> {
    const attempts = 1 + Math.max(0, Math.min(request.route?.maxRetries ?? 0, 3))
    let lastError: unknown
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${request.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: request.signal,
        })
        if (response.status < 500 || attempt === attempts) return response
        lastError = new Error(`upstream ${providerName} responded ${response.status}`)
        await response.text().catch(() => '')
      } catch (error) {
        lastError = error
        if (request.signal.aborted || attempt === attempts) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
}

interface ToolNameMap {
  /** 内部名 → 线上函数名。 */
  readonly toWire: Map<string, string>
  /** 线上函数名 → 内部名。 */
  readonly toOriginal: Map<string, string>
}

/**
 * 上游 OpenAI 协议的内容格式：纯文本保持字符串，含图片时映射成 part 数组。
 * 图片用 data URL 内联，不暴露任何存储路径或对象地址。
 */
function toUpstreamContent(content: GatewayMessage['content']): unknown {
  if (typeof content === 'string') return content
  return content.map((part) =>
    part.type === 'image'
      ? { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } }
      : { type: 'text', text: part.text },
  )
}

/**
 * 内部工具名可能带命名空间点号（office.render）；上游 OpenAI 函数名只接受
 * `[a-zA-Z0-9_-]` 且 ≤64 字符。此处生成确定性的双向映射，非法字符替换为 `_`，
 * 冲突时追加序号，保证同一请求内工具定义、历史 tool_calls 与回传帧名称一致。
 */
function buildToolNameMap(
  tools: readonly GatewayToolSchema[] | undefined,
  messages: readonly GatewayMessage[],
): ToolNameMap {
  const toWire = new Map<string, string>()
  const toOriginal = new Map<string, string>()
  const names = new Set<string>()
  for (const tool of tools ?? []) names.add(tool.name)
  for (const message of messages) for (const call of message.toolCalls ?? []) names.add(call.name)
  for (const name of names) {
    const base = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'tool'
    let wire = base
    let suffix = 1
    while (toOriginal.has(wire)) {
      suffix += 1
      const tail = `_${suffix}`
      wire = `${base.slice(0, 64 - tail.length)}${tail}`
    }
    toWire.set(name, wire)
    toOriginal.set(wire, name)
  }
  return { toWire, toOriginal }
}

async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<Record<string, any>> {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') return
          if (payload.length > 0) {
            try {
              yield JSON.parse(payload) as Record<string, any>
            } catch {
              // 上游心跳或非 JSON 行，忽略。
            }
          }
        }
        newlineIndex = buffer.indexOf('\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** 脱敏并压缩上游错误正文：去除密钥、URL 凭证与换行，供日志与错误帧复用。 */
export function sanitizeLogText(text: string, maxLength = 300): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|pk|api)[-_][A-Za-z0-9._-]{6,}/gi, '***')
    .replace(/\bhttps?:\/\/[^/\s]+/gi, (url) => url.replace(/:\/\/[^@\s]*@/, '://***@'))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

/** 从上游错误正文提取精简 message（兼容 OpenAI `error.message` 与纯文本）。 */
function upstreamErrorDetail(text: string): string {
  const trimmed = text.trim()
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      const error = record['error']
      if (error !== null && typeof error === 'object') {
        const message = (error as Record<string, unknown>)['message']
        if (typeof message === 'string' && message.trim().length > 0) return sanitizeLogText(message)
      } else if (typeof error === 'string' && error.trim().length > 0) {
        return sanitizeLogText(error)
      }
      const message = record['message']
      if (typeof message === 'string' && message.trim().length > 0) return sanitizeLogText(message)
    }
  } catch {
    // 非 JSON 正文按纯文本处理。
  }
  return sanitizeLogText(trimmed)
}

/**
 * 上游 HTTP 错误 → 网关错误帧。
 * 400 中与模型 ID 关联的 invalid_request_error 单独归类，避免与「服务不可用」混淆。
 */
export function classifyUpstreamError(
  status: number,
  text: string,
  providerName: string,
): Extract<GatewayChunk, { type: 'error' }> {
  const detail = upstreamErrorDetail(text)
  const raw = text.toLowerCase()
  const lower = detail.toLowerCase()
  const invalidModel =
    status === 400 &&
    (lower.includes('model') || raw.includes('"param":"model"')) &&
    (raw.includes('invalid_request_error') ||
      lower.includes('supported') ||
      lower.includes('not found') ||
      lower.includes('does not exist') ||
      lower.includes('unknown') ||
      lower.includes('unsupported'))
  const code =
    status === 401 || status === 403
      ? 'PROVIDER_UNAUTHORIZED'
      : status === 429
        ? 'GATEWAY_RATE_LIMITED'
        : invalidModel
          ? 'PROVIDER_MODEL_NOT_FOUND'
          : 'GATEWAY_UPSTREAM_FAILED'
  return {
    type: 'error',
    code,
    message: `upstream ${providerName} responded ${status}: ${detail}`,
    retryable: status >= 500 || status === 429,
    upstreamStatus: status,
  }
}

function abortOrError(error: unknown, signal: AbortSignal): GatewayChunk {
  if (signal.aborted) return { type: 'finish', reason: 'aborted' }
  return {
    type: 'error',
    code: 'GATEWAY_UPSTREAM_FAILED',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  }
}
