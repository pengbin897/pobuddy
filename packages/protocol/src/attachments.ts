/**
 * 附件（设计 `端侧APP工作区权限与文件上传设计.md` §6）。
 *
 * 引用与字节分离：会话条目只带 `UserAttachmentRef`（元数据），不携带内容、
 * 临时路径或 base64。提取文本按 `digest + extractVersion` 不可变，随条目以
 * `context` 保存，重放不会漂移。
 */
export type UploadId = string

export type UploadKind = 'text' | 'image' | 'office' | 'archive' | 'unsupported'

export type UploadState = 'staged' | 'bound' | 'rejected'

export interface UploadExtract {
  readonly status: 'ready' | 'failed' | 'skipped'
  /** 提取器版本；参与缓存键与重放一致性。 */
  readonly version: string
  readonly chars: number
  readonly truncated?: boolean
  readonly error?: { readonly code: string; readonly message: string }
}

/**
 * 图片附件的已校验尺寸。
 *
 * `normalized` 只在源图需要缩放或重编码时存在：源图已满足长边、字节、
 * 8-bit sRGB 单帧要求时，归一化产物就是源字节本身。
 */
export interface UploadImageInfo {
  /** 源图 EXIF 旋转后的感知宽高。 */
  readonly width: number
  readonly height: number
  readonly normalized?: {
    readonly width: number
    readonly height: number
    readonly bytes: number
    readonly mime: string
  }
}

export interface UploadRecord {
  readonly id: UploadId
  readonly sessionId: string
  readonly owner: string
  /** `sha256:<hex>`；相同字节只存一次。 */
  readonly digest: string
  readonly bytes: number
  /** 清洗后的原始文件名；只用于展示与下载。 */
  readonly name: string
  readonly mime: string
  /** 客户端声明的类型；与检测不一致时以检测为准，这里保留原值供审计。 */
  readonly declaredMime?: string
  readonly kind: UploadKind
  readonly state: UploadState
  readonly extract: UploadExtract
  /** 仅图片附件：已解码校验的尺寸与归一化产物。 */
  readonly image?: UploadImageInfo
  readonly createdAt: string
  readonly boundAt?: string
}

/** 会话条目上的附件引用：端侧历史卡片与"查看送入模型的内容"用。 */
export interface UserAttachmentRef {
  readonly id: UploadId
  readonly name: string
  readonly mime: string
  readonly kind: UploadKind
  readonly bytes: number
  readonly digest: string
  readonly extract: UploadExtract
  readonly image?: UploadImageInfo
}

export const UPLOAD_MAX_PER_MESSAGE = 10

export function isUploadId(value: unknown): value is UploadId {
  return typeof value === 'string' && /^up-[0-9a-f-]{8,}$/i.test(value)
}
