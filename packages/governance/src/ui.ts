import { readFileSync, statSync } from 'node:fs'
import type { AdminAssets } from './http.ts'

interface CacheEntry {
  readonly assets: AdminAssets
  readonly stamps: readonly number[]
}

let cached: CacheEntry | undefined

/**
 * 管理台静态资源。直接读同目录源文件，避免引入打包器，也避免把
 * HTML/CSS/JS 塞进字符串导致 CSP 与可维护性变差。
 *
 * 按 mtime 失效：改完 `ui/*` 刷新页面即可生效，不需要重启进程
 * （每次调用只有 3 次 stat，成本可忽略）。
 */
export function loadAdminAssets(): AdminAssets {
  const read = (name: string): { content: string; stamp: number } => {
    const url = new URL(`./ui/${name}`, import.meta.url)
    return { content: readFileSync(url, 'utf8'), stamp: statSync(url).mtimeMs }
  }
  const index = read('index.html')
  const css = read('app.css')
  const js = read('app.js')
  const stamps = [index.stamp, css.stamp, js.stamp]

  if (cached !== undefined && stamps.every((stamp, position) => stamp === cached?.stamps[position])) {
    return cached.assets
  }
  cached = {
    assets: { index: index.content, css: css.content, js: js.content },
    stamps,
  }
  return cached.assets
}
