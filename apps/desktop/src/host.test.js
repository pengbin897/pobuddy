import { describe, expect, it } from 'vitest'
import { DEFAULT_APP_URL, isHttpExternal, isSameOrigin, resolveAppUrl, windowOptions } from './host.js'

describe('Electron 壳安全基线', () => {
  it('默认加载本机 /app，允许 https 覆盖', () => {
    expect(resolveAppUrl(undefined)).toBe(DEFAULT_APP_URL)
    expect(resolveAppUrl('https://pobuddy.example/app')).toBe('https://pobuddy.example/app')
  })

  it('拒绝 file:// 与非法地址', () => {
    expect(() => resolveAppUrl('file:///etc/passwd')).toThrow('http/https')
    expect(() => resolveAppUrl('not a url')).toThrow('不是合法 URL')
  })

  it('仅同源导航放行，外部 http(s) 交给系统浏览器', () => {
    const appUrl = 'http://127.0.0.1:8787/app'
    expect(isSameOrigin('http://127.0.0.1:8787/app#/sessions/s1', appUrl)).toBe(true)
    expect(isSameOrigin('https://evil.example/app', appUrl)).toBe(false)
    expect(isHttpExternal('https://example.com/doc')).toBe(true)
    expect(isHttpExternal('javascript:alert(1)')).toBe(false)
  })

  it('窗口禁用 Node 集成、启用上下文隔离与 sandbox', () => {
    const options = windowOptions('/tmp/preload.cjs')
    expect(options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: '/tmp/preload.cjs',
    })
    expect(options.show).toBe(false)
  })
})
