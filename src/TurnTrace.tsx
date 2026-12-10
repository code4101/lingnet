import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ToolActivity, TurnStep } from './domain.ts'
import { formatDuration, groupLabel, ToolCard, ToolGroup } from './ExecutionProcess.tsx'
import { mergeThinking, type TraceItem } from './traceSteps.ts'

/** 思考过程：进行中展开并计时，结束后自动收起；与一轮运行的其它步骤按发生顺序排列。 */
function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(live)
  const [now, setNow] = useState(Date.now())
  const started = useRef(Date.now())
  const body = useRef<HTMLDivElement>(null)
  // 思考流很长时只保留一个矮窗口并跟随最新内容；用户往上翻时停止跟随。
  const follow = useRef(true)
  useEffect(() => {
    if (!live) {
      setOpen(false)
      return
    }
    started.current = Date.now()
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live])
  useEffect(() => {
    const element = body.current
    if (live && open && element && follow.current) element.scrollTop = element.scrollHeight
  }, [text, live, open])
  return <div className="trace-thinking">
    <button type="button" className="trace-thinking-head" aria-expanded={open} onClick={() => {
      setOpen(value => {
        if (!value) follow.current = true
        return !value
      })
    }}>
      <span className={live ? 'live' : undefined}>{live ? `思考中 ${formatDuration(now - started.current)}` : '已思考'}</span>
      <ChevronRight size={12} />
    </button>
    {open && text && <div ref={body} className={live ? 'trace-thinking-body live' : 'trace-thinking-body'}
      tabIndex={live ? 0 : undefined} aria-label="思考内容"
      onScroll={event => {
        const element = event.currentTarget
        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
      }}>{text}</div>}
  </div>
}

/** 一轮的过程记录：思考、工具调用、中间正文按模型实际产生的顺序展示。
 *  进行中的一轮全部展开；结束后折叠成「用时 …」，和一代的 TranscriptProcess 一致。 */
export function TurnTrace({ steps, rows, textBase = 0, active, label, renderText }: {
  steps: TurnStep[]
  rows: ToolActivity[]
  textBase?: number
  active: boolean
  label?: string
  renderText(text: string, live: boolean): ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const fold = !active && label !== undefined
  const visible = active || expanded || !fold
  const [shown, setShown] = useState(visible)
  if (visible && !shown) setShown(true)
  const lookup = new Map(rows.map(row => [row.id, row]))
  const visibleSteps: TraceItem[] = []
  let offset = 0
  steps.forEach((step, index) => {
    if (step.kind === 'text') {
      const text = step.text ?? ''
      const start = offset
      offset += text.length
      if (offset <= textBase) return
      const shownText = start >= textBase ? text : text.slice(textBase - start)
      if (shownText.trim()) visibleSteps.push({ key: `text-${index}`, step, text: shownText })
      return
    }
    // 引导之前的思考与工具已经展示过，实时记录从引导位置继续。
    if (offset < textBase) return
    if (step.kind === 'tools') {
      const tools = (step.ids ?? []).flatMap(id => lookup.get(id) ?? [])
      // 活动还没上报到这一批工具时不留空行，避免把前后的思考隔成两段。
      if (tools.length) visibleSteps.push({ key: `tools-${index}`, step, tools })
      return
    }
    visibleSteps.push({ key: `thinking-${index}`, step })
  })
  const items = mergeThinking(visibleSteps)
  if (!items.length) return null
  const last = items.length - 1
  const thinking = items.filter(item => item.step.kind === 'thinking').length
  const tools = items.flatMap(item => item.tools ?? [])
  const summary = [thinking ? `思考 ${thinking} 次` : '', tools.length ? groupLabel(tools) : ''].filter(Boolean).join(' · ')
  const hasProcess = thinking > 0 || tools.length > 0
  // 进行中只保留正文和最新的思考/工具，前面已完成的步骤收进摘要，避免铺成一列重复行。
  const compact = active && !expanded
  const latest = items[last]!
  const compactItems = compact
    ? [...items.filter(item => item.step.kind === 'text'), ...(latest.step.kind === 'text' ? [] : [latest])]
    : items
  const body = <div className="execution-steps">
    {compactItems.map((item, position) => {
      if (item.step.kind === 'thinking') return <ThinkingBlock key={item.key} text={item.step.text ?? ''}
        live={active && item === latest} />
      // 进行中的正文就是正在输出的答复，按正文排版显示；结束后随整轮过程一起变灰收起。
      if (item.step.kind === 'text') return <div key={item.key} className={active ? 'trace-text live' : 'trace-text'}>
        {renderText(item.text!, active && item === latest)}
      </div>
      const tools = item.tools ?? []
      if (!tools.length) return null
      return tools.length > 1
        ? <ToolGroup key={item.key} rows={tools} visible={visible} />
        : <ToolCard key={item.key} row={tools[0]!} visible={visible} />
    })}
  </div>
  return <div className="execution-process turn-trace" role="group" aria-label="执行记录">
    {(fold || hasProcess) && <button className="execution-fold" type="button" aria-expanded={expanded}
      aria-label={label ?? (expanded ? '收起处理过程' : '展开处理过程')} title={summary}
      onClick={() => setExpanded(value => !value)}>
      <span className="execution-fold-label">{label ?? '过程'}</span>
      {summary && <span className="execution-summary">{summary}</span>}
      <ChevronRight size={12} />
    </button>}
    {shown && <div className="turn-trace-body" hidden={!visible}>{body}</div>}
  </div>
}
