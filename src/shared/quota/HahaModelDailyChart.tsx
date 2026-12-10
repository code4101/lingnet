import React, { useLayoutEffect, useRef } from 'react'
import { init, use, type ECharts } from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { hahaDailyOptions } from './hahaDailyOptions.ts'
import type { HahaModelDay, HahaModelUsageResponse } from './types.ts'

use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer])

// The HahaModel feed is retired: 11/08 is the last day with usage. Keep the
// historical chart closed there instead of extending it to the snapshot date.
const HAHA_MODEL_FIRST_DAY = new Date('2026-11-01T12:00:00+08:00')
const HAHA_MODEL_LAST_DAY = new Date('2026-11-08T12:00:00+08:00')

export default function HahaModelDailyChart({ days, codehubErrors, label, startDay, endDay }: {
  days: HahaModelDay[]
  codehubErrors: NonNullable<HahaModelUsageResponse['codehub_errors']>
  label: string
  startDay?: Date
  endDay?: Date
}) {
  const host = useRef<HTMLDivElement>(null)
  const chart = useRef<ECharts | null>(null)
  useLayoutEffect(() => {
    const node = host.current
    if (!node) return
    const instance = init(node)
    chart.current = instance
    const resize = new ResizeObserver(() => instance.resize())
    resize.observe(node)
    return () => {
      resize.disconnect()
      instance.dispose()
      chart.current = null
    }
  }, [])
  useLayoutEffect(() => {
    chart.current?.setOption(hahaDailyOptions(days, codehubErrors,
      endDay ?? HAHA_MODEL_LAST_DAY, startDay ?? HAHA_MODEL_FIRST_DAY), true)
  }, [days, codehubErrors, startDay, endDay])
  return <div ref={host} className="codex-quota-daily" role="img" aria-label={label} />
}
