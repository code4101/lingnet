import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, CircleGauge } from 'lucide-react'
import './shared/quota/quota.css'
import { quotaTitle } from './shared/quota/summary.ts'
import { api } from './client.ts'
import type { ChannelAvailability, Conversation, RuntimeSupplier, SessionRef } from './domain.ts'
import { hahaModelRange, type QuotaDetails, type QuotaSummary } from './quota.ts'
import { Windows, tooltipLines } from './shared/quota/quotaWindows.tsx'
import type { HintRenderer } from './shared/quota/quotaWindows.tsx'
import { chartNotes } from './shared/quota/quotaGraphs.ts'

// 供应额度直接加载重置页的同一份走势图与窗口组件，随灵网源码一起分发。
const QuotaLineChart = lazy(async () => ({ default: (await import('./shared/quota/QuotaLineChart.tsx')).default }))
const HahaModelDailyChart = lazy(async () => ({ default: (await import('./shared/quota/HahaModelDailyChart.tsx')).default }))

type Supplier = { supplier: string | null; label: string; state?: 'unknown' | 'available' | 'exhausted' }
const states = { unknown: '未知', available: '有余量', exhausted: '已耗尽' }
const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

export function quotaRows(choices: RuntimeSupplier[], supplier: string | undefined,
  combination: Conversation['combinationQuota']): (Supplier & { observedAt?: number })[] {
  return (combination ?? [{ supplier: supplier ?? null }]).map(row => ({ ...row,
    label: choices.find(item => item.id === row.supplier)?.label ?? row.supplier ?? '运行器默认供应',
  }))
}

function QuotaDetail({ ai, id, supplier, version }: SessionRef & { supplier: Supplier; version?: number }) {
  const [result, setResult] = useState<{ data: QuotaDetails | null } | { error: string }>()
  const channel = supplier.supplier
  useEffect(() => {
    const stop = new AbortController()
    const load = () => void api.supplierQuota({ ai, id }, channel, stop.signal).then(data => {
      if (!stop.signal.aborted) setResult({ data })
    }).catch((error: Error) => { if (!stop.signal.aborted) setResult({ error: error.message }) })
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, 60_000)
    return () => { clearInterval(timer); stop.abort() }
  }, [ai, id, channel, version])
  if (!result) return <p role="status">正在读取额度…</p>
  if ('error' in result) return <p role="status">{result.error}</p>
  const { data } = result
  const range = data && hahaModelRange(data.observedAt)
  const notes = chartNotes(data?.chart ?? null)
  const windowGroups = data?.groups?.length ? data.groups : data?.windows?.length ? [{ windows: data.windows }] : []
  const windows = windowGroups.length > 0
  const lastSuccess = data ? new Date(data.observedAt).toISOString() : undefined
  return <>
    <header className="codex-quota-heading">
      <strong>{supplier.label}</strong>
      {windows && <div className="codex-quota-heading-actions">
        {windowGroups.map((group, index) => <Windows key={group.id ?? index} windows={group.windows} stale={data!.stale}
          lastSuccess={lastSuccess} notes={notes} hint={windowsHint} />)}
      </div>}
    </header>
    {data?.stale && !windows && <p role="status">历史快照 · {date.format(data.observedAt)}</p>}
    {!windows && data?.readings.map((row, index) =>
      <div className="quota-reading" key={index}><span>{row.label}</span><strong>{row.text}</strong></div>)}
    {data?.hahaModel && range ? <Suspense fallback={<p role="status">正在加载走势图</p>}>
      <HahaModelDailyChart days={data.hahaModel.days} codehubErrors={data.hahaModel.errors}
        label={`${supplier.label}消耗图`} startDay={range.startDay} endDay={range.endDay} />
    </Suspense> : data?.chart && <Suspense fallback={<p role="status">正在加载走势图</p>}>
      <QuotaLineChart data={data.chart} label={`${supplier.label}额度趋势`} />
    </Suspense>}
    {!windows && !data?.readings.length && !data?.chart && !data?.hahaModel && <p role="status">暂无额度数据</p>}
  </>
}

type Choice = Supplier & { selected?: boolean; pending?: boolean; disabled?: boolean; quota?: boolean; availability?: ChannelAvailability }
export type QuotaChoiceGroup = { label: string; rows: Choice[]; choose(supplier: string | null): void }

function QuotaRing({ summary }: { summary?: QuotaSummary }) {
  const { remaining, theoretical, stale } = summary ?? {}
  const speed = remaining !== undefined && theoretical !== undefined ? remaining - theoretical : 0
  const color = speed < -.1 ? 'fast' : speed > .1 ? 'slow' :
    remaining !== undefined && remaining < 10 ? 'low' : remaining !== undefined && remaining < 30 ? 'warn' : undefined
  const radius = theoretical === undefined ? 8.5 : 10.5
  return <svg className="supplier-quota-ring" viewBox="0 0 24 24" aria-hidden="true" data-color={color} data-stale={stale || undefined}>
    {theoretical !== undefined && <>
      <circle className="quota-ring-theory-track" cx="12" cy="12" r="7" />
      <circle className="quota-ring-theory" cx="12" cy="12" r="7" pathLength="100" strokeDasharray={`${theoretical} 100`} />
    </>}
    <circle className="quota-ring-track" cx="12" cy="12" r={radius} strokeDasharray={remaining === undefined ? '3 3' : undefined} />
    {remaining !== undefined && <circle className="quota-ring-remaining" cx="12" cy="12" r={radius}
      pathLength="100" strokeDasharray={`${remaining} 100`} />}
  </svg>
}

function quotaSummaryTitle(summary?: QuotaSummary) {
  const text = quotaTitle({ percent: summary?.remaining ?? null, periodLabel: summary?.period ?? '',
    chart: null, readings: summary?.readings ?? [] }, summary?.theoretical)
  return summary?.stale ? `历史快照 · ${text}` : text
}

/** 圆环与窗口的悬浮说明走顶层浮层：弹层自身会滚动裁切，提示不能压在供应行上。 */
function QuotaHint({ text, children }: { text: ReactNode; children: ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLElement>()
  const [position, setPosition] = useState<{ left: number; top: number }>()
  const tip = useRef<HTMLDivElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const lines = typeof text === 'string' ? text.split('\n') : null
  function schedule(element: HTMLElement) {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setAnchor(element), 300)
  }
  function hide() {
    window.clearTimeout(timer.current)
    setAnchor(undefined)
    setPosition(undefined)
  }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    if (!anchor) return
    const dismiss = () => hide()
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [anchor])
  useLayoutEffect(() => {
    if (!anchor || !tip.current) return
    const rect = anchor.getBoundingClientRect()
    const { offsetWidth: width, offsetHeight: height } = tip.current
    const margin = 8
    const left = Math.min(Math.max(margin, rect.left + rect.width / 2 - width / 2),
      Math.max(margin, window.innerWidth - width - margin))
    const top = rect.top - height - 6 >= margin ? rect.top - height - 6 : rect.bottom + 6
    setPosition({ left, top })
  }, [anchor])
  return <>
    <span className="quota-ring-anchor" onPointerEnter={event => schedule(event.currentTarget)}
      onPointerLeave={hide} onFocusCapture={event => schedule(event.currentTarget)}
      onBlurCapture={hide} onClick={hide}>{children}</span>
    {anchor && createPortal(<div ref={tip} role="tooltip" className="quota-ring-tooltip"
      style={position ? { left: position.left, top: position.top } : { visibility: 'hidden' }}>
      {lines ? <>
        <div className="quota-hint-summary">{lines[0]}</div>
        {lines.slice(1).map((line, index) => <div className="quota-hint-explanation" key={index}>{line}</div>)}
      </> : <div className="quota-hint-summary">{text}</div>}
    </div>, document.body)}
  </>
}

/** 重置页的窗口按钮不变，只把它的 CSS 浮层换成弹层里不会被裁切的顶层浮层。 */
const windowsHint: HintRenderer = ({ lines, label, className, dataLevel, children }) =>
  <QuotaHint text={tooltipLines(lines)}>
    <button type="button" className={className} data-level={dataLevel} aria-label={label}>{children}</button>
  </QuotaHint>

/** The supplier button changes the plan. Its adjacent ring only reads quota. */
export function SupplierQuotaPicker({ session, groups, refresh }: {
  session: SessionRef; groups: QuotaChoiceGroup[]; refresh?: () => Promise<void>
}) {
  const { ai, id } = session
  const [details, setDetails] = useState<Choice>()
  const [items, setItems] = useState(new Map<string | null, QuotaSummary | undefined>())
  const priorRing = useRef<HTMLButtonElement | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    function load(again = false) {
      void api.supplierQuotaSummaries({ ai, id }, controller.signal).then(values => {
        if (controller.signal.aborted) return
        setItems(new Map(values.map(row => [row.supplier, row.summary])))
        // 首次采样在后台补，圆环先空着；短延迟再读一次缓存，不让它一直等到下一轮。
        if (!again && values.some(row => !row.summary)) retry = setTimeout(() => load(true), 3000)
      }).catch(() => {})
    }
    void refresh?.()
    load()
    const timer = setInterval(() => { if (!document.hidden) load(true) }, 60_000)
    return () => { controller.abort(); clearInterval(timer); clearTimeout(retry) }
  }, [ai, id])
  useLayoutEffect(() => {
    if (details) back.current?.focus()
    else priorRing.current?.focus()
  }, [details])
  return <div className="supplier-quota-picker" onKeyDown={event => {
    if (event.key === 'Escape' && details) { event.preventDefault(); event.stopPropagation(); setDetails(undefined) }
  }}>
    {/* 第一组就是当前供应列表，弹层本身已说明用途，不再加标题；后续的组合供应组才需要标题区分。 */}
    <div hidden={!!details}>{groups.map((group, index) => <div key={group.label} role="group" aria-label={group.label} className="supplier-quota-group">
      {index > 0 && <span className="supplier-quota-group-label">{group.label}</span>}
      {group.rows.map(row => {
        const data = items.get(row.supplier)
        const title = quotaSummaryTitle(data)
        return <div key={row.supplier ?? '@default'} className="supplier-quota-row">
          <button type="button" className="plain supplier-quota-choice" aria-pressed={row.selected ?? false}
            disabled={row.disabled} onClick={() => group.choose(row.supplier)}>
            <span aria-hidden="true">{row.selected ? '✓' : ''}</span>{row.label}
            {row.availability && <span className="supplier-phase" data-peak={row.availability.phase === 'peak' || undefined}
              title={row.availability.phase_title}>{row.availability.phase_label}</span>}
            {row.pending && <small>下一轮</small>}
            {row.state === 'exhausted' && <small>额度不足</small>}
          </button>
          {(row.quota || items.has(row.supplier)) && <QuotaHint text={title}>
            <button type="button" className="icon quota-ring-button"
            aria-label={`${row.label} 额度：${title}`} onClick={event => {
              priorRing.current = event.currentTarget
              setDetails(row)
            }}><QuotaRing summary={data} /></button>
          </QuotaHint>}
        </div>
      })}
    </div>)}</div>
    {details && <div className="supplier-quota-chart">
      <button type="button" className="plain" ref={back} onClick={() => setDetails(undefined)}>
        <ArrowLeft size={14} />返回供应列表
      </button>
      <QuotaDetail {...session} supplier={details} />
    </div>}
  </div>
}

export function SupplierQuota({ session, rows, direct, refresh, inline }: {
  session: SessionRef; rows: (Supplier & { observedAt?: number })[]; direct: boolean; refresh?: () => Promise<void>; inline?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [supplier, select] = useState<string | null>()
  const selected = direct ? rows[0] : rows.find(row => row.supplier === supplier)
  return <details className="supplier-quota" data-inline={inline || undefined} onToggle={event => {
    const expanded = event.currentTarget.open
    setOpen(expanded)
    if (expanded) void refresh?.()
    else select(undefined)
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return
    event.preventDefault()
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary')?.focus()
  }} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
  }}>
    <summary className={inline ? 'composer-popup-action' : 'icon'} title="供应额度" aria-label="供应额度"><CircleGauge size={17} />{inline && '供应额度'}</summary>
    {open && <div className="supplier-quota-popover">
      {selected ? <>
        {!direct && <button type="button" className="plain" onClick={() => select(undefined)}><ArrowLeft size={14} />返回供应列表</button>}
        <QuotaDetail key={selected.supplier ?? '@default'} {...session} supplier={selected} version={selected.observedAt} />
      </> : <ul>{rows.map(row => <li key={row.supplier ?? '@default'}>
        <button type="button" className="plain" onClick={() => select(row.supplier)}>{row.label} · {states[row.state ?? 'unknown']}</button>
      </li>)}</ul>}
    </div>}
  </details>
}
