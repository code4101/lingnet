import type { HahaModelDay, HahaModelUsageResponse } from './types.ts'

const categories = [
  { key: 'claude', label: 'Claude', color: '#22c55e' },
  { key: 'gpt', label: 'GPT', color: '#3b82f6' },
  { key: 'gemini', label: 'Gemini', color: '#a78bfa' },
  { key: 'qwen', label: 'Qwen', color: '#f59e0b' },
]

/**
 * `endDate` anchors historical snapshots; without it the chart follows today.
 * `startDate` opens a fixed historical window instead of the rolling 14 days.
 */
export function hahaDailyOptions(days: HahaModelDay[], codehubErrors: NonNullable<HahaModelUsageResponse['codehub_errors']>,
  endDate?: Date, startDate?: Date) {
  const shanghaiDay = (value: Date) =>
    new Date(`${value.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })}T12:00:00`)
  const last = shanghaiDay(endDate && Number.isFinite(endDate.getTime()) ? endDate : new Date())
  const first = startDate && Number.isFinite(startDate.getTime())
    ? shanghaiDay(startDate)
    : new Date(last.getFullYear(), last.getMonth(), last.getDate() - 13)
  const dates: string[] = []
  for (const day = new Date(first); day <= last; day.setDate(day.getDate() + 1)) {
    dates.push(`${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`)
  }
  const byDate = new Map(days.map(day => [day.date, day.values]))
  const codehubByDate = new Map(codehubErrors.filter(day => day.error_total != null).map(day => [day.date, day]))
  const errorLabels: Record<string, string> = {
    timeout: '超时', rate_limit: '限流', authentication: '认证失败',
    connection: '连接失败', quota: '额度不足', other: '其他',
  }
  const errorLabel = (key: string) => /^http_\d{3}$/.test(key) ? key.replace('http_', 'HTTP ') : (errorLabels[key] ?? '其他')
  const total = (key: string) => dates.reduce((sum, date) => sum + (byDate.get(date)?.[key] ?? 0), 0)
  // Sort the visible window's totals; colors remain attached to their keys.
  const sorted = categories.filter(category => total(category.key) > 0)
    .sort((a, b) => total(b.key) - total(a.key))
  const dailyOrder = dates.map(date => [...sorted].sort((a, b) =>
    (byDate.get(date)?.[b.key] ?? 0) - (byDate.get(date)?.[a.key] ?? 0)))
  return {
    color: sorted.map(category => category.color),
    animation: false,
    grid: { top: 64, right: 42, bottom: 26, left: 52 },
    legend: { data: [...sorted.map(category => category.label), 'CC 错误'], top: 0, itemWidth: 12, itemHeight: 10, textStyle: { color: '#94a3b8', fontSize: 11 } },
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'shadow' },
      // The day's ranking differs from the 14-day legend ranking. Zero and
      // missing values do not contribute a row to the day's breakdown.
      formatter: (input: unknown) => {
        const params = (Array.isArray(input) ? input : [input]) as {
          seriesName: string; value: number | null; dataIndex: number
        }[]
        const date = dates[params[0]?.dataIndex ?? -1] ?? ''
        const rows = params.filter(row => categories.some(category => category.label === row.seriesName) && row.value != null && Number(row.value) > 0)
          .sort((a, b) => Number(b.value) - Number(a.value))
        const details = rows.map(row => {
          const category = categories.find(item => item.label === row.seriesName)
          if (!category) return ''
          return `<div style="display:flex;align-items:center;gap:8px;margin-top:6px"><span style="width:10px;height:10px;border-radius:50%;background:${category.color}"></span><span>${category.label}</span><strong style="margin-left:auto;padding-left:20px">$${Math.trunc(Number(row.value))}</strong></div>`
        }).join('')
        // Sum the original daily values, independently of legend visibility.
        const dailyTotal = categories.reduce((sum, category) => sum + (byDate.get(date)?.[category.key] ?? 0), 0)
        const summary = `<div style="display:flex;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid #e2e8f0"><span>当日总计</span><strong style="margin-left:auto;padding-left:20px">$${Math.trunc(dailyTotal)}</strong></div>`
        const errorSection = (label: string, color: string, count: number | null | undefined, counts: Record<string, number> = {}) => {
          if (count == null) return ''
          const breakdown = Object.entries(counts).filter(([, value]) => value > 0)
            .sort((a, b) => b[1] - a[1])
            .map(([key, value]) => `<div style="display:flex;gap:8px;margin-top:6px"><span>${errorLabel(key)}</span><strong style="margin-left:auto;padding-left:20px">${value} 次</strong></div>`).join('')
          return `<div style="display:flex;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid #e2e8f0;color:${color}"><span>${label}总计</span><strong style="margin-left:auto;padding-left:20px">${count} 次</strong></div>${breakdown}`
        }
        const codehub = codehubByDate.get(date)
        return `${date}${byDate.has(date) ? summary : ''}${details}${errorSection('CC 错误', '#ef4444', codehub?.error_total, codehub?.error_categories)}`
      },
    },
    xAxis: {
      type: 'category', data: dates,
      axisLabel: { color: '#94a3b8', showMinLabel: true, showMaxLabel: true, formatter: (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}` },
      axisLine: { lineStyle: { color: '#dce5f0' } }, axisTick: { show: false },
    },
    yAxis: [{
      type: 'value', min: 0,
      axisLabel: { color: '#94a3b8', formatter: (value: number) => `$${value}` },
      splitLine: { lineStyle: { color: '#e8eef7' } },
    }, {
      type: 'value', min: 0, minInterval: 1,
      axisLabel: { color: '#ef4444' },
      splitLine: { show: false },
    }],
    // ECharts stacks by series order, which is shared by every date. Give each
    // daily rank its own series per category so every bar can order separately.
    // Reusing category names keeps legend toggles and tooltip labels consistent.
    series: [...sorted.flatMap((_, rank) => sorted.map(({ key, label, color }) => ({
      name: label, type: 'bar', stack: 'daily', barMaxWidth: 36,
      itemStyle: { color },
      data: dates.map((date, index) => dailyOrder[index]?.[rank]?.key === key
        ? (byDate.get(date)?.[key] || null) : null),
      emphasis: { focus: 'series' },
    }))), {
      name: 'CC 错误', type: 'line', yAxisIndex: 1, z: 5,
      itemStyle: { color: '#ef4444' }, lineStyle: { color: '#ef4444', width: 2 },
      symbol: 'circle', symbolSize: 6, showAllSymbol: true, connectNulls: false,
      data: dates.map(date => codehubByDate.get(date)?.error_total ?? null),
    }],
  }
}
