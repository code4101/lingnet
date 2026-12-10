import { api } from './client.ts'

const ASSET_PATTERN = /assets\/index-[A-Za-z0-9_-]+\.js/
const CHECK_INTERVAL_MS = 60_000

/** The bundle this page booted from; a live release replaces it under the same URL. */
function bootAsset() {
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const matched = script.src.match(ASSET_PATTERN)
    if (matched) return matched[0]
  }
  return ''
}

/** A rebuild must not interrupt typing or an open dialog; the next poll tries again. */
function writingOrBlocked() {
  const active = document.activeElement
  if (active instanceof HTMLElement &&
      (active.isContentEditable || active.matches('input, textarea, select'))) return true
  return !!document.querySelector('[role="dialog"], [aria-modal="true"]')
}

/**
 * Adopt a newly published frontend bundle without the user reloading the tab.
 * Publication itself is atomic; this only decides a safe moment for the page.
 */
export function watchWebRelease(busy: () => boolean) {
  const booted = bootAsset()
  if (!booted) return () => {}
  let stopped = false
  let checking = false
  const check = async () => {
    if (stopped || checking || document.visibilityState !== 'visible' || writingOrBlocked() || busy()) return
    checking = true
    try {
      const { asset } = await api.webRelease()
      if (!stopped && asset && asset !== booted) {
        stopped = true
        location.reload()
      }
    } catch {
      // A reload or a temporarily unreachable service simply waits for the next check.
    } finally {
      checking = false
    }
  }
  const timer = setInterval(() => void check(), CHECK_INTERVAL_MS)
  const onVisibility = () => { if (document.visibilityState === 'visible') void check() }
  document.addEventListener('visibilitychange', onVisibility)
  void check()
  return () => {
    stopped = true
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
