import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { GatewayLlmAdapter } from './gateway-adapter.ts'

/** 造一个只回放固定 NDJSON 帧的网关。 */
function adapterWith(frames: readonly unknown[]): GatewayLlmAdapter {
  const body = `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
  return new GatewayLlmAdapter({
    baseUrl: 'http://gateway.test',
    route: 'pobuddy-gateway',
    contextWindow: 128_000,
    fetchImpl: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch,
  })
}

async function collect(adapter: GatewayLlmAdapter): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream({ model: 'test-model', messages: [] } as never)) chunks.push(chunk)
  return chunks
}

describe('GatewayLlmAdapter 终结帧', () => {
  it('aborted 必须带 failure：否则内核 LlmError.fromFailure 会抛 TypeError 并丢弃已流出文本', async () => {
    const chunks = await collect(
      adapterWith([
        { type: 'text-delta', text: '写到一半' },
        { type: 'finish', reason: 'aborted' },
      ]),
    )
    const finish = chunks.at(-1)
    expect(finish).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted', failure: { code: 'GATEWAY_ABORTED' } },
    })
    // 已流出的内容先落块，再收尾。
    expect(chunks.some((chunk) => chunk.type === 'block-end')).toBe(true)
  })

  it('超时错误帧映射成可识别的 GATEWAY_TIMEOUT', async () => {
    const adapter = adapterWith([
      { type: 'error', code: 'GATEWAY_TIMEOUT', message: '模型响应超时（600s），已生成内容未完成', retryable: true },
    ])
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'GATEWAY_TIMEOUT' })
  })

  it('配额错误帧保留可读原因，供控制面落进 system.notice', async () => {
    const detail = '模型配额已用尽：每分钟 token 配额不足（上限 60,000 tokens/分），约 29 秒后可重试'
    const adapter = adapterWith([{ type: 'error', code: 'QUOTA_EXCEEDED', message: detail, retryable: true }])
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', message: detail })
  })
})

describe('GatewayLlmAdapter 图片解析', () => {
  const imageMessage = {
    model: 'test-model',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这张图里是什么' },
          { type: 'image', attachment: { attachmentId: 'up-1', mediaType: 'image/png' } },
        ],
      },
    ],
  }

  function capture(options: { acceptsImage?: (model: string) => boolean; readImage?: any }): {
    adapter: GatewayLlmAdapter
    bodies: { messages: any[] }[]
  } {
    const bodies: { messages: any[] }[] = []
    const adapter = new GatewayLlmAdapter({
      baseUrl: 'http://gateway.test',
      route: 'pobuddy-gateway',
      contextWindow: 128_000,
      ...options,
      fetchImpl: (async (_input: unknown, init: { body?: unknown }) => {
        bodies.push(JSON.parse(String(init?.body)) as { messages: any[] })
        return new Response(`${JSON.stringify({ type: 'finish', reason: 'stop' })}\n`, { status: 200 })
      }) as unknown as typeof fetch,
    })
    return { adapter, bodies }
  }

  it('接受图片时发送 image part，base64 来自解析器', async () => {
    const { adapter, bodies } = capture({
      acceptsImage: () => true,
      readImage: async () => ({ mediaType: 'image/png', data: 'AAAA', width: 4, height: 3 }),
    })
    for await (const _chunk of adapter.stream(imageMessage as never)) void _chunk
    expect(bodies[0]?.messages[0]?.content).toEqual([
      { type: 'text', text: '这张图里是什么' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA', width: 4, height: 3, attachmentId: 'up-1' },
    ])
  })

  it('不接受图片时投影成占位文本，绝不静默丢图', async () => {
    const { adapter, bodies } = capture({ acceptsImage: () => false })
    for await (const _chunk of adapter.stream(imageMessage as never)) void _chunk
    const content = bodies[0]?.messages[0]?.content
    expect(typeof content).toBe('string')
    expect(content).toContain('up-1')
    expect(content).toContain('accepts text only')
  })

  it('接受图片但解析失败时抛错，而不是发一条没有图的请求', async () => {
    const { adapter } = capture({ acceptsImage: () => true, readImage: async () => null })
    await expect(async () => {
      for await (const _chunk of adapter.stream(imageMessage as never)) void _chunk
    }).rejects.toMatchObject({ code: 'UPLOAD_NOT_FOUND' })
  })
})
