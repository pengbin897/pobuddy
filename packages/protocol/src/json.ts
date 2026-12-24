/** 无损 JSON 值。写入存储前统一按此类型校验，避免落库后不可复原。 */
export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue }
export type JsonObject = { readonly [key: string]: JsonValue }

/** 断言一个值是无损 JSON（无 undefined / 函数 / BigInt / NaN / 循环引用）。 */
export function assertJsonValue(value: unknown, subject: string): JsonValue {
  return assertJsonInner(value, subject, new Set<object>())
}

function assertJsonInner(value: unknown, subject: string, seen: Set<object>): JsonValue {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`${subject}: number must be finite, received ${String(value)}`)
      }
      return value
    case 'object':
      break
    default:
      throw new TypeError(`${subject}: ${typeof value} is not JSON-serializable`)
  }

  const object = value as object
  if (seen.has(object)) throw new TypeError(`${subject}: circular reference is not JSON-serializable`)
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      const out: JsonValue[] = []
      for (const [index, item] of object.entries()) {
        out.push(assertJsonInner(item, `${subject}[${index}]`, seen))
      }
      return out
    }
    if (object instanceof Date) {
      throw new TypeError(`${subject}: Date must be serialized to an ISO string before storage`)
    }
    const out: Record<string, JsonValue> = {}
    for (const [key, item] of Object.entries(object)) {
      if (item === undefined) continue
      out[key] = assertJsonInner(item, `${subject}.${key}`, seen)
    }
    return out
  } finally {
    seen.delete(object)
  }
}

/** 深冻结，保证 entry/document 一旦提交就不可被外部改写。 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.getOwnPropertyNames(value)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

/** 稳定摘要：仅用于日志与审计摘要，不做密码学用途。 */
export function summarize(value: unknown, maxLength = 200): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) return ''
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…(${text.length})`
}
