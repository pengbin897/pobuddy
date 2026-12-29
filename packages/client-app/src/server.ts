import { readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

export interface ClientAsset {
  readonly content: string
  readonly type: string
}

export interface ClientAssets {
  readonly index: string
  readonly files: Readonly<Record<string, ClientAsset>>
}

/**
 * 端侧静态资源白名单。
 *
 * 只按字面量映射 URL → 文件，不把请求路径拼进文件系统路径，从根上排除目录遍历；
 * 新增文件必须显式登记，避免误把源码或数据暴露出去。
 */
const ASSET_FILES: readonly string[] = [
  'app.css',
  'js/app.js',
  'js/core/config.js',
  'js/core/http.js',
  'js/core/errors.js',
  'js/core/format.js',
  'js/core/store.js',
  'js/core/models.js',
  'js/core/prefs.js',
  'js/core/sound.js',
  'js/core/projection.js',
  'js/core/attach.js',
  'js/core/markdown.js',
  'js/core/workspaces.js',
  'js/core/uploads.js',
  'js/ui/dom.js',
  'js/ui/icons.js',
  'js/ui/artifact.js',
  'js/ui/attachment.js',
  'js/ui/preview.js',
  'js/ui/menu.js',
  'js/ui/permission.js',
  'js/ui/market.js',
  'js/ui/markdown.js',
  'js/ui/composer.js',
  'js/views/identity.js',
  'js/views/home.js',
  'js/views/connectors.js',
  'js/views/experts.js',
  'js/views/market.js',
  'js/views/session-detail.js',
  'js/views/settings.js',
  'js/views/skills.js',
]

interface CacheEntry {
  readonly assets: ClientAssets
  readonly stamps: readonly number[]
}

let cached: CacheEntry | undefined

/** 读取端侧静态资源；按 mtime 失效，改完 JS/CSS 刷新页面即生效。 */
export function loadClientAssets(): ClientAssets {
  const files: Record<string, ClientAsset> = {}
  const stamps: number[] = []
  for (const name of ASSET_FILES) {
    const url = new URL(`./assets/${name}`, import.meta.url)
    const content = readFileSync(url, 'utf8')
    stamps.push(statSync(url).mtimeMs)
    files[name] = { content, type: contentType(name) }
  }
  const indexUrl = new URL('./assets/index.html', import.meta.url)
  const index = readFileSync(indexUrl, 'utf8')
  stamps.push(statSync(indexUrl).mtimeMs)

  if (cached !== undefined && stamps.length === cached.stamps.length && stamps.every((stamp, position) => stamp === cached?.stamps[position])) {
    return cached.assets
  }
  cached = { assets: { index, files }, stamps }
  return cached.assets
}

export interface ClientRequestOptions {
  readonly assets?: () => ClientAssets
}

/**
 * 端侧页面与静态资源路由（设计 §0.7.2 测试形态）。
 * 返回 true 表示已处理；`/app/*` 下未知路径直接 404，不落到控制面 API 的 400。
 */
export async function handleClientRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ClientRequestOptions = {},
): Promise<boolean> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  if (path !== '/app' && !path.startsWith('/app/')) return false

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return notFound(res, 'method not allowed')
  }
  if (path === '/app' || path === '/app/') {
    return send(res, (options.assets ?? loadClientAssets)().index, 'text/html; charset=utf-8', true)
  }

  const prefix = '/app/assets/'
  if (!path.startsWith(prefix)) return notFound(res, 'not found')

  let name: string
  try {
    name = decodeURIComponent(path.slice(prefix.length))
  } catch {
    return notFound(res, 'bad asset path')
  }
  const asset = (options.assets ?? loadClientAssets)().files[name]
  if (asset === undefined) return notFound(res, 'asset not found')
  return send(res, asset.content, asset.type, false)
}

function send(res: ServerResponse, content: string, contentType: string, ui: boolean): true {
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(ui
      ? {
          'content-security-policy':
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        }
      : {}),
  })
  res.end(content)
  return true
}

function notFound(res: ServerResponse, message: string): true {
  res.writeHead(404, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify({ error: { code: 'NOT_IMPLEMENTED', message, retryable: false } }))
  return true
}

function contentType(name: string): string {
  if (name.endsWith('.css')) return 'text/css; charset=utf-8'
  if (name.endsWith('.html')) return 'text/html; charset=utf-8'
  return 'text/javascript; charset=utf-8'
}
