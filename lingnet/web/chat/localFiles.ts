import type { LingnetApi } from '../api'

/** 对话里的本机文件：用户发的附件在上传目录，AI 回复里引用的是本机绝对路径（同 Codex：![](/abs/a.png)、[a.pdf](/abs/a.pdf)）。
 *  都经灵网接口带登录取回，公网访问页面也能看，不依赖 localhost。 */

/** Markdown 里的本机绝对路径（含 file://）；站内链接如 /data-platform/... 不算。 */
const LOCAL = /^(file:\/\/)?(\/(Users|tmp|private|Volumes|home|var\/folders|opt|mnt)\/|~\/|[A-Za-z]:[\\/])/
export function localPath(href: string | null | undefined): string | undefined {
  if (!href) return undefined
  let value = href.trim()
  try { value = decodeURI(value) } catch { /* 保持原样 */ }
  if (!LOCAL.test(value)) return undefined
  return value.replace(/^file:\/\//, '').replace(/[?#].*$/, '')
}

// 浏览器能安全直接打开的类型；html、svg 等会执行脚本的一律当纯文本看。
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i
const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|py|js|mjs|ts|vue|ya?ml|toml|ini|cfg|conf|sh|bat|ps1|xml|html?|svg|sql|go|rs|java|kt|c|cc|cpp|h|hpp|css|scss|diff|patch)$/i
/** 预览时用的类型：'' 保留原类型，undefined 表示浏览器看不了、只能下载。 */
export const previewType = (name: string) =>
  /\.pdf$/i.test(name) ? 'application/pdf'
    : IMAGE_EXT.test(name) ? ''
      : TEXT_EXT.test(name) ? 'text/plain;charset=utf-8' : undefined
export const isImage = (name: string) => IMAGE_EXT.test(name)

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
/** AI 给的 localhost 地址：页面经公网域名打开时换成当前域名下的同一路径；页面本来就在本机打开、或地址不是 localhost 的不动（返回空串）。 */
export function sameSite(href: string | null | undefined, here: { hostname: string; origin: string; href: string }) {
  if (!href || LOOPBACK.has(here.hostname)) return ''
  try {
    const url = new URL(href, here.href)
    return LOOPBACK.has(url.hostname) ? `${here.origin}${url.pathname}${url.search}${url.hash}` : ''
  } catch { return '' }
}

export const fileName = (path: string) => path.split(/[\\/]/).pop() || 'file'

function save(href: string, name: string) {
  Object.assign(document.createElement('a'), { href, download: name }).click()
}

/** 同一页面里同一个本机图片只取一次。 */
const cache = new Map<string, Promise<string>>()
export function localImageUrl(api: LingnetApi, path: string) {
  let url = cache.get(path)
  if (!url) {
    url = api.chatLocalBlob(path).then(blob => URL.createObjectURL(blob))
    url.catch(() => cache.delete(path))
    cache.set(path, url)
  }
  return url
}

/** 预览（新标签）或下载：浏览器看不了的类型直接下载。新标签在点击当下打开，等取回文件再填地址，不会被拦截。 */
export async function openBlob(fetchBlob: () => Promise<Blob>, name: string, download = false) {
  const type = download ? undefined : previewType(name)
  const tab = type === undefined ? null : window.open('', '_blank')
  try {
    const blob = await fetchBlob()
    const url = URL.createObjectURL(type ? new Blob([blob], { type }) : blob)
    if (tab) tab.location.href = url
    else save(url, name)
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (error) {
    tab?.close()
    throw error
  }
}

export { save as saveHref }
