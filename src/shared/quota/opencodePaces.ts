import type { CodexQuotaWindowHistory, OpenCodeUsageResponse } from './types.ts'
import type { LineChartData, LineChartPace, LineChartPoint } from './chartTypes.ts'
import { percentWindowToChart } from './view.ts'

const OPENCODE_PACE_COLORS: Record<string, string> = {
  rolling: '#f59e0b',
  weekly: '#3b82f6',
  monthly: '#94a3b8',
}

/**
 * OpenCode Go publishes only percentages. Its three windows are sized at 20%,
 * 50% and 100% of the monthly allowance. The monthly line is the shared
 * reference; each shorter window is a band hanging below that line from its
 * own cycle start, not a line that independently restarts at 100%.
 */
export const OPENCODE_MONTHLY_CAPACITY = 100
export const OPENCODE_WINDOW_CAPACITY: Record<string, number> = {
  rolling: 20,
  weekly: 50,
  monthly: OPENCODE_MONTHLY_CAPACITY,
}

interface Cycle { startAt: string; endAt: string }

function currentCycle(history: CodexQuotaWindowHistory | null | undefined): Cycle | null {
  if (!history) return null
  const period = history.periods?.[history.periods.length - 1]
  if (period?.start_at && period?.reset_at) return { startAt: period.start_at, endAt: period.reset_at }
  if (history.window_start && history.window_end) return { startAt: history.window_start, endAt: history.window_end }
  if (history.reset_at && history.period_minutes) {
    return { startAt: new Date(Date.parse(history.reset_at) - history.period_minutes * 60_000).toISOString(),
      endAt: history.reset_at }
  }
  return null
}

function monthlyPoints(value: OpenCodeUsageResponse): LineChartPoint[] {
  const history = value.window_histories?.monthly ?? value.monthly_window
  const chart = percentWindowToChart(history)
  if (!chart) return []
  const points = [...chart.points]
  const start = Date.parse(chart.windowStart)
  if (Number.isFinite(start) && !points.some(point => Date.parse(point.at) === start)) {
    points.unshift({ at: chart.windowStart, value: OPENCODE_MONTHLY_CAPACITY })
  }
  return points
}

function valueAt(points: LineChartPoint[], at: string): number | null {
  const time = Date.parse(at)
  const known = points
    .filter(point => point.value != null && Number.isFinite(Date.parse(point.at)))
    .map(point => ({ time: Date.parse(point.at), value: point.value as number }))
    .sort((left, right) => left.time - right.time)
  if (!Number.isFinite(time) || !known.length) return null
  if (time <= known[0]!.time) return known[0]!.value
  const last = known[known.length - 1]!
  if (time >= last.time) return last.value
  for (let index = 1; index < known.length; index += 1) {
    const right = known[index]!
    if (right.time < time) continue
    const left = known[index - 1]!
    const width = right.time - left.time
    return width > 0 ? left.value + (right.value - left.value) * (time - left.time) / width : right.value
  }
  return last.value
}

function round(value: number) {
  return Math.round(value * 100) / 100
}

/**
 * Dashed even-burn envelopes. The monthly reference opens at 100% of the
 * monthly allowance. The 5-hour and weekly envelopes start on the monthly line
 * at their own cycle start, then fall by their share of the monthly allowance.
 */
export function opencodePaces(value?: OpenCodeUsageResponse | null): LineChartPace[] {
  if (!value) return []
  const labels = new Map<string, string>()
  for (const window of value.windows ?? []) {
    if (window.id) labels.set(window.id, window.label)
  }
  const monthly = value.window_histories?.monthly ?? value.monthly_window
  const monthlyChart = percentWindowToChart(monthly)
  if (!monthlyChart) return []
  const points = monthlyPoints(value)
  const monthCycle = currentCycle(monthly)
    ?? { startAt: monthlyChart.windowStart, endAt: monthlyChart.windowEnd }
  const paces: LineChartPace[] = []

  for (const id of ['rolling', 'weekly'] as const) {
    const cycle = currentCycle(value.window_histories?.[id])
    if (!cycle) continue
    const anchor = valueAt(points, cycle.startAt)
    if (anchor == null) continue
    const capacity = OPENCODE_WINDOW_CAPACITY[id]
    paces.push({ startAt: cycle.startAt, endAt: cycle.endAt,
      startValue: round(anchor), endValue: round(anchor - capacity),
      label: `${labels.get(id) ?? id}匀速消耗基准（占月 ${capacity}%）`, group: id,
      color: OPENCODE_PACE_COLORS[id], showFloor: true })
  }
  paces.push({ startAt: monthCycle.startAt, endAt: monthCycle.endAt,
    startValue: OPENCODE_MONTHLY_CAPACITY, endValue: 0,
    label: `${labels.get('monthly') ?? '每月'}匀速消耗基准（占月 ${OPENCODE_MONTHLY_CAPACITY}%）`,
    group: 'monthly', color: OPENCODE_PACE_COLORS.monthly })
  return paces
}

/** The monthly line is the shared green reference for every smaller window. */
export function opencodeMonthlyChart(value?: OpenCodeUsageResponse | null): LineChartData | null {
  if (!value) return null
  const history = value.window_histories?.monthly ?? value.monthly_window
  const chart = percentWindowToChart(history)
  if (!chart) return null
  return { ...chart, points: monthlyPoints(value), actualLabel: '实际额度',
    unit: '%', max: OPENCODE_MONTHLY_CAPACITY, paces: opencodePaces(value) }
}
