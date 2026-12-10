import React, { useLayoutEffect, useRef } from 'react'
import { init, use, type ECharts } from 'echarts/core'
import { LineChart, ScatterChart } from 'echarts/charts'
import { DataZoomComponent, GridComponent, MarkLineComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { LineChartData } from './chartTypes.ts'
import { quotaChartOptions } from './quotaChartOptions.ts'

use([LineChart, ScatterChart, DataZoomComponent, GridComponent, TooltipComponent, MarkLineComponent, CanvasRenderer])

type ZoomRange = { start?: number; end?: number }

/** Keep the in-memory range across live data refreshes. A page reload creates a
 *  new chart and therefore starts from the full range again. */
function withCurrentZoom(instance: ECharts, option: NonNullable<ReturnType<typeof quotaChartOptions>>) {
  const current = (instance.getOption() as { dataZoom?: ZoomRange[] } | undefined)?.dataZoom?.[0]
  if (current?.start == null || current.end == null || !option.dataZoom?.length) return option
  return { ...option, dataZoom: option.dataZoom.map((zoom, index) =>
    index === 0 ? { ...zoom, start: current.start, end: current.end } : zoom) }
}

export default function QuotaLineChart({ data, label }: { data: LineChartData; label: string }) {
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
    const instance = chart.current
    if (!instance) return
    const option = quotaChartOptions(data)
    instance.setOption(option ? withCurrentZoom(instance, option) : { series: [] }, true)
  }, [data])

  return <div className="codex-quota-chart">
    <div ref={host} className="codex-quota-plot" role="img" aria-label={label} />
  </div>
}
