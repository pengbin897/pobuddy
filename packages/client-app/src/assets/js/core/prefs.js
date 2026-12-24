/**
 * 端侧偏好：字号、完成通知、提示音与侧栏开合。
 *
 * 只影响本机展示，不参与服务端判定；写失败（隐私模式）时保留内存值。
 */
const PREFIX = 'pobuddy.client.pref.'

export const PREF_DEFAULTS = {
  font: 'md',
  notify: 'on',
  sound: 'crisp',
  sidebar: 'open',
}

const FONT_VALUES = new Set(['sm', 'md', 'lg'])
const SOUND_VALUES = new Set(['off', 'crisp', 'soft', 'classic'])
const TOGGLE_VALUES = new Set(['on', 'off'])

function normalize(key, value) {
  const text = String(value ?? '')
  if (key === 'font') return FONT_VALUES.has(text) ? text : PREF_DEFAULTS.font
  if (key === 'sound') return SOUND_VALUES.has(text) ? text : PREF_DEFAULTS.sound
  if (key === 'notify') return TOGGLE_VALUES.has(text) ? text : PREF_DEFAULTS.notify
  if (key === 'sidebar') return text === 'closed' ? 'closed' : 'open'
  return text
}

function safeLocalStorage(scope) {
  try {
    return scope.localStorage ?? null
  } catch {
    return null
  }
}

export function createPrefs(scope = globalThis) {
  const storage = safeLocalStorage(scope)
  const doc = scope.document
  const state = { ...PREF_DEFAULTS }
  const listeners = new Set()

  function read(key) {
    try {
      return storage?.getItem(`${PREFIX}${key}`) ?? null
    } catch {
      return null
    }
  }

  for (const key of Object.keys(PREF_DEFAULTS)) {
    const raw = read(key)
    if (raw !== null) state[key] = normalize(key, raw)
  }

  function apply() {
    if (doc === undefined || doc === null) return
    doc.documentElement.dataset.font = state.font
  }

  function get(key) {
    return state[key]
  }

  function set(key, value) {
    if (!(key in PREF_DEFAULTS)) return
    const next = normalize(key, value)
    if (next === state[key]) return
    state[key] = next
    if (key === 'font') apply()
    try {
      storage?.setItem(`${PREFIX}${key}`, next)
    } catch {
      // 隐私模式下只保留内存值。
    }
    for (const listener of [...listeners]) listener(key, next)
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  apply()
  return { get, set, subscribe, apply }
}
