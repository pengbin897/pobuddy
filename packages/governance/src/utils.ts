import { createHash, randomBytes, randomUUID } from 'node:crypto'

export function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString()
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

export function randomToken(): string {
  return `pb_${randomBytes(24).toString('base64url')}`
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 确定性的 JSON 序列化：对象键排序，用于策略校验和。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

export function checksum(value: unknown): string {
  return sha256(stableStringify(value))
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…[截断 ${text.length - max} 字符]`
}

const ABSOLUTE_PATH = /(?:\/(?:Users|home|root|var|tmp|private|opt|srv)\/[^\s"'`,;)\]}]+|[A-Za-z]:\\[^\s"'`,;)\]}]+)/g
const PRIVATE_IP = /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g

/** 管理台投影剥离本地绝对路径与私网地址（功能清单 §7）。 */
export function maskLocalPaths(text: string): string {
  return text.replace(ABSOLUTE_PATH, '<本地路径已剥离>').replace(PRIVATE_IP, '<私网地址已剥离>')
}

export function matchToolPattern(tool: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (pattern.endsWith('*') && tool.startsWith(pattern.slice(0, -1))) return true
    if (pattern === tool) return true
  }
  return false
}

export function isPrivateHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  if (normalized.length === 0) return true
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
  if (normalized === '0.0.0.0' || normalized === '::1' || normalized === '[::1]') return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized)) {
    const parts = normalized.split('.').map(Number)
    const [a = 0, b = 0] = parts
    if (a === 10 || a === 127 || a === 0 || a === 169) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

export function hostMatches(host: string, allowlist: readonly string[]): boolean {
  const normalized = host.trim().toLowerCase()
  for (const raw of allowlist) {
    const allowed = raw.trim().toLowerCase()
    if (allowed.length === 0) continue
    if (allowed === normalized) return true
    if (allowed.startsWith('*.') && normalized.endsWith(allowed.slice(1))) return true
  }
  return false
}

export function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}
