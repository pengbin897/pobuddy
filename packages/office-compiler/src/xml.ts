/** XML 文本/属性转义：所有模型文本一律走这里，禁止拼接未转义字符串。 */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function xmlAttr(value: string | number): string {
  return xmlEscape(String(value))
}

export function xmlText(value: string): string {
  return xmlEscape(value)
}

export const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

export function tag(name: string, attrs: Readonly<Record<string, string | number | undefined>> = {}, body?: string): string {
  const rendered = Object.entries(attrs)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}="${xmlAttr(value ?? '')}"`)
    .join('')
  return body === undefined ? `<${name}${rendered}/>` : `<${name}${rendered}>${body}</${name}>`
}

/** 规范化 UTF-8 字节 → 固定文件名的 base64 辅助（图片索引等确定性命名）。 */
export function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}
