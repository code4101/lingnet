import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import type { ActivityKind, ActivitySpan, SidebarActivity, SidebarOutput } from './domain.ts'

export const activityRanges = [
  { hours: 0, label: '不限' }, { hours: 168, label: '7 天' },
  { hours: 24, label: '24 小时' }, { hours: 6, label: '6 小时' },
] as const
type Hours = (typeof activityRanges)[number]['hours']
export type ActivityPreferences = { hours: Hours; kind: ActivityKind; spin: number }
const hoursKey = 'lingnet:sessions:axis-hours'
const kindKey = 'lingnet:sessions:span-kind'
const spinKey = 'lingnet:sessions:spin-tokens'

function readPreferences(): ActivityPreferences {
  try {
    const hours = activityRanges.find(range => String(range.hours) === localStorage.getItem(hoursKey))?.hours ?? 24
    const kind = localStorage.getItem(kindKey) === 'model' ? 'model' : 'turn'
    const spin = Number(localStorage.getItem(spinKey))
    return { hours, kind, spin: Number.isSafeInteger(spin) && spin > 0 ? Math.min(spin, 1000) : 20 }
  } catch { return { hours: 24, kind: 'turn', spin: 20 } }
}

export function useActivityPreferences() {
  const [preferences, setPreferences] = useState(readPreferences)
  useEffect(() => {
    const sync = ({ key }: StorageEvent) => {
      if (!key || key === hoursKey || key === kindKey || key === spinKey) setPreferences(readPreferences())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function save(next: Partial<ActivityPreferences>) {
    setPreferences(current => ({ ...current, ...next }))
    try {
      if (next.hours !== undefined) localStorage.setItem(hoursKey, String(next.hours))
      if (next.kind !== undefined) localStorage.setItem(kindKey, next.kind)
      if (next.spin !== undefined) localStorage.setItem(spinKey, String(next.spin))
    } catch { /* Current browser document keeps the selected options. */ }
  }
  return [preferences, save] as const
}

const empty: SidebarActivity = Object.freeze({})
const noOutput: SidebarOutput = Object.freeze({})

export function useSidebarOutput(scope?: string) {
  const element = useRef<HTMLElement>(null)
  const [sample, setSample] = useState<{ scope: string; output: SidebarOutput; at: number }>()
  useEffect(() => {
    const sidebar = element.current
    if (!scope || !sidebar) return
    const controller = new AbortController()
    let visible = false
    let loading = false
    const poll = async () => {
      if (!visible || loading || document.visibilityState !== 'visible' || !navigator.onLine) return
      loading = true
      try {
        const output = await api.sidebarOutput(controller.signal)
        if (!controller.signal.aborted) setSample({ scope, output, at: Date.now() })
      } catch {
        if (!controller.signal.aborted) setSample(undefined)
      } finally { loading = false }
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0
      if (visible) void poll()
    })
    observer.observe(sidebar)
    const timer = window.setInterval(poll, 2_000)
    document.addEventListener('visibilitychange', poll)
    return () => { controller.abort(); observer.disconnect(); window.clearInterval(timer); document.removeEventListener('visibilitychange', poll) }
  }, [scope])
  return { element, output: sample && sample.scope === scope && Date.now() - sample.at < 6_000 ? sample.output : noOutput }
}

export function useSidebarActivity(kind: ActivityKind, scope: string | undefined) {
  const [result, setResult] = useState<{ scope: string; kind: ActivityKind; spans: SidebarActivity; now: number }>()
  useEffect(() => {
    if (!scope) return
    const controller = new AbortController()
    let loading = false
    const load = async () => {
      if (loading || document.visibilityState !== 'visible') return
      loading = true
      try {
        const spans = await api.sidebarActivity(kind, controller.signal)
        if (!controller.signal.aborted) setResult({ scope, kind, spans, now: Date.now() })
      } catch { /* Keep the last verified data while the source is unavailable. */ }
      finally { loading = false }
    }
    void load()
    const timer = window.setInterval(load, 60_000)
    document.addEventListener('visibilitychange', load)
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', load) }
  }, [kind, scope])
  return result && result.scope === scope && result.kind === kind ? result : { spans: empty, now: Date.now() }
}

export function activityAxis(groups: readonly (readonly ActivitySpan[] | undefined)[], hours: Hours, now: number) {
  let oldest = Infinity
  for (const spans of groups) if (spans?.length) oldest = Math.min(oldest, spans[0]![0])
  const from = Math.max(oldest, hours ? now - hours * 3_600_000 : -Infinity)
  return from < now ? { from, to: now } : undefined
}

export function activitySegments(spans: readonly ActivitySpan[], axis: { from: number; to: number }, running: boolean) {
  const length = axis.to - axis.from
  const merged: ActivitySpan[] = []
  for (const [index, [start, end]] of spans.entries()) {
    const from = Math.max(axis.from, start)
    const to = running && index === spans.length - 1 ? axis.to : Math.min(end, axis.to)
    if (from > to) continue
    const previous = merged.at(-1)
    if (previous && from - previous[1] <= length / 300) previous[1] = Math.max(previous[1], to)
    else merged.push([from, to])
  }
  const percent = (ms: number) => `${Math.round(ms / length * 10_000) / 100}%`
  return merged.map(([start, end]) => ({ left: percent(start - axis.from), width: `max(2px, ${percent(end - start)})` }))
}
