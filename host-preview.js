import { importLegacyDraft } from './src/legacy-draft-import.ts'
import { isHostPath } from './src/host-path.ts'

const home = new URL(/* @vite-ignore */ './', import.meta.url)
const endpoint = new URL('api/host-session', home)
const production = isHostPath(home.pathname)

export function importLegacyBrowserDraft(draft, owner, token, signal, confirmation) {
  if (home.origin !== location.origin || !production) throw new Error('请从灵网正式入口接续旧草稿')
  return importLegacyDraft(new URL('api', home).pathname, draft, owner, token, signal, confirmation)
}

export function createHostPreview(render, hash = '') {
  if (home.origin !== location.origin) throw new Error('灵网必须与宿主同源')
  let token = ''
  let version = 0
  let work = Promise.resolve()
  let pending = false
  let disposed = false
  let mounted = false
  let timer
  let retryDelay = 1000
  const renewalDelay = 8 * 60_000

  function update(nextToken) {
    if (disposed) return work
    if (pending && token === (nextToken || '')) return work
    pending = true
    clearTimeout(timer)
    const previous = token
    const current = ++version
    token = nextToken || ''
    if (token !== previous || !token) {
      mounted = false
      retryDelay = 1000
      render('', '')
    }
    const bearer = token
    let retryable = true
    work = work.then(async () => {
      if (version !== current) return
      if (!bearer) {
        await fetch(endpoint, { method: 'DELETE', cache: 'no-store', keepalive: true, signal: AbortSignal.timeout(10_000) })
        return
      }
      const response = await fetch(endpoint, {
        method: 'POST', headers: { Authorization: 'Bearer ' + bearer }, cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        retryable = response.status === 408 || response.status === 429 || response.status >= 500
        if (response.status === 401 || response.status === 403) throw new Error('当前账号无权访问灵网')
        throw new Error('灵网连接暂不可用')
      }
      if (!disposed && version === current) {
        const url = new URL(home)
        if (hash.startsWith('#sessions/')) url.hash = hash
        if (!mounted) render(url.pathname + url.hash, '')
        mounted = true
        retryDelay = 1000
        timer = setTimeout(() => void update(token), renewalDelay)
      }
    }).catch(error => {
      if (!bearer || disposed || version !== current) return
      // Keep the current iframe and draft across a transient failure to renew the same identity.
      if (!mounted || !retryable) {
        mounted = false
        render('', retryable ? '灵网暂时无法连接，正在重试' : error instanceof Error ? error.message : '连接失败')
      }
      timer = setTimeout(() => void update(token), retryable ? retryDelay : renewalDelay)
      if (retryable) retryDelay = Math.min(30_000, retryDelay * 2)
    }).finally(() => {
      if (version === current) pending = false
    })
    return work
  }

  return {
    update,
    dispose() {
      if (disposed) return work
      clearTimeout(timer)
      // The production cookie also serves other tabs. Logout still calls update(null).
      const closing = production ? work : update('')
      disposed = true
      return closing
    },
  }
}
