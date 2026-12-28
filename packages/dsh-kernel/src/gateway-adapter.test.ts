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
