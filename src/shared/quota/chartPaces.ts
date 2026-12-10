import type { LineChartData, LineChartPace } from './chartTypes'

export interface PaceSegment {
  data: [number, number][]
  pace: LineChartPace
}

/**
 * Clip successive references in the same group at the next cycle's start,
 * preserving their original slopes. Different groups are parallel references
 * (for example 5-hour, weekly and monthly OpenCode windows) and must not clip
 * one another. Paces without a group retain the legacy single-group behavior.
 *
 * Return the originating pace alongside each rendered segment so the chart can
 * apply its label and color after clipping.
 */
export function buildPaceSegmentItems(paces: LineChartPace[]): PaceSegment[] {
  const groups = new Map<string, LineChartPace[]>()
  for (const pace of paces) {
    const start = Date.parse(pace.startAt)
    const end = Date.parse(pace.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const group = pace.group ?? ''
    groups.set(group, [...(groups.get(group) ?? []), pace])
  }

  return [...groups.values()].flatMap((group) => {
    const cycles = [...group].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))
    return cycles.flatMap((pace, index) => {
      const start = Date.parse(pace.startAt)
      const end = Math.min(Date.parse(pace.endAt), index + 1 < cycles.length
        ? Date.parse(cycles[index + 1]!.startAt)
        : Date.parse(pace.endAt))
      if (end <= start) return []
      const value = pace.startValue + (pace.endValue - pace.startValue)
        * (end - start) / (Date.parse(pace.endAt) - start)
      return [{ data: [[start, pace.startValue], [end, value]] as [number, number][], pace }]
    })
  }).sort((a, b) => a.data[0]![0] - b.data[0]![0])
}

export function buildPaceSegments(paces: LineChartPace[]): [number, number][][] {
  return buildPaceSegmentItems(paces).map(segment => segment.data)
}

/** 以最近一次真实采样的时刻比较，不能拿旧余额冒充此刻实时余额。 */
export function comparePace(data: LineChartData | null) {
  if (!data) return null
  const point = data.points.filter(p => Number.isFinite(Date.parse(p.at)))
    .reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  if (!point || point.value === null || !Number.isFinite(point.value)) return null
  const time = Date.parse(point.at)
  // 交界点取新周期，提前重置沿用与虚线一致的裁剪结果。
  const segment = buildPaceSegments(data.paces ?? []).reverse()
    .find(([a, b]) => time >= a![0] && time <= b![0])
  if (!segment) return null
  const [a, b] = segment as [[number, number], [number, number]]
  const theoretical = a[1] + (b[1] - a[1]) * (time - a[0]) / (b[0] - a[0])
  return { time, capacity: a[1], actual: point.value, theoretical, difference: point.value - theoretical }
}

/** 圆环沿用最紧约束窗口；不可拿另一窗口或较旧读数的理论值与它比较。 */
export function compareRingPace(data: LineChartData | null, percent: number | null) {
  if (percent === null) return null
  const pace = comparePace(data)
  if (!pace || !(pace.capacity > 0)) return null
  const actual = pace.actual / pace.capacity * 100
  if (Math.abs(actual - percent) > .1) return null
  const theoretical = Math.max(0, Math.min(100, pace.theoretical / pace.capacity * 100))
  return { theoretical, difference: percent - theoretical }
}
