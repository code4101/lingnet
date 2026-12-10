import { harnesses, type Harness } from '../src/domain.ts'
import { compareRingPace } from '../src/shared/quota/chartPaces.ts'
import type { CodexQuotaWindowHistory, OpenCodeUsageResponse, ProviderQuotaSnapshot } from '../src/shared/quota/types.ts'
import { quotaView } from '../src/shared/quota/view.ts'
import { buildCodexGraph, buildOpenCodeGraph } from '../src/shared/quota/quotaGraphs.ts'
import { hahaModelDates, type HahaModelChartData, type QuotaDetails, type QuotaWindow } from '../src/quota.ts'
import { boundedLegacyBody } from './legacy-reader.ts'

const unknown = { state: 'unknown' } as const
const revoked = Symbol('quota resource binding revoked')
const maximumAge = 2 * 3600_000
type Observation = { state: 'unknown' | 'available' | 'exhausted'; observedAt?: number }
type Resource = { readAt: number; raw?: unknown; display?: QuotaDetails; observed: number; pending?: Promise<void> }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const list = (value: unknown) => Array.isArray(value) ? value.map(object) : []
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) : (number(value) ?? 0) * 1000
const percent = (value: number) => Math.max(0, Math.min(100, value))
const counts = (value: unknown) => Object.fromEntries(Object.entries(object(value)).flatMap(([key, item]) => {
  const count = number(item)
  return count !== undefined && count >= 0 && count <= Number.MAX_SAFE_INTEGER ? [[key, count]] : []
}))

/** 采样、窗口选择和走势图都交给重置页同一份 quotaView，这里只保留有界校验。 */
function hahaModelChart(data: Record<string, unknown>, observedAt: number): HahaModelChartData | undefined {
  const days = new Set(hahaModelDates(observedAt))
  const usage = new Map<string, HahaModelChartData['days'][number]>()
  const errors = new Map<string, HahaModelChartData['errors'][number]>()
  for (const row of list(data.daily_usage)) {
    if (typeof row.date !== 'string' || !days.has(row.date)) continue
    const values = counts(row.values)
    if (Object.keys(values).length || !Object.keys(object(row.values)).length) usage.set(row.date, { date: row.date, values })
  }
  for (const row of list(data.codehub_errors)) {
    const total = number(row.error_total)
    if (typeof row.date !== 'string' || !days.has(row.date) || total === undefined ||
      !Number.isSafeInteger(total) || total < 0) continue
    errors.set(row.date, { date: row.date, final_errors: number(row.final_errors) ?? 0,
      retries: number(row.retries) ?? 0, by_status: counts(row.by_status), by_kind: counts(row.by_kind),
      error_total: total, error_categories: counts(row.error_categories) })
  }
  if (usage.size || errors.size) return { days: [...usage.values()], errors: [...errors.values()] }
}

/** 重置页用 ISO 时间，旧快照可能给秒级时间戳，这里统一成可直接显示的 ISO。 */
function isoTime(value: unknown) {
  if (typeof value === 'string') return Number.isFinite(Date.parse(value)) ? value : undefined
  const seconds = number(value)
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString()
}

function quotaWindows(value: unknown): QuotaWindow[] {
  return list(value).flatMap(row => {
    const remaining = number(row.remaining_percent)
    if (typeof row.label !== 'string' || !row.label || remaining === undefined) return []
    const reset = isoTime(row.reset_at)
    return [{ label: row.label, remaining_percent: percent(remaining), ...(reset ? { reset_at: reset } : {}) }]
  })
}

/** Project readings and history explicitly. Only freshness-qualified snapshots drive dispatch. */
function quotaDetails(raw: unknown, resource: string): QuotaDetails | undefined {
  const snapshot = object(raw) as unknown as ProviderQuotaSnapshot
  const data = object(snapshot.data)
  const observedAt = time(data.observed_at)
  if (snapshot.resource !== resource || !Number.isFinite(observedAt) || observedAt <= 0 || observedAt > Date.now() + 5000) return
  let view: ReturnType<typeof quotaView>
  try { view = quotaView(snapshot) } catch { return }
  const pace = compareRingPace(view.chart, view.percent)
  const hahaModel = snapshot.provider === 'hahamodel' ? hahaModelChart(data, observedAt) : undefined
  const provider = typeof snapshot.provider === 'string' ? snapshot.provider : undefined
  const windows = quotaWindows(data.windows)
  const groups = list(data.groups).flatMap(group => {
    const rows = quotaWindows(group.windows)
    return rows.length ? [{ ...(typeof group.id === 'string' ? { id: group.id } : {}),
      ...(typeof group.name === 'string' ? { name: group.name } : {}), windows: rows }] : []
  })
  // OpenCode 用重置页的月度视图；Codex 用通用的历史窗口，其余保持共享视图的窗口选择。
  const chart = provider === 'opencode'
    ? buildOpenCodeGraph(data as unknown as OpenCodeUsageResponse) ?? view.chart
    : data.general_window
      ? buildCodexGraph({ general_window: data.general_window as CodexQuotaWindowHistory }) ?? view.chart
      : view.chart
  return { ...(provider ? { provider } : {}), observedAt,
    stale: snapshot.stale === true || Boolean(snapshot.error || data.error), readings: view.readings,
    ...(windows.length ? { windows } : {}), ...(groups.length ? { groups } : {}),
    ...(chart ? { chart } : {}),
    ...(view.percent === null ? {} : { summary: { remaining: view.percent,
      ...(pace ? { theoretical: pace.theoretical } : {}), ...(view.periodLabel ? { period: view.periodLabel } : {}) } }),
    ...(hahaModel ? { hahaModel } : {}) }
}

export function quotaObservation(raw: unknown, resource: string, now = Date.now()): Observation {
  const snapshot = object(raw)
  const data = object(snapshot.data)
  const observedAt = time(data.observed_at)
  if (snapshot.resource !== resource || !Number.isFinite(observedAt) || observedAt <= 0 ||
    observedAt > now + 5000 || now - observedAt > maximumAge || snapshot.stale === true || data.error) return unknown
  const values: number[] = []
  const balance = number(data.balance)
  if (balance !== undefined) values.push(balance)
  const balances = list(data.balances).flatMap(row => {
    const value = typeof row.total_balance === 'string' && row.total_balance.trim() ? Number(row.total_balance) : row.total_balance
    const total = number(value)
    return total === undefined ? [] : [total]
  })
  if (balances.length) values.push(balances.reduce((sum, value) => sum + value, 0))
  for (const window of [...list(data.windows), ...list(data.groups).flatMap(group => list(group.windows))]) {
    const reset = time(window.reset_at)
    if (reset > 0 && reset <= now) continue
    const remaining = number(window.remaining_percent)
    if (remaining !== undefined) values.push(remaining)
  }
  if (data.is_available === false || values.some(value => value <= 0)) return { state: 'exhausted', observedAt }
  return values.length || data.is_available === true ? { state: 'available', observedAt } : { state: 'unknown', observedAt }
}

/** The feed only reads host snapshots. Provider credentials stay with the collectors. */
export class RuntimeQuota {
  private readonly route: string
  private readonly token: string
  private readonly bindings = new Map<Harness, Map<string, string>>()
  private readonly resources = new Map<string, Resource>()
  private readonly interval: number
  private readonly fallback?: (ai: Harness, supplier: string | null) => string | undefined

  constructor(url: string, token: string, mapping: string, interval = 30_000,
    fallback?: (ai: Harness, supplier: string | null) => string | undefined) {
    const placeholder = 'LINGNET_RESOURCE'
    const urlTemplate = url.replace('{resource}', placeholder)
    const path = new URL(urlTemplate)
    if (url.split('{resource}').length !== 2 || path.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(path.hostname) ||
      path.username || path.password || path.search || path.hash || !path.pathname.split('/').includes(placeholder) ||
      urlTemplate.split(placeholder).length !== 2 || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
      throw new Error('额度接口须为带 {resource} 路径段的本机 HTTP 地址和独立授权')
    }
    this.route = path.href
    this.token = token
    this.interval = interval
    this.fallback = fallback
    const configured = object(JSON.parse(mapping))
    for (const [ai, bindings] of Object.entries(configured) as [Harness, unknown][]) {
      if (!harnesses.includes(ai)) throw new Error('额度映射含未知运行器')
      const entries = Object.entries(object(bindings))
      if (!entries.length || entries.length > 21) throw new Error('额度映射供应数无效')
      this.bindings.set(ai, new Map(entries.map(([id, resource]) => {
        if (!/^[a-z][a-z0-9_]{0,31}$/.test(id) || typeof resource !== 'string' || !resource.trim() ||
          resource.length > 200 || /[\x00-\x1f\x7f]/.test(resource) || resource === '.' || resource === '..') {
          throw new Error('额度映射供应编号无效')
        }
        return [id, resource]
      })))
    }
    if (!this.bindings.size && !fallback) throw new Error('额度接口需要明确的供应映射')
  }

  private mapped(ai: Harness, supplier: string | null) {
    return this.bindings.get(ai)?.get(supplier ?? 'default') ?? this.fallback?.(ai, supplier)
  }

  hasSupplier(ai: Harness, supplier: string | null) { return this.mapped(ai, supplier) !== undefined }

  details(ai: Harness, supplier: string | null, now = Date.now()): QuotaDetails | undefined {
    const resource = this.mapped(ai, supplier)
    const display = resource ? this.resources.get(resource)?.display : undefined
    return display && { ...display, stale: display.stale || now - display.observedAt > maximumAge }
  }

  observation(ai: Harness, supplier: string | null, now = Date.now()): Observation | undefined {
    const resource = this.mapped(ai, supplier)
    if (!resource) return
    return quotaObservation(this.resources.get(resource)?.raw, resource, now)
  }

  nextPoll(ai: Harness, supplier: string | null, now: number) {
    const resource = this.mapped(ai, supplier)
    return resource ? Math.max(now + 10, (this.resources.get(resource)?.readAt ?? now) + this.interval) : undefined
  }

  async refresh(ai: Harness, suppliers: (string | null)[], signal: AbortSignal) {
    const resources = new Set(suppliers.flatMap(supplier => this.mapped(ai, supplier) ?? []))
    await Promise.all([...resources].map(async id => {
      const entry = this.resources.get(id) ?? { readAt: 0, observed: 0 }
      this.resources.set(id, entry)
      if (entry.pending) return entry.pending
      if (signal.aborted || Date.now() < entry.readAt + this.interval) return
      entry.readAt = Date.now()
      entry.pending = this.fetch(id, signal).then(raw => {
        if (raw === revoked) {
          entry.raw = undefined
          entry.display = undefined
          entry.observed = 0
          return
        }
        const display = quotaDetails(raw, id)
        if (display && display.observedAt >= (entry.display?.observedAt ?? 0)) entry.display = display
        const next = quotaObservation(raw, id)
        if (next.state === 'unknown' || next.observedAt === undefined || next.observedAt <= entry.observed) return
        entry.raw = raw
        entry.observed = next.observedAt
      }).finally(() => { entry.pending = undefined })
      return entry.pending
    }))
  }

  private async fetch(resource: string, signal: AbortSignal) {
    try {
      const url = this.route.replace('LINGNET_RESOURCE', () => encodeURIComponent(resource))
      const response = await fetch(url, { redirect: 'error', headers: { Authorization: 'Bearer ' + this.token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        return response.status === 410 ? revoked : undefined
      }
      return JSON.parse((await boundedLegacyBody(response.body, 128 * 1024)).toString('utf8'))
    } catch { return undefined }
  }
}
