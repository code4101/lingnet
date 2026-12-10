import type { LineChartData } from './shared/quota/chartTypes.ts'
import type { HahaModelDay, HahaModelUsageResponse } from './shared/quota/types.ts'

export interface QuotaSummary {
  remaining?: number
  theoretical?: number
  period?: string
  stale: boolean
  readings: QuotaDetails['readings']
}

export function hahaModelDates(now = Date.now()) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(now)
  const midnight = Date.parse(today + 'T00:00:00Z')
  return Array.from({ length: 14 }, (_, i) => new Date(midnight - (13 - i) * 86_400_000).toISOString().slice(0, 10))
}

/** 与采样窗口同一段 14 天，走势图直接沿用重置页的日期轴。 */
export function hahaModelRange(now = Date.now()) {
  const dates = hahaModelDates(now)
  return { startDay: new Date(`${dates[0]}T12:00:00+08:00`), endDay: new Date(`${dates.at(-1)}T12:00:00+08:00`) }
}

/** 与重置页共用同一套采样数据和 ECharts 走势图，这里只保留接口传出的形状。 */
export interface HahaModelChartData {
  days: HahaModelDay[]
  errors: NonNullable<HahaModelUsageResponse['codehub_errors']>
}

/** 与重置页相同的窗口读数；reset_at 统一成 ISO，便于直接复用悬浮说明。 */
export interface QuotaWindow { label: string; remaining_percent: number; reset_at?: string }
export interface QuotaGroup { id?: string; name?: string; windows: QuotaWindow[] }

export interface QuotaDetails {
  provider?: string
  observedAt: number
  stale: boolean
  readings: { label: string; text: string }[]
  /** OpenAI 类供应的分组窗口，与重置页共用标题行窗口布局。 */
  groups?: QuotaGroup[]
  /** 单组窗口（OpenCode Go 等）。 */
  windows?: QuotaWindow[]
  summary?: Omit<QuotaSummary, 'stale' | 'readings'>
  hahaModel?: HahaModelChartData
  chart?: LineChartData
}
