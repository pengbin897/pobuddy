/** 通用格式化：端侧只做展示，不承担判定。 */

export function formatTokens(value) {
  const number = Number(value ?? 0)
  if (!Number.isFinite(number) || number <= 0) return '0'
  if (number < 1000) return String(Math.round(number))
  const thousands = number / 1000
  const digits = thousands < 10 ? 1 : 0
  return `${thousands.toFixed(digits).replace(/\.0$/, '')}k`
}

export function formatContext(value) {
  const number = Number(value ?? 0)
  if (!Number.isFinite(number) || number <= 0) return '未知'
  if (number >= 1024) return `${Math.round(number / 1024)}K`
  return String(number)
}

export function formatTime(iso) {
  if (typeof iso !== 'string' || iso.length === 0) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (sameDay) return time
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

export function relativeTime(iso, now = Date.now()) {
  if (typeof iso !== 'string' || iso.length === 0) return ''
  const time = new Date(iso).getTime()
  if (Number.isNaN(time)) return ''
  const delta = Math.max(0, now - time)
  const minute = 60_000
  if (delta < minute) return '刚刚'
  if (delta < 60 * minute) return `${Math.floor(delta / minute)} 分钟前`
  if (delta < 24 * 60 * minute) return `${Math.floor(delta / (60 * minute))} 小时前`
  if (delta < 7 * 24 * 60 * minute) return `${Math.floor(delta / (24 * 60 * minute))} 天前`
  return formatTime(iso)
}

export function truncate(value, max = 80) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

export function formatCountdown(seconds) {
  const total = Math.max(0, Math.ceil(Number(seconds ?? 0)))
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
}

export function shortId(value, length = 8) {
  const text = String(value ?? '')
  return text.length <= length ? text : text.slice(0, length)
}

/** 粗略上下文估算：CJK 按 1 token，其他按约 4 字符 1 token。只用于提示，最终以服务端 422 为准。 */
export function estimateTokens(value) {
  const text = String(value ?? '')
  let cjk = 0
  for (const char of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff]/.test(char)) cjk += 1
  }
  const rest = Math.max(0, text.length - cjk)
  return Math.ceil(cjk + rest / 4)
}
