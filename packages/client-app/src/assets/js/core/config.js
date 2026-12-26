/** 运行形态与端侧入口配置。 */

export const CLIENT_VERSION = '0.1.0'
export const IDENTITY_KEY = 'pobuddy.client.member'
export const LAST_SESSION_KEY = 'pobuddy.client.lastSession'

/**
 * Electron 壳通过 preload 暴露只读的 `window.pobuddyHost`；
 * 浏览器测试形态没有该对象。客户端不据此提升权限，只影响展示与诊断。
 */
export function detectRuntime(scope = globalThis) {
  const host = scope.pobuddyHost
  if (host !== null && typeof host === 'object' && host.runtime === 'desktop') {
    return { runtime: 'desktop', hostVersion: typeof host.version === 'string' ? host.version : null }
  }
  return { runtime: 'webui', hostVersion: null }
}

export function resolveEndpoints(location) {
  const secure = location.protocol === 'https:' || location.protocol === 'wss:'
  return {
    apiBase: '/app/api',
    attachUrl: `${secure ? 'wss:' : 'ws:'}//${location.host}/attach`,
  }
}

/** sessionStorage 在隐私模式可能抛错；不可用时身份只保留在内存。 */
export function safeSessionStorage(scope = globalThis) {
  try {
    return scope.sessionStorage ?? null
  } catch {
    return null
  }
}

export function readStored(storage, key) {
  if (storage === null || storage === undefined) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

export function writeStored(storage, key, value) {
  if (storage === null || storage === undefined) return
  try {
    if (value === null) storage.removeItem(key)
    else storage.setItem(key, value)
  } catch {
    // sessionStorage 在隐私模式可能不可用：身份仅保留在内存。
  }
}

/** 仅接受首页、`#/sessions/<id>`、专家 / 技能 / 连接器 / 插件与设置。 */
export function parseRoute(hash) {
  const raw = String(hash ?? '').replace(/^#/, '')
  if (raw === '' || raw === '/' || raw === '/sessions' || raw === '/new') return { name: 'home', sessionId: null }
  if (raw === '/settings') return { name: 'settings', sessionId: null }
  if (raw === '/expert') return { name: 'expert', sessionId: null }
  if (raw === '/skills') return { name: 'skills', sessionId: null }
  if (raw === '/connectors') return { name: 'connectors', sessionId: null }
  if (raw === '/market') return { name: 'market', sessionId: null }
  const match = /^\/sessions\/([^/]+)$/.exec(raw)
  if (match !== null) {
    try {
      return { name: 'detail', sessionId: decodeURIComponent(match[1]) }
    } catch {
      return { name: 'home', sessionId: null }
    }
  }
  return { name: 'home', sessionId: null }
}

export function routeHash(route) {
  if (route.name === 'settings') return '#/settings'
  if (route.name === 'expert') return '#/expert'
  if (route.name === 'skills') return '#/skills'
  if (route.name === 'connectors') return '#/connectors'
  if (route.name === 'market') return '#/market'
  if (route.name === 'detail' && route.sessionId) return `#/sessions/${encodeURIComponent(route.sessionId)}`
  return '#/'
}
