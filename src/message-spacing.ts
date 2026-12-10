import { useSyncExternalStore } from 'react'

export const defaultMessageGap = 12
export const messageGapMin = 0
export const messageGapMax = 32
const storageKey = 'lingnet:message-gap'

export function normalizeMessageGap(value: unknown): number {
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim()
  if (!raw) return defaultMessageGap
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return defaultMessageGap
  return Math.min(messageGapMax, Math.max(messageGapMin, Math.round(parsed)))
}

function read(): number {
  try { return normalizeMessageGap(localStorage.getItem(storageKey)) } catch { return defaultMessageGap }
}

let current = read()
const listeners = new Set<() => void>()

function publish(value: number) {
  if (current === value) return
  current = value
  listeners.forEach(listener => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) publish(read())
})

export function useMessageGap() {
  return useSyncExternalStore(subscribe, () => current)
}

export function saveMessageGap(value: number) {
  const next = normalizeMessageGap(value)
  try { localStorage.setItem(storageKey, String(next)) } catch { /* This tab can use the preference in memory. */ }
  publish(next)
}
