/** Electron 窗口安全基线：纯函数供测试与 main 复用。 */

export const DEFAULT_APP_URL = 'http://127.0.0.1:8787/app'

/** 只接受绝对 http(s) 地址；其它协议直接拒绝，避免 file:// 或自定义协议绕过。 */
export function resolveAppUrl(raw) {
  const value = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_APP_URL
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`POBUDDY_APP_URL 不是合法 URL: ${value}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`POBUDDY_APP_URL 只允许 http/https: ${url.protocol}`)
  }
  return url.toString()
}

export function isSameOrigin(target, appUrl) {
  try {
    return new URL(target).origin === new URL(appUrl).origin
  } catch {
    return false
  }
}

export function isHttpExternal(target) {
  try {
    const url = new URL(target)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** 渲染进程隔离基线：不开 Node、不共享上下文、启用 sandbox。 */
export function windowOptions(preloadPath) {
  return {
    width: 1180,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'Pobuddy 会话工作台',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      preload: preloadPath,
    },
  }
}
