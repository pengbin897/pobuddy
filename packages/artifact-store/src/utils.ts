import { createHash } from 'node:crypto'
import type { ArtifactRecord, ArtifactStatus } from './types.ts'
import { ArtifactStoreError } from './errors.ts'

export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** 单产物上限 100 MiB；Office 文档远小于此值，超出视为异常。 */
export const DEFAULT_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 文件名清洗：去路径、控制字符与 Windows 保留字符，限长 120。 */
export function sanitizeArtifactName(name: string, fallback = 'artifact.bin'): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/["<>|:*?]/g, '_')
    .trim()
  const candidate = cleaned.length === 0 ? fallback : cleaned
  return candidate.slice(0, 120)
}

/** 写入前规范化文件名：空名/纯路径一律拒绝，避免存储层替调用方起名。 */
export function normalizeArtifactName(name: string): string {
  if (name.trim().length === 0) throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', 'artifact name is required')
  const sanitized = sanitizeArtifactName(name, '')
  if (sanitized.length === 0) throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', 'artifact name is invalid')
  return sanitized
}

export function effectiveStatus(record: ArtifactRecord, now: number): ArtifactStatus {
  if (record.status !== 'available') return record.status
  return Date.parse(record.expiresAt) <= now ? 'expired' : 'available'
}

export function withEffectiveStatus(record: ArtifactRecord, now: number): ArtifactRecord {
  const status = effectiveStatus(record, now)
  return status === record.status ? record : { ...record, status }
}

export function assertPutInput(input: { readonly name: string; readonly mime: string; readonly size: number }): void {
  if (input.name.trim().length === 0) throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', 'artifact name is required')
  if (!/^[\w.+-]+\/[\w.+-]+/.test(input.mime)) {
    throw new ArtifactStoreError('ARTIFACT_BAD_REQUEST', `invalid artifact mime "${input.mime}"`)
  }
  if (input.size > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new ArtifactStoreError('ARTIFACT_TOO_LARGE', `artifact exceeds ${DEFAULT_MAX_ARTIFACT_BYTES} bytes`)
  }
}
