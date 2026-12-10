import type { LineChartData } from './chartTypes'

type QuotaSummaryView = {
  percent: number | null
  periodLabel: string
  chart: LineChartData | null
  readings: { label: string; text: string }[]
}

/** 余额制供应没有周期和匀速基准，直接展示采集到的余额。 */
export function quotaTitle(view: QuotaSummaryView, uniformRemaining: number | null | undefined): string {
  if (view.percent === null) {
    return view.readings.map(item => `${item.label}：${item.text}`).join('   ') || '额度未知'
  }
  const remaining = (value: number | null | undefined) => value == null ? '未知' : `${Number(value.toFixed(1))}%`
  const scope = view.periodLabel
  const actual = `${scope}剩余：${remaining(view.percent)}`
  if (uniformRemaining == null) return actual
  return `${scope}剩余：（外圈）实际 ${remaining(view.percent)}   （内圈）匀速 ${remaining(uniformRemaining)}\n匀速剩余：假设额度从周期开始到重置前均匀用完，在本次采样时应剩余的比例。`
}
