export interface ReplyWebRoute { source: string; from: string; to: string; images: boolean }

const exactLoopback = new Set(['localhost', '127.0.0.1', '[::1]'])
const reservedPaths = ['/api', '/cluster/lingnet', '/cluster/lingnet-preview', '/cluster/lingnet-preview']
const imagePath = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i

function within(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + '/')
}

function routePrefix(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && /^(?:\/[a-z0-9._~-]+)+$/i.test(value) &&
    !value.split('/').some(part => part === '.' || part === '..')
}

export function parseReplyWebRoutes(raw: string | undefined, mount?: string): ReplyWebRoute[] {
  const value: unknown = raw ? JSON.parse(raw) : []
  const forbidden = mount ? [...reservedPaths, mount] : reservedPaths
  if (!Array.isArray(value) || value.length > 24) throw new Error('LINGNET_REPLY_WEB_ROUTES 须为最多 24 项的 JSON 数组')
  const seen = new Set<string>()
  return value.map(entry => {
    const { source, from, to = from, images = false } = entry ?? {}
    const origin = URL.canParse(source) ? new URL(source) : undefined
    if (!origin || origin.origin !== source || !['http:', 'https:'].includes(origin.protocol) || !exactLoopback.has(origin.hostname) ||
      !routePrefix(from) || !routePrefix(to) || typeof images !== 'boolean' ||
      forbidden.some(path => within(to.toLowerCase(), path.toLowerCase()) || within(path.toLowerCase(), to.toLowerCase()))) {
      throw new Error('本机网页映射须使用明确的回环源及非保留路径前缀')
    }
    const key = source + from
    if (seen.has(key)) throw new Error('本机网页映射的源和前缀重复')
    seen.add(key)
    return { source, from, to, images }
  }).sort((left, right) => right.from.length - left.from.length)
}

export function remapReplyWeb(value: string, routes: readonly ReplyWebRoute[], image: boolean): string | null | undefined {
  const raw = value.trim().replace(/[\t\r\n]/g, '')
  if (!/^(?:https?:|[\\/]{2})/i.test(raw)) return null
  const base = /^https?:/i.test(raw) ? undefined : 'http://lingnet.invalid'
  if (!URL.canParse(raw, base)) return null
  const url = new URL(raw, base)
  const host = url.hostname.replace(/\.$/, '')
  if (!exactLoopback.has(host) && host !== '0.0.0.0' && host !== '[::]' && !/^127\./.test(host) && !/^\[::ffff:7f[\da-f]{2}:/i.test(host)) return null
  if (url.username || url.password || !/^https?:\/\//i.test(raw)) return undefined
  let path
  try {
    path = url.pathname.split('/').map(segment => {
      const decoded = decodeURIComponent(segment)
      if (/[\x00-\x1f\x7f/\\%]/.test(decoded) || decoded === '.' || decoded === '..') throw new Error()
      return decoded
    }).join('/')
  } catch { return undefined }
  const rule = routes.find(item => item.source === url.origin && within(path, item.from))
  if (!rule || image && (!rule.images || !imagePath.test(path))) return undefined
  const suffix = path.slice(rule.from.length).split('/').map(encodeURIComponent).join('/')
  return rule.to + suffix + url.search + url.hash
}
