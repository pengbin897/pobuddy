import { createHmac, timingSafeEqual } from 'node:crypto'

export interface ArtifactTicket {
  readonly artifactId: string
  readonly memberId: string
  readonly expiresAt: string
}

interface TicketPayload {
  /** artifact id */
  readonly a: string
  /** member id */
  readonly m: string
  /** 过期时间（epoch 秒） */
  readonly e: number
}

/**
 * 产物下载票据：签名绑定 artifactId + memberId + 过期时间。
 *
 * 端侧 `<a download>` 不能携带 `x-pobuddy-user`，所以下载走短期票据；
 * 票据本身不泄露存储路径，只作为一次下载的 bearer 凭证。
 */
export class ArtifactTicketSigner {
  private readonly key: Buffer
  private readonly now: () => number

  constructor(key: string | Uint8Array, now: () => number = () => Date.now()) {
    const buffer = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key)
    if (buffer.byteLength === 0) throw new Error('artifact ticket key must not be empty')
    this.key = buffer
    this.now = now
  }

  issue(input: {
    readonly artifactId: string
    readonly memberId: string
    readonly ttlSeconds?: number
  }): { readonly token: string; readonly expiresAt: string; readonly url: string } {
    const ttl = Math.max(30, Math.min(3600, Math.floor(input.ttlSeconds ?? 300)))
    const expiresAtSeconds = Math.floor(this.now() / 1000) + ttl
    const payload: TicketPayload = { a: input.artifactId, m: input.memberId, e: expiresAtSeconds }
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const signature = this.sign(body)
    const token = `${body}.${signature}`
    return {
      token,
      expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
      url: `/app/api/artifacts/${encodeURIComponent(input.artifactId)}/content?ticket=${encodeURIComponent(token)}`,
    }
  }

  verify(token: string, artifactId: string): ArtifactTicket | null {
    const separator = token.indexOf('.')
    if (separator <= 0 || separator === token.length - 1) return null
    const body = token.slice(0, separator)
    const signature = token.slice(separator + 1)
    const expected = this.sign(body)
    const received = Buffer.from(signature, 'utf8')
    const wanted = Buffer.from(expected, 'utf8')
    if (received.byteLength !== wanted.byteLength || !timingSafeEqual(received, wanted)) return null

    let payload: TicketPayload
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TicketPayload
    } catch {
      return null
    }
    if (
      typeof payload.a !== 'string' ||
      typeof payload.m !== 'string' ||
      typeof payload.e !== 'number' ||
      payload.a !== artifactId
    ) {
      return null
    }
    if (payload.e * 1000 <= this.now()) return null
    return {
      artifactId: payload.a,
      memberId: payload.m,
      expiresAt: new Date(payload.e * 1000).toISOString(),
    }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url')
  }
}
