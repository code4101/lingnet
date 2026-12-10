export interface LineChartPoint {
  at: string
  /** None marks a reset break; the line is not drawn across it. */
  value: number | null
}

/**
 * Even-burn reference line for one reset cycle: the ideal straight drop from
 * `startValue` at that cycle's own start to `endValue` at its reset. Cycles have
 * separate start/reset pairs, so the previous cycle's end is not a start.
 * These endpoints retain the original slope; rendering clips at the next start.
 */
export interface LineChartPace {
  startAt: string
  endAt: string
  startValue: number
  endValue: number
  label: string
  /** Optional swatch/line color so parallel windows stay distinguishable. */
  color?: string
  /** Parallel series with different groups never clip one another. */
  group?: string
  /** Draw the reference's horizontal floor. Partial windows use this to show
   *  the remaining allowance level; whole-window references end on y=0 and do
   *  not need a separate floor. */
  showFloor?: boolean
}


export interface LineChartData {
  points: LineChartPoint[]
  windowStart: string
  windowEnd: string
  resetAt?: string
  unit?: string
  max?: number | null
  /** Human-readable source of the single measured green line. */
  actualLabel?: string
  paces?: LineChartPace[]
}
