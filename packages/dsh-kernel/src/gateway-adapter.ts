import {
  HarnessError,
  LlmAdapter,
  attributionHeaders,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  PobuddyError,
  type GatewayChunk,
  type GatewayContentPart,
  type GatewayRequest,
  type GatewayToolSchema,
  type PobuddyErrorCode,
} from '@pobuddy/protocol'

/** 模型目录提供给内核的上下文信息（管理端 §6.5）。 */
export interface ModelContextInfo {
  readonly contextWindow: number
  readonly defaultMaxTokens?: number
}

/** 消息里图片块携带的附件引用；本仓只用到这几个字段。 */
export interface GatewayImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly name?: string
}

/** 解析后的请求图片：已归一化类型、base64 与已校验尺寸。 */
export interface GatewayRequestImage {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly data: string
  readonly width: number
  readonly height: number
}

export interface GatewayAdapterOptions {
  /** 网关基址，例如 http://127.0.0.1:8788。 */
  readonly baseUrl: string
  /** 控制面 → 网关的共享令牌。 */
  readonly bearerToken?: string
  /** provider 路由名；内核侧只认识这个名字，不认识真实厂商。 */
  readonly route: string
  /** 上游 provider 路由（由网关解析），默认与 route 相同。 */
  readonly upstreamProvider?: string
  /** 静态上下文窗口；目录模式应改用 `resolveModelContext`。 */
  readonly contextWindow?: number
  /** 从模型目录解析上下文与默认输出上限；未命中返回 undefined。 */
  readonly resolveModelContext?: (model: string) => ModelContextInfo | undefined
  /**
   * 会话身份（X2/T8）：网关按 `sessionId + userId` 判定 session/member 维度配额。
   * 由 `DshKernelHost.ensureSession` 注入；缺失时只保留 model/org 维度。
   */
  readonly resolveIdentity?: (sessionId: string) => { readonly userId?: string } | undefined
  /**
   * 把附件引用解析成请求字节。缺失时遇到图片一律按「不支持」投影成占位文本，
   * 绝不静默丢弃——那会让模型在没看到图的情况下回答。
   */
  readonly readImage?: (ref: GatewayImageRef, model: string) => Promise<GatewayRequestImage | null>
  /** 当前模型是否接受图片输入；省略按不接受处理。 */
  readonly acceptsImage?: (model: string) => boolean
  readonly fetchImpl?: typeof fetch
}

interface TextBlock {
  readonly index: number
  text: string
  readonly kind: 'text' | 'reasoning'
}

/**
 * `dsh-llm` provider 适配器（设计 §3.2 / 任务 1.4）。
 *
 * 只做三件事：把 DSH 的 GenerateOptions 翻译成网关请求、把 NDJSON 帧翻译回
 * DSH StreamChunk、把 AbortSignal 一路传到网关与上游。**不读任何凭证**。
 */
export class GatewayLlmAdapter extends LlmAdapter {
  readonly route: string
  private readonly options: GatewayAdapterOptions
  private readonly fetchImpl: typeof fetch
  private blocks: TextBlock[] = []

  constructor(options: GatewayAdapterOptions) {
    super()
    this.options = options
    this.route = options.route
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'Pobuddy Model Gateway' }
  }

  /**
   * 上下文窗口来自模型目录，不再写死默认值：未登记就必须失败，
   * 否则内核会按错误窗口裁剪上下文（管理端 §6.5.2）。
   */
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const info = this.options.resolveModelContext?.(model)
    const contextWindow = info?.contextWindow ?? this.options.contextWindow
    if (contextWindow === undefined) {
      throw new PobuddyError('MODEL_NOT_FOUND', `no context window configured for model ${model}`, {
        detail: { model, provider },
      })
    }
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow },
      ...(info?.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: info.defaultMaxTokens }),
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [{ provider, id: 'default', name: 'default' }]
  }

  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model)
    return { model: resolved, stream: (options: GenerateOptions) => this.stream(options) }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const messages = (options.messages ?? []) as unknown as readonly MessageLike[]
    const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    const userId =
      sessionId === undefined ? undefined : this.options.resolveIdentity?.(sessionId)?.userId
    const readImage = this.options.readImage
    const images: ImageResolution = {
      accepts: this.options.acceptsImage?.(options.model) === true,
      ...(readImage === undefined ? {} : { read: (ref: GatewayImageRef) => readImage(ref, options.model) }),
    }
    const request: GatewayRequest = {
      provider: this.options.upstreamProvider ?? this.route,
      model: options.model,
      messages: await toGatewayMessages(messages, images),
      ...(sessionId === undefined ? {} : { sessionId: sessionId as NonNullable<GatewayRequest['sessionId']> }),
      ...(userId === undefined ? {} : { userId: userId as NonNullable<GatewayRequest['userId']> }),
      ...(options.tools === undefined
        ? {}
        : {
            tools: options.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as Record<string, unknown>,
            })) as GatewayToolSchema[],
          }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) }),
    }

    let response: Response
    try {
      response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, '')}/v1/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.bearerToken === undefined ? {} : { authorization: `Bearer ${this.options.bearerToken}` }),
          ...attributionHeaders(),
        },
        body: JSON.stringify(request),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error) {
      throw gatewayError(error, options.signal)
    }

    if (response.body === null) throw gatewayError(new Error('gateway returned no body'), options.signal)

    this.blocks = []
    let finished = false
    const decoder = new TextDecoder()
    let buffer = ''
    const reader = response.body.getReader()

    try {
      outer: for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim()
          buffer = buffer.slice(newlineIndex + 1)
          newlineIndex = buffer.indexOf('\n')
          if (line.length === 0) continue
          let chunk: GatewayChunk
          try {
            chunk = JSON.parse(line) as GatewayChunk
          } catch {
            continue
          }
          if (chunk.type === 'error') {
            for (const mapped of this.closeOpenBlocks()) yield mapped
            // 用 HarnessError 抛出让 DSH 的 LLM 层保留原始错误码（否则会被归一为 UNKNOWN）；
            // PobuddyError 仅作为 cause 保留 retryable 等细节。
            const code = asErrorCode(chunk.code)
            throw new HarnessError(chunk.message, code, {
              cause: new PobuddyError(code, chunk.message, { retryable: chunk.retryable }),
            })
          }
          for (const mapped of this.mapChunk(chunk)) yield mapped
          if (chunk.type === 'finish') {
            finished = true
            break outer
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    if (!finished) {
      // 对端提前关闭：补终结帧，避免上层悬挂。
      for (const mapped of this.closeOpenBlocks()) yield mapped
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  private *mapChunk(chunk: GatewayChunk): Generator<StreamChunk> {
    switch (chunk.type) {
      case 'text-delta': {
        const block = this.ensureBlock('text')
        block.text += chunk.text
        yield { type: 'text-delta', index: block.index, text: chunk.text }
        return
      }
      case 'reasoning-delta': {
        const block = this.ensureBlock('reasoning')
        block.text += chunk.text
        yield { type: 'reasoning-delta', index: block.index, text: chunk.text }
        return
      }
      case 'tool-call': {
        yield* this.closeOpenBlocks()
        const index = this.blocks.length
        this.blocks.push({ index, text: '', kind: 'text' })
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index,
          id: chunk.id as never,
          name: chunk.name,
          argumentsDelta: chunk.arguments,
        }
        yield {
          type: 'block-end',
          index,
          block: { type: 'tool-call', id: chunk.id as never, name: chunk.name, arguments: chunk.arguments },
        }
        return
      }
      case 'usage': {
        yield { type: 'usage', usage: { inputTokens: chunk.inputTokens, outputTokens: chunk.outputTokens } }
        return
      }
      case 'finish': {
        yield* this.closeOpenBlocks()
        if (chunk.reason === 'aborted') {
          // DSH 的 aborted 终结帧必须带 failure：缺了它内核会拿 undefined 取 message 抛 TypeError，
          // 把"请求被中止"变成"内核异常"，已流出的文本也随整轮一起丢弃。这里补一个可读失败。
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: {
                code: 'GATEWAY_ABORTED',
                message: '模型请求被中止（连接断开或客户端取消），本轮输出不完整',
              },
            },
          }
          return
        }
        yield { type: 'finish', reason: { kind: chunk.reason } }
        return
      }
      default:
        return
    }
  }

  private ensureBlock(kind: 'text' | 'reasoning'): TextBlock {
    const existing = this.blocks[this.blocks.length - 1]
    if (existing !== undefined && existing.kind === kind) return existing
    const block: TextBlock = { index: this.blocks.length, text: '', kind }
    this.blocks.push(block)
    if (kind === 'text') {
      // block-start 由调用方按需补发：这里用延迟标记避免与 tool-call 冲突。
    }
    return block
  }

  private *closeOpenBlocks(): Generator<StreamChunk> {
    for (const block of this.blocks) {
      if (block.text.length === 0) continue
      yield {
        type: 'block-end',
        index: block.index,
        block: block.kind === 'reasoning' ? ({ type: 'reasoning', text: block.text } as never) : { type: 'text', text: block.text },
      }
      block.text = ''
    }
  }
}

interface MessageLike {
  readonly role: string
  readonly content?: unknown
  readonly toolCallId?: string
}

/** 图片解析策略：是否接受 + 如何取字节。缺失 read 时一律投影成占位文本。 */
interface ImageResolution {
  readonly accepts: boolean
  readonly read?: (ref: GatewayImageRef) => Promise<GatewayRequestImage | null>
}

function omittedImageText(ref: GatewayImageRef | undefined): string {
  const id = ref?.attachmentId ?? 'unknown'
  return `[image ${id} omitted: the current model accepts text only]`
}

/**
 * 把一条消息的内容转成网关线格式。
 *
 * 只有一个文本片段时塌缩成字符串，绝大多数没有图片的消息因此与旧格式完全一致；
 * 出现图片时才发送片段数组。接受图片但解析失败按错误处理，而不是丢掉图。
 */
async function toContent(content: unknown, images: ImageResolution): Promise<string | GatewayContentPart[]> {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: GatewayContentPart[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: string; text?: unknown; attachment?: GatewayImageRef }
    if (typed.type === 'text') {
      if (typeof typed.text === 'string' && typed.text.length > 0) parts.push({ type: 'text', text: typed.text })
      continue
    }
    if (typed.type !== 'image') continue
    const ref = typed.attachment
    if (!images.accepts || images.read === undefined || ref === undefined) {
      parts.push({ type: 'text', text: omittedImageText(ref) })
      continue
    }
    const image = await images.read(ref)
    if (image === null) {
      throw new PobuddyError('UPLOAD_NOT_FOUND', `图片附件 ${ref.attachmentId} 的内容不可用`)
    }
    parts.push({ type: 'image', ...image, attachmentId: ref.attachmentId })
  }
  // 没有图片时就按旧格式拼接成字符串：多段系统提示等消息与改动前完全一致，
  // 只有真正含图片的消息才发送片段数组。
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
  }
  return parts
}

async function toGatewayMessages(
  messages: readonly MessageLike[],
  images: ImageResolution,
): Promise<GatewayRequest['messages']> {
  const output: GatewayRequest['messages'][number][] = []
  for (const message of messages) {
    const content = await toContent(message.content, images)
    if (message.role === 'assistant') {
      const calls = extractToolCalls(message.content)
      output.push({ role: 'assistant', content, ...(calls.length === 0 ? {} : { toolCalls: calls }) })
      continue
    }
    if (message.role === 'tool') {
      output.push({
        role: 'tool',
        content,
        ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
      })
      continue
    }
    if (message.role === 'system') {
      output.push({ role: 'system', content })
      continue
    }
    output.push({ role: 'user', content })
  }
  return output
}

function extractToolCalls(content: unknown): { id: string; name: string; arguments: string }[] {
  if (!Array.isArray(content)) return []
  const calls: { id: string; name: string; arguments: string }[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: string; id?: string; name?: string; arguments?: string }
    if (typed.type === 'tool-call' && typeof typed.id === 'string' && typeof typed.name === 'string') {
      calls.push({ id: typed.id, name: typed.name, arguments: typed.arguments ?? '{}' })
    }
  }
  return calls
}

function gatewayError(error: unknown, signal: AbortSignal | undefined): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (signal?.aborted === true) {
    const aborted = new Error('gateway request aborted')
    aborted.name = 'AbortError'
    aborted.cause = error
    return aborted
  }
  return new HarnessError(`model gateway: ${message}`, 'GATEWAY_UPSTREAM_FAILED', { cause: error })
}

const ERROR_CODES: ReadonlySet<string> = new Set<string>([
  'GATEWAY_UNAUTHORIZED',
  'GATEWAY_RATE_LIMITED',
  'GATEWAY_UPSTREAM_FAILED',
  'GATEWAY_ABORTED',
  'GATEWAY_TIMEOUT',
  'GATEWAY_CONFIG_STALE',
  'MODEL_NOT_FOUND',
  'MODEL_NOT_VISIBLE',
  'MODEL_DISABLED',
  'MODEL_CONTEXT_EXCEEDED',
  'PROVIDER_UNAUTHORIZED',
  'PROVIDER_UNREACHABLE',
  'PROVIDER_MODEL_NOT_FOUND',
  'QUOTA_EXCEEDED',
  'BAD_REQUEST',
])

function asErrorCode(code: string): PobuddyErrorCode {
  return ERROR_CODES.has(code) ? (code as PobuddyErrorCode) : 'GATEWAY_UPSTREAM_FAILED'
}
