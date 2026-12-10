/** Preserve the original folder palette even when native folders share the directory. */
export function folderPalette(ids: readonly string[], hostedTakeover = false) {
  const keys = [...new Set(ids)].sort()
  // LingNet 1 registers the initial web folder and generates 12-hex-digit IDs for added folders.
  const original = hostedTakeover ? keys.filter(id => id === 'initial-web' || /^[0-9a-f]{12}$/.test(id)) : []
  const result = new Map<string, { ink: string; background: string; accent: string }>()
  const used: number[] = []

  function assign(id: string, steps: number) {
    let hash = 2166136261
    for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0
    const offset = hash % steps
    let chosen = 0, best = -1
    for (let step = 0; step < steps; step++) {
      const hue = (offset + step) % steps * 360 / steps
      const distance = used.length ? Math.min(...used.map(value => Math.min(Math.abs(value - hue), 360 - Math.abs(value - hue)))) : 360
      if (distance > best) { chosen = hue; best = distance }
    }
    used.push(chosen)
    const hue = Math.round(chosen)
    result.set(id, { ink: `hsl(${hue} 55% 34%)`, background: `hsl(${hue} 65% 95%)`, accent: `hsl(${hue} 55% 48%)` })
  }

  for (const id of original) assign(id, Math.max(24, original.length))
  for (const id of keys) if (!result.has(id)) assign(id, Math.max(24, keys.length))
  return result
}

/** Apply the limit to root conversations, keeping each rendered branch complete. */
export function visibleSessionRows<T extends { depth: number }>(rows: T[], limit: number, selected: (row: T) => boolean) {
  if (!limit) return { items: rows, remaining: 0 }
  const roots = rows.flatMap((row, index) => row.depth === 0 ? [index] : [])
  const active = rows.findIndex(selected)
  const activeRoot = active < 0 ? -1 : roots.findLastIndex(index => index <= active)
  const visibleRoots = Math.max(limit, activeRoot + 1)
  return { items: rows.slice(0, roots[visibleRoots] ?? rows.length), remaining: Math.max(0, roots.length - visibleRoots) }
}

export function shortSessionTime(ms: number, now = new Date()) {
  if (!ms) return ''
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const weekday = `周${'日一二三四五六'[date.getDay()]}`
  if (date.toDateString() === now.toDateString()) return time
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7)
  if (date.getFullYear() === now.getFullYear() && date >= monday) return weekday + time
  const day = `${date.getMonth() + 1}/${date.getDate()}${weekday}`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}/${day}`
}

/** 对齐一代 formatStamp：今天只显示时间，更早的带月日，跨年带年份。 */
export function formatStamp(ms: number) {
  const date = new Date(ms), today = new Date()
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === today.toDateString()) return clock
  const day = date.getFullYear() === today.getFullYear()
    ? date.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
    : date.toLocaleDateString([], { year: 'numeric', month: '2-digit', day: '2-digit' })
  return `${day} ${clock}`
}

/** A title supplements clipped text and directory details. */
export function showOverflowTitle(element: HTMLElement, detail?: string) {
  const clipped = element.scrollWidth > element.clientWidth + 1 ? element.textContent?.trim() : undefined
  const title = [clipped, detail].filter(Boolean).join('\n')
  if (title) element.title = title
  else element.removeAttribute('title')
}
