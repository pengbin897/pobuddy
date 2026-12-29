import { asSessionId } from '@pobuddy/protocol'
import type { GatewayContentPart } from '@pobuddy/protocol'
import { describe, expect, it } from 'vitest'
import { AttachClient, startTestPlatform, type TestPlatform } from './helpers.ts'

/**
 * 图片进入模型的端到端约束（设计 §6.3「视觉模型」）。
 *
 * 三条必须同时成立：
 *   1. 视觉模型下网关收到 image part，尺寸与 base64 都来自归一化产物；
 *   2. transcript 只存引用，原文与 base64 都不落库；
 *   3. 纯文本模型下图片被投影成确定性占位文本，网关兜底拒绝带图请求。
 */

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

interface AppResponse {
  status: number
  json: any
}

async function appFetch(
  test: TestPlatform,
  path: string,
  init: { method?: string; member?: string; body?: unknown; headers?: Record<string, string>; raw?: Uint8Array } = {},
): Promise<AppResponse> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.member !== undefined) headers['x-pobuddy-user'] = init.member
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${test.platform.url}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(init.raw === undefined ? {} : { body: init.raw }),
  })
  return { status: response.status, json: await response.json().catch(() => undefined) }
}

async function connect(test: TestPlatform, sessionId: string): Promise<AttachClient> {
  const client = await AttachClient.connect(test.platform, {
    type: 'hello',
    sessionId: asSessionId(sessionId),
    memberId: 'u-chen',
  })
  await client.waitFor((frames) => frames.some((item) => item.type === 'welcome' || item.type === 'error'))
  return client
}

async function submitWithImage(test: TestPlatform, sessionId: string, uploadId: string): Promise<void> {
  const client = await connect(test, sessionId)
  client.send({
    type: 'submit',
    submissionId: `img-${Date.now()}` as never,
    input: { text: '这张图里有什么？', uploadIds: [uploadId] },
  })
  await client.waitFor((frames) =>
    frames.some(
      (item) =>
        item.type === 'event' &&
        item.event.kind === 'entries' &&
        item.event.entries.some((entry) => entry.type === 'assistant.message'),
    ),
  )
  client.close()
}

function imageParts(test: TestPlatform): GatewayContentPart[] {
  const parts: GatewayContentPart[] = []
  for (const request of test.script.received) {
    for (const message of request.messages) {
      if (typeof message.content === 'string') continue
      for (const part of message.content) if (part.type === 'image') parts.push(part)
    }
  }
  return parts
}

describe('2.3 图片输入（视觉模型）', () => {
  it('视觉模型：上传→提交→网关收到 image part，transcript 只存引用', async () => {
    const test = await startTestPlatform({ turns: [{ text: '我看到图片了。' }], clientApp: { enabled: true } })
    try {
      const session = await appFetch(test, '/app/api/sessions', {
        method: 'POST',
        member: 'u-chen',
        body: { model: 'test-model' },
      })
      expect(session.status).toBe(201)

      const uploaded = await appFetch(
        test,
        `/app/api/sessions/${session.json.id}/uploads?name=${encodeURIComponent('shot.png')}&declaredType=${encodeURIComponent('image/png')}`,
        { method: 'POST', member: 'u-chen', headers: { 'content-type': 'application/octet-stream' }, raw: PNG_1X1 },
      )
      expect(uploaded.status).toBe(201)
      expect(uploaded.json.upload).toMatchObject({ kind: 'image', mime: 'image/png', state: 'staged' })
      expect(uploaded.json.upload.image).toEqual({ width: 1, height: 1 })

      await submitWithImage(test, session.json.id, uploaded.json.upload.id)

      const parts = imageParts(test)
      expect(parts).toHaveLength(1)
      expect(parts[0]).toMatchObject({
        type: 'image',
        mediaType: 'image/png',
        width: 1,
        height: 1,
        attachmentId: uploaded.json.upload.id,
      })
      expect(parts[0]?.type === 'image' ? parts[0].data.length : 0).toBeGreaterThan(0)

      const page = await appFetch(test, `/app/api/sessions/${session.json.id}/entries?limit=10`, { member: 'u-chen' })
      const userEntry = page.json.entries.find((entry: any) => entry.type === 'user.message')
      expect(userEntry.data.text).toBe('这张图里有什么？')
      expect(userEntry.data.attachments[0]).toMatchObject({ kind: 'image', image: { width: 1, height: 1 } })
      // base64 绝不进 transcript。
      expect(JSON.stringify(userEntry.data)).not.toContain(parts[0]?.type === 'image' ? parts[0].data.slice(0, 24) : '')
    } finally {
      await test.close()
    }
  })

  it('纯文本模型：图片投影成占位文本，请求里没有 image part', async () => {
    const test = await startTestPlatform({ turns: [{ text: '好的。' }], clientApp: { enabled: true } })
    try {
      const session = await appFetch(test, '/app/api/sessions', {
        method: 'POST',
        member: 'u-chen',
        body: { model: 'prov-deepseek/deepseek-v4-pro' },
      })
      expect(session.status).toBe(201)

      const uploaded = await appFetch(
        test,
        `/app/api/sessions/${session.json.id}/uploads?name=${encodeURIComponent('shot.png')}&declaredType=${encodeURIComponent('image/png')}`,
        { method: 'POST', member: 'u-chen', headers: { 'content-type': 'application/octet-stream' }, raw: PNG_1X1 },
      )
      expect(uploaded.status).toBe(201)

      // 提交不再被拒绝：图片能进记录，只是这一轮模型看不到。
      await submitWithImage(test, session.json.id, uploaded.json.upload.id)

      expect(imageParts(test)).toHaveLength(0)
      const texts = test.script.received.flatMap((request) => request.messages).map((message) => String(message.content))
      expect(texts.some((text) => text.includes('accepts text only'))).toBe(true)

      const page = await appFetch(test, `/app/api/sessions/${session.json.id}/entries?limit=10`, { member: 'u-chen' })
      const userEntry = page.json.entries.find((entry: any) => entry.type === 'user.message')
      expect(userEntry.data.attachments[0].kind).toBe('image')
      expect(userEntry.data.text).toBe('这张图里有什么？')
    } finally {
      await test.close()
    }
  })

  it('网关兜底：纯文本路由收到 image part 返回 UPLOAD_VISION_UNAVAILABLE', async () => {
    const test = await startTestPlatform({ turns: [{ text: '不应到达。' }] })
    try {
      const response = await fetch(`${test.gateway.url}/v1/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'test-upstream',
          model: 'prov-deepseek/deepseek-v4-pro',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '看图' },
                { type: 'image', mediaType: 'image/png', data: 'AAAA', width: 1, height: 1 },
              ],
            },
          ],
        }),
      })
      expect(response.status).toBe(400)
      const body = (await response.json()) as { code: string }
      expect(body.code).toBe('UPLOAD_VISION_UNAVAILABLE')
      expect(test.script.received).toHaveLength(0)
    } finally {
      await test.close()
    }
  })
})
