import type { CodexQuotaWindowHistory, BalanceWindow, ProviderQuotaSnapshot } from './types'
import type { LineChartData } from './chartTypes'

/** Credit replenishment starts a new segment, even when it arrives after renewal.
 * Keep measured readings intact; a null between them avoids implying continuous use.
 */
function creditChartPoints(points: LineChartData['points']): LineChartData['points'] {
  const result: LineChartData['points'] = []
  let previous: LineChartData['points'][number] | undefined
  for (const point of [...points].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (previous?.value != null && point.value != null && point.value > previous.value) {
      result.push({ at: point.at, value: null })
    }
    result.push(point)
    previous = point
  }
  return result
}

export function percentWindowToChart(window?: CodexQuotaWindowHistory | null): LineChartData | null {
  if (!window?.window_start || !window.window_end) return null
  const minutes = window.period_minutes || 0
  const period = minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`
  const cycles = window.periods?.length ? window.periods : window.reset_at && minutes > 0 ? [{
    start_at: new Date(Date.parse(window.reset_at) - minutes * 60_000).toISOString(), reset_at: window.reset_at,
  }] : []
  return { points: (window.points ?? []).map(p => ({ at: p.at, value: p.remaining_percent })),
    windowStart: window.window_start, windowEnd: window.window_end, resetAt: window.reset_at || undefined,
    unit: '%', max: 100, paces: minutes > 0 ? cycles.map(p => ({ startAt: p.start_at, endAt: p.reset_at,
      startValue: 100, endValue: 0, label: `${period}匀速消耗基准` })) : [] }
}

export function balanceWindowToChart(window?: BalanceWindow | null): LineChartData | null {
  return window?.window_start && window.window_end ? { points: window.points ?? [], windowStart: window.window_start,
    windowEnd: window.window_end, unit: '¥', max: null, paces: [] } : null
}

const OPEN_CODE_WINDOW_BY_LABEL: Record<string, string> = {
  '5 小时': 'rolling',
  '每周': 'weekly',
  '每月': 'monthly',
}

type MeasuredWindow = {
  id: string
  label: string
  remaining_percent: number
  reset_at: string
  order: number
}

/** Lowest remaining quota is the bottleneck. On a tie, the later reset stays
 * constraining longer. Source order is the final stable tie-breaker.
 */
function compareBottleneck(a: MeasuredWindow, b: MeasuredWindow) {
  const remaining = a.remaining_percent - b.remaining_percent
  if (remaining !== 0) return remaining
  const aReset = Date.parse(a.reset_at)
  const bReset = Date.parse(b.reset_at)
  if (Number.isFinite(aReset) && Number.isFinite(bReset) && aReset !== bReset) return bReset - aReset
  return a.order - b.order
}

export function quotaView(snapshot: ProviderQuotaSnapshot) {
  const { provider, data: d } = snapshot
  let percent: number | null = null
  let chart: LineChartData | null = null
  let bottleneck: { id: string; label: string } | null = null
  // Provider adapters supply the cycle label; shared presentation does not infer provider rules.
  let periodLabel = ''
  const readings: { label: string; text: string }[] = []
  if (provider === 'codex' || provider === 'opencode') {
    const rawWindows = provider === 'codex'
      ? (d.groups ?? []).flatMap(g => g.windows.map(w => ({ ...w, label: [g.name, w.label].filter(Boolean).join(' · ') })))
      : d.windows ?? []
    const windows: MeasuredWindow[] = rawWindows.flatMap((w, order) => {
      if (!Number.isFinite(w.remaining_percent)) return []
      const sourceId = 'id' in w ? String(w.id || '') : ''
      const id = provider === 'opencode'
        ? sourceId || OPEN_CODE_WINDOW_BY_LABEL[w.label] || w.label
        : w.label
      const measured = { id, label: w.label, remaining_percent: w.remaining_percent, reset_at: w.reset_at || '', order }
      readings.push({ label: w.label.replace(/^通用使用限额\s*·\s*/, ''), text: `剩余 ${w.remaining_percent}%` })
      return [measured]
    })
    // 所有限流窗口都必须有余额才能运行；圆环、图表与匀速基准共用同一个瓶颈窗口。
    const selected = [...windows].sort(compareBottleneck)[0]
    percent = selected?.remaining_percent ?? null
    bottleneck = selected ? { id: selected.id, label: selected.label } : null
    periodLabel = selected?.label.replace(/^通用使用限额\s*·\s*/, '') ?? ''
    if (provider === 'codex') chart = percentWindowToChart(d.general_window)
    else if (selected) {
      const history = d.window_histories?.[selected.id]
        ?? (selected.id === 'monthly' ? d.monthly_window : null)
      chart = percentWindowToChart(history)
    }
  } else if (provider === 'openai') {
    periodLabel = '每月'
    if (d.available && d.balance != null) {
      readings.push({ label: 'API 余额', text: `$${d.balance.toFixed(2)}` })
      const total = d.grant_amount ?? d.monthly_allowance
      if (total != null && total > 0) percent = d.balance / total * 100
      chart = { points: creditChartPoints(d.points ?? []), windowStart: d.window_start!, windowEnd: d.window_end!, resetAt: d.window_end,
        unit: '$', max: Math.max(d.monthly_allowance ?? 0, d.grant_amount ?? 0, d.balance),
        paces: d.grant_start && d.grant_amount != null ? [{ startAt: d.grant_start, endAt: d.window_end!,
          startValue: d.grant_amount, endValue: 0, label: '本期额度匀速消耗基准：本期额度 → $0' }] : [] }
    }
  } else if (provider === 'deepseek') {
    for (const b of d.balances ?? []) {
      const amount = Number(b.total_balance)
      const text = b.total_balance.trim() && Number.isFinite(amount) ? amount.toFixed(2) : b.total_balance
      readings.push({ label: `总余额（${b.currency}）`, text })
    }
    chart = balanceWindowToChart(d.total_window)
  } else if (provider === 'hahamodel') {
    if (d.balance != null) readings.push({ label: '余额', text: `$${d.balance.toFixed(2)}` })
    if (d.used_total != null) readings.push({ label: '累计已用', text: `$${d.used_total.toFixed(2)}` })
  } else if (d.balance_text) readings.push({ label: '余额', text: d.balance_text })
  return { percent: percent === null ? null : Math.max(0, Math.min(100, percent)), chart, bottleneck, periodLabel, readings }
}
