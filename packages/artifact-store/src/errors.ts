/** 产物存储的结构化错误码；与协议层 `PobuddyErrorCode` 同名，便于直接映射 HTTP。 */
export type ArtifactStoreErrorCode =
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_EXPIRED'
  | 'ARTIFACT_QUOTA_EXCEEDED'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_INTEGRITY_FAILED'
  | 'ARTIFACT_BAD_REQUEST'

export class ArtifactStoreError extends Error {
  readonly code: ArtifactStoreErrorCode

  constructor(code: ArtifactStoreErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ArtifactStoreError'
    this.code = code
  }
}
