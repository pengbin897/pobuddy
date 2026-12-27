import { canonicalBytes } from './canonical.ts'
import { buildDocx } from './docx.ts'
import { buildPptx } from './pptx.ts'
import type { CompileAssets, CompileResult, OfficeSpec } from './types.ts'
import { lintSpec } from './validate.ts'
import { buildXlsx } from './xlsx.ts'
import { writeZip } from './zip.ts'

export const MIME_BY_KIND = {
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
} as const

/**
 * 纯函数编译：Spec → OOXML 字节。不读取网络/文件，不执行任何模型文本。
 * 调用方必须先通过 `validateSpec`；有 error 级问题不得进入编译。
 */
export function compileSpec(spec: OfficeSpec, assets: CompileAssets = {}): CompileResult {
  const issues = lintSpec(spec)
  const entries =
    spec.kind === 'pptx'
      ? buildPptx(spec, assets.images ?? {})
      : spec.kind === 'docx'
        ? buildDocx(spec)
        : buildXlsx(spec)
  const bytes = writeZip(entries)
  const pages =
    spec.kind === 'pptx'
      ? spec.slides.length
      : spec.kind === 'docx'
        ? 1 + spec.blocks.filter((block) => block.type === 'pagebreak').length
        : spec.sheets.length
  return {
    bytes,
    mime: MIME_BY_KIND[spec.kind],
    extension: spec.kind,
    pages,
    issues,
    canonicalSpec: canonicalBytes(spec),
  }
}
