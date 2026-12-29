import { describe, expect, it } from 'vitest'
import type { GatewayChunk, GatewayRequest } from '@pobuddy/protocol'
import type { GatewayModelRoute } from './catalog.ts'
import { OpenAiCompatibleUpstream, sanitizeLogText, type UpstreamRequest } from './upstream.ts'

const route: GatewayModelRoute = {
  modelId: 'qwen2.5-32b-instruct',
  upstreamModel: 'deepseek-v4.1-flash',
  displayName: 'Qwen 32B',
  providerId: 'prov-internal',
  providerName: 'opendesign',
  baseUrl: 'https://amr.example.com/v1/',
  apiKey: 'sk-test',
  timeoutMs: 60_000,
  maxRetries: 0,
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  defaultMaxTokens: 2_048,
  supportsTools: true,
  status: 'enabled',
  providerStatus: 'enabled',
}

const request: GatewayRequest = {
  provider: 'opendesign',
  model: 'qwen2.5-32b-instruct',
  messages: [{ role: 'user', content: 'ping' }],
}

function upstreamRequest(signal: AbortSignal = new AbortController().signal): UpstreamRequest {
  return {
    request,
    messages: request.messages,
    tools: undefined,
    apiKey: 'sk-test',
    signal,
    route,
    maxTokens: 64,
  }
}

/** 把帧序列拼成 SSE 响应，结尾补 `[DONE]`。 */
function sseResponse(frames: readonly unknown[]): Response {
  const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`
  const bytes = new TextEncoder().encode(body)
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

async function collect(chunks: AsyncIterable<GatewayChunk>): Promise<GatewayChunk[]> {
  const out: GatewayChunk[] = []
  for await (const chunk of chunks) out.push(chunk)
  return out
}

describe('OpenAiCompatibleUpstream', () => {
  it('增量帧带 "usage": null 时照常下发，不误报 GATEWAY_UPSTREAM_FAILED', async () => {
    const frames = [
      { choices: [{ index: 0, delta: { reasoning: '想' } }], usage: null },
      { choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }], usage: null },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null },
      { choices: [], usage: { prompt_tokens: 11, completion_tokens: 5 } },
    ]
    const calls: { url: string; body: { model: string }; authorization: string }[] = []
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async (input, init) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as { model: string },
          authorization: new Headers(init?.headers).get('authorization') ?? '',
        })
        return sseResponse(frames)
      },
    })

    const chunks = await collect(upstream.stream(upstreamRequest()))

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://amr.example.com/v1/chat/completions')
    // 上游只认 Provider 登记的上游模型 ID，而不是目录别名。
    expect(calls[0]?.body.model).toBe('deepseek-v4.1-flash')
    expect(calls[0]?.authorization).toBe('Bearer sk-test')
    expect(chunks).toEqual([
      { type: 'reasoning-delta', text: '想' },
      { type: 'text-delta', text: '你好' },
      { type: 'usage', inputTokens: 11, outputTokens: 5 },
      { type: 'finish', reason: 'stop', model: 'qwen2.5-32b-instruct' },
    ])
  })

  it('工具 schema 发上游前包装成 OpenAI 的 {type:"function", function:{...}}', async () => {
    const bodies: { tools?: unknown; messages?: unknown }[] = []
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as { tools?: unknown; messages?: unknown })
        return sseResponse([{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null }])
      },
    })

    await collect(
      upstream.stream({
        ...upstreamRequest(),
        messages: [
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call-1', name: 'office.render', arguments: '{}' }],
          },
          { role: 'tool', content: 'ok', toolCallId: 'call-1' },
          { role: 'user', content: '继续' },
        ],
        tools: [{ name: 'office.render', description: '渲染文档', parameters: { type: 'object', properties: {} } }],
      }),
    )

    // 内部 schema 没有 type/function 层级；严格的上游会以 422 missing field `type` 拒绝。
    // 函数名同样按上游规则消毒：点号替换为下划线。
    expect(bodies[0]?.tools).toEqual([
      {
        type: 'function',
        function: { name: 'office_render', description: '渲染文档', parameters: { type: 'object', properties: {} } },
      },
    ])
    // 历史 tool_calls 里的函数名与工具定义保持一致。
    const history = bodies[0]?.messages as { tool_calls?: { function: { name: string } }[] }[]
    expect(history[0]?.tool_calls?.[0]?.function.name).toBe('office_render')
  })

  it('图片片段映射成 OpenAI 的 image_url data URL，纯文本仍保持字符串', async () => {
    const bodies: { messages?: { content: unknown }[] }[] = []
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as { messages?: { content: unknown }[] })
        return sseResponse([{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: null }])
      },
    })

    await collect(
      upstream.stream({
        ...upstreamRequest(),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA', width: 1, height: 1 },
            ],
          },
          { role: 'user', content: '纯文本' },
        ],
      }),
    )

    expect(bodies[0]?.messages?.[0]?.content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ])
    // 没有图片的消息保持旧格式，上游不需要理解片段数组。
    expect(bodies[0]?.messages?.[1]?.content).toBe('纯文本')
  })

  it('模型返回线上函数名时还原成内部工具名', async () => {
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async () =>
        sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'office_render', arguments: '{}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
            usage: null,
          },
        ]),
    })

    const chunks = await collect(
      upstream.stream({
        ...upstreamRequest(),
        tools: [{ name: 'office.render', description: '渲染文档', parameters: { type: 'object', properties: {} } }],
      }),
    )

    expect(chunks).toContainEqual({ type: 'tool-call', id: 'call-1', name: 'office.render', arguments: '{}' })
  })

  it('上游非 2xx 映射为可重试的错误帧', async () => {
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async () => new Response('{"error":"upstream boom"}', { status: 502 }),
    })

    const chunks = await collect(upstream.stream(upstreamRequest()))

    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({
      type: 'error',
      code: 'GATEWAY_UPSTREAM_FAILED',
      retryable: true,
      upstreamStatus: 502,
    })
  })

  it('上游 400 模型 ID 非法单独归类为 PROVIDER_MODEL_NOT_FOUND 且不可重试', async () => {
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-v4.1-flash.',
            },
          }),
          { status: 400 },
        ),
    })

    const chunks = await collect(upstream.stream(upstreamRequest()))

    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({
      type: 'error',
      code: 'PROVIDER_MODEL_NOT_FOUND',
      retryable: false,
      upstreamStatus: 400,
    })
    const frame = chunks[0]
    expect(frame !== undefined && frame.type === 'error' ? frame.message : '').toContain('upstream opendesign responded 400')
    expect(frame !== undefined && frame.type === 'error' ? frame.message : '').toContain('deepseek-flash')
    expect(frame !== undefined && frame.type === 'error' ? frame.message : '').not.toContain('invalid_request_error')
  })

  it('上游 400 非模型参数错误仍归为 GATEWAY_UPSTREAM_FAILED', async () => {
    const upstream = new OpenAiCompatibleUpstream({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'max_tokens too large' } }), {
          status: 400,
        }),
    })

    const chunks = await collect(upstream.stream(upstreamRequest()))

    expect(chunks[0]).toMatchObject({ type: 'error', code: 'GATEWAY_UPSTREAM_FAILED', retryable: false, upstreamStatus: 400 })
  })

  it('上游错误正文脱敏：去除密钥、URL 凭证与换行', () => {
    const sanitized = sanitizeLogText(
      'Bearer sk-abcdef123456 url https://user:sk-secret123@api.example.com/v1\ninvalid key sk-live-abcdefgh',
    )
    expect(sanitized).not.toContain('sk-abcdef123456')
    expect(sanitized).not.toContain('sk-secret123')
    expect(sanitized).not.toContain('sk-live-abcdefgh')
    expect(sanitized).not.toContain('\n')
    expect(sanitized).toContain('Bearer ***')
  })
})
