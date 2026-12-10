import { balanceWindowToChart, percentWindowToChart, quotaView } from './view.ts'
import type {
  BalancePoint, BalanceWindow, CodexQuotaWindowHistory, QuotaData,
} from './types.ts'
import type { LineChartData, LineChartPace } from './chartTypes.ts'
import { opencodeMonthlyChart } from './opencodePaces.ts'

/** 卡片与灵网供应详情共用同一份图表构建，避免两边窗口或基准线不一致。 */

export const ACTUAL_LINE_COLOR = '#22c55e'
const DEFAULT_PACE_COLOR = '#94a3b8'

type ChartPaceNote = { label: string; color: string; durationMs: number }
export type ChartNotes = { actual?: string; paces: ChartPaceNote[]; resetAt?: string }
export type TooltipLine = { text: string; color?: string }

export function formatClock(value: string | number) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return String(value)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function pacePeriod(minutes?: number) {
  if (!minutes || minutes === 10080) return '每周'
  if (minutes === 43200) return '每月'
  if (minutes === 300) return '5 小时'
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

export function chartNotes(chart: LineChartData | null): ChartNotes {
  const paces = new Map<string, ChartPaceNote>()
  for (const pace of chart?.paces ?? []) {
    if (!paces.has(pace.label)) paces.set(pace.label, {
      label: pace.label,
      color: pace.color || DEFAULT_PACE_COLOR,
      durationMs: Date.parse(pace.endAt) - Date.parse(pace.startAt),
    })
  }
  return { actual: chart?.actualLabel,
    paces: [...paces.values()].sort((left, right) => right.durationMs - left.durationMs),
    resetAt: chart?.resetAt }
}

export function notesLines(notes: ChartNotes, resetAt?: string): TooltipLine[] {
  // Colored series identity lives in the external reading labels, so the
  // hover tooltip only carries the reset moment.
  const reset = resetAt || notes.resetAt
  return reset ? [{ text: `重置 ${formatClock(reset)}` }] : []
}

function pricePeriodLines(chart: LineChartData, label: string): LineChartData {
  return { ...chart, actualLabel: '实际额度',
    paces: chart.paces?.map(pace => ({ ...pace, label })) }
}

export function buildCodexGraph(value?: { general_window?: CodexQuotaWindowHistory | null } | null): LineChartData | null {
  const chart = percentWindowToChart(value?.general_window)
  if (!chart) return null
  return pricePeriodLines(chart, `${pacePeriod(value?.general_window?.period_minutes)}匀速消耗基准`)
}

export function buildOpenAiGraph(value?: QuotaData | null): LineChartData | null {
  if (!value) return null
  const chart = quotaView({ resource: 'openai', provider: 'openai', label: 'OpenAI API', data: value }).chart
  return chart ? pricePeriodLines(chart, '每月匀速消耗基准') : null
}

export function buildOpenCodeGraph(value?: Parameters<typeof opencodeMonthlyChart>[0]) {
  return opencodeMonthlyChart(value)
}

export function buildDeepSeekGraph(value?: { total_window?: BalanceWindow | null } | null): LineChartData | null {
  return balanceWindowToChart(value?.total_window)
}

export function buildOriginGraph(value?: {
  weekly_window?: (BalanceWindow & { previous_points?: BalancePoint[] }) | null
  weekly_allowance?: number
} | null): LineChartData | null {
  const window = value?.weekly_window
  const allowance = value?.weekly_allowance
  const chart = balanceWindowToChart(window)
  if (!chart || !window || allowance == null || allowance <= 0) return null
  const start = Date.parse(window.window_start)
  const end = Date.parse(window.window_end)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  // 与 Codex 通用额度图一致：两周匀速基准，右侧多留一天，坐标向外取整。
  const week = 7 * 24 * 60 * 60 * 1000
  const day = 24 * 60 * 60 * 1000
  const weeklyPaces: LineChartPace[] = [0, 1].map(index => {
    const paceStart = start - week + index * week
    return { startAt: new Date(paceStart).toISOString(),
      endAt: new Date(paceStart + week).toISOString(),
      startValue: allowance, endValue: 0, label: '每周匀速消耗基准' }
  })
  const previous = window.previous_points ?? []
  const points = [
    ...previous,
    ...(previous.length && window.points.length ? [{ at: window.window_start, value: null }] : []),
    ...window.points,
  ]
  return {
    ...chart, windowStart: new Date(start - week).toISOString(),
    points,
    windowEnd: new Date(end + day).toISOString(), actualLabel: '理论预算',
    unit: '$', max: Math.max(allowance, ...points.map(point => point.value ?? 0)),
    resetAt: window.window_end,
    paces: weeklyPaces,
  }
}
