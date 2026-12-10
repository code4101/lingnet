import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { formatStamp } from './session-display.ts'
import './transcript-navigation.css'

interface Mark { message: HTMLElement; top: number; height: number; prompt: string; at: number; watched: boolean; readOnly: boolean }
interface Day { at: number; top: number; label: string }

export interface TranscriptBranch {
  key: string
  /** 分支点在当前会话里的消息 id。 */
  anchor: string
  label: string
  status?: string
  /** 还没有发送第一条消息的草稿分支。 */
  provisional?: boolean
  open(): void
}

interface BranchNode {
  branch: TranscriptBranch
  anchorTop: number
  nodeTop: number
  lane: number
  missing: boolean
}

const shortText = (text: string, limit: number) => {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > limit ? clean.slice(0, limit) + '…' : clean
}

function dayLabel(date: Date) {
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}年`
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 周${'日一二三四五六'[date.getDay()]}`
}

function measure(scroller: HTMLElement, column: HTMLElement, branches: readonly TranscriptBranch[]) {
  const bounds = scroller.getBoundingClientRect()
  const height = scroller.clientHeight
  if (!bounds.width || !height) return
  const scrollTop = scroller.scrollTop
  const scale = height / Math.max(scroller.scrollHeight, 1)
  const marks: Mark[] = []
  const days: Day[] = []
  const positions = new Map<string, number>()
  let current = 0
  let visiblePrompt = false
  let previousPrompt: Mark | undefined
  let previousAt = 0
  let previousDay: number | undefined
  for (const message of column.querySelectorAll<HTMLElement>(':scope > article.message[data-at]')) {
    const rect = message.getBoundingClientRect()
    const top = (rect.top - bounds.top + scrollTop) * scale
    positions.set(message.id, top + Math.max(2, rect.height * scale) / 2)
    const at = Number(message.dataset.at)
    if (at > 0) {
      const date = new Date(at)
      const day = date.getFullYear() * 400 + date.getMonth() * 32 + date.getDate()
      if (previousDay !== undefined && at > previousAt && day !== previousDay) days.push({ at, top, label: dayLabel(date) })
      previousAt = at
      previousDay = day
    }
    if (!message.classList.contains('user')) continue
    const content = message.querySelector<HTMLElement>('.message-content')
    const prompt = content?.querySelector('.user-text')?.textContent?.trim() || content?.textContent?.trim() ||
      content?.querySelector('img')?.alt || '附件'
    const mark = { message, top, height: Math.max(2, rect.height * scale), prompt, at,
      watched: message.dataset.watched === 'true' || message.classList.contains('watched'),
      readOnly: message.dataset.autoReadOnly === 'true' }
    if (rect.top <= bounds.top + height / 3) current = marks.length
    if (rect.bottom > bounds.top + 4 && rect.top < bounds.bottom) visiblePrompt = true
    if (rect.top < bounds.top) previousPrompt = mark
    marks.push(mark)
  }
  const occurrences = new Map<string, number>()
  const branchNodes: BranchNode[] = branches.map((branch, index) => {
    const anchorTop = positions.get(branch.anchor)
    const seen = occurrences.get(branch.anchor) ?? 0
    occurrences.set(branch.anchor, seen + 1)
    const start = anchorTop ?? 0
    return { branch, anchorTop: start, nodeTop: Math.min(height - 8, start + 15 + seen * 16), lane: index % 3,
      missing: anchorTop === undefined }
  })
  const style = getComputedStyle(scroller)
  const scrollbarEdge = bounds.right - (parseFloat(style.borderRightWidth) || 0)
  const width = branchNodes.length ? 30 : 8
  return { box: { top: bounds.top + scroller.clientTop, left: scrollbarEdge - width, width, height },
    marks, days, branchNodes, current, sticky: visiblePrompt ? undefined : previousPrompt,
    inset: -(parseFloat(style.paddingTop) || 0) }
}

function replyPreview(message: HTMLElement) {
  let text = ''
  for (let row = message.nextElementSibling; row && text.length < 200; row = row.nextElementSibling) {
    if (row.matches('article.message.user')) break
    if (row.matches('article.message.assistant')) text += ' ' + (row.querySelector('.message-content')?.textContent ?? '')
  }
  return shortText(text, 160)
}

type Preview = { message?: HTMLElement; day?: number; reply?: string; branch?: BranchNode }

export function TranscriptNavigation({ area, branches = [] }: {
  area: RefObject<HTMLDivElement | null>; branches?: readonly TranscriptBranch[]
}) {
  const [navigation, setNavigation] = useState<ReturnType<typeof measure>>()
  const [preview, setPreview] = useState<Preview>()
  const latest = useRef(branches)
  latest.current = branches
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const drag = useRef<{ id: number; y: number; top: number } | undefined>(undefined)
  const dragged = useRef(false)

  // App rebuilds this list on every render; measure only depends on what is drawn, not on callback identity.
  const branchSignature = branches.map(branch =>
    [branch.key, branch.anchor, branch.label, branch.status ?? '', branch.provisional ? '1' : '0'].join('\u0000')).join('\u0001')

  useEffect(() => {
    const scroller = area.current
    const column = scroller?.querySelector<HTMLElement>('.message-column')
    if (!scroller || !column) return
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; setNavigation(measure(scroller, column, latest.current)) })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(column, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['data-at', 'data-watched', 'data-auto-read-only'] })
    const resize = new ResizeObserver(schedule)
    resize.observe(column)
    resize.observe(scroller)
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer.current)
      observer.disconnect()
      resize.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
    }
  }, [area, branchSignature])

  function jump(message: HTMLElement, smooth: boolean) {
    const scroller = area.current
    if (!scroller?.contains(message)) return
    scroller.scrollTo({ top: scroller.scrollTop + message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12,
      behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' })
  }

  function show(value?: Preview, timed = false) {
    clearTimeout(timer.current)
    setPreview(value)
    if (timed) timer.current = setTimeout(() => setPreview(undefined), 1500)
  }

  const dragEvents = {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (event.button !== 0 || !area.current) return
      drag.current = { y: event.clientY, top: area.current.scrollTop, id: event.pointerId }
      dragged.current = false
      event.currentTarget.setPointerCapture(event.pointerId)
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      const origin = drag.current
      const scroller = area.current
      if (!scroller || origin?.id !== event.pointerId) return
      const delta = event.clientY - origin.y
      if (!dragged.current && Math.abs(delta) > 3) { dragged.current = true; show() }
      if (dragged.current) scroller.scrollTop = origin.top + delta * scroller.scrollHeight / Math.max(1, scroller.clientHeight)
    },
    onPointerCancel() { drag.current = undefined; dragged.current = false },
  }

  if (!navigation) return null
  const { box, marks, days, sticky, current, inset } = navigation
  const currentBranches = new Map(branches.map(branch => [branch.key, branch]))
  const branchNodes = navigation.branchNodes.map(node => ({ ...node, branch: currentBranches.get(node.branch.key) ?? node.branch }))
  const hovered = preview?.message && marks.find(mark => mark.message === preview.message)
  const hoveredBranch = preview?.branch
  const laneX = (lane: number) => 2 + lane * 7
  return <>
    {sticky && <div className="sticky-prompt">
      <button type="button" title="跳到这条提问" style={{ top: inset }} onClick={() => jump(sticky.message, false)}>
        <span aria-hidden="true">❯</span><span>{sticky.prompt}</span>
      </button>
    </div>}
    {(marks.length > 1 || marks.some(mark => mark.watched) || days.length > 0 || branchNodes.length > 0) && createPortal(
      <nav className={branchNodes.length ? 'prompt-rail has-branches' : 'prompt-rail'} aria-label="提问概览" style={box}
        onPointerLeave={event => { if (event.pointerType === 'mouse') show() }}>
        {branchNodes.length > 0 && <svg className="prompt-rail-branch-lines" width={box.width} height={box.height} aria-hidden="true">
          {branchNodes.map(node => <path key={node.branch.key} data-draft={node.branch.provisional || undefined}
            d={`M${box.width - 4} ${node.anchorTop} C${box.width - 10} ${node.anchorTop} ${laneX(node.lane)} ${node.anchorTop + 3} ${laneX(node.lane)} ${node.nodeTop}`} />)}
        </svg>}
        {days.map(day => <button type="button" key={day.at} className="prompt-rail-day" style={{ top: day.top }}
          aria-label={day.label} {...dragEvents} onFocus={() => show({ day: day.at })} onBlur={() => show()}
          onPointerEnter={event => { if (event.pointerType === 'mouse') show({ day: day.at }) }}
          onPointerUp={event => {
            drag.current = undefined
            if (!dragged.current && event.pointerType !== 'mouse') show({ day: day.at }, true)
          }}><i aria-hidden="true" />{preview?.day === day.at && <span role="tooltip">{day.label}</span>}</button>)}
        {marks.map((mark, index) => {
          const height = Math.max(8, mark.height)
          const position = mark.top + (mark.height - height) / 2
          const value = () => ({ message: mark.message, reply: replyPreview(mark.message) })
          return <button key={mark.message.id} type="button" className="prompt-rail-mark"
            aria-label={`${mark.watched ? '已关注，' : ''}${mark.readOnly ? '未修改文件（自动），' : ''}${shortText(mark.prompt, 200)}`}
            aria-current={index === current ? 'true' : undefined} data-watched={mark.watched || undefined}
            data-auto-read-only={mark.readOnly || undefined}
            data-preview={hovered === mark || undefined} style={{ top: position, height }} {...dragEvents}
            onPointerEnter={event => { if (event.pointerType === 'mouse') show(value()) }}
            onFocus={() => show(value())} onBlur={() => show()}
            onPointerUp={event => {
              drag.current = undefined
              if (!dragged.current && event.pointerType !== 'mouse') show(value(), true)
            }}
            onClick={event => {
              if (dragged.current && event.detail) { dragged.current = false; return }
              jump(mark.message, true)
            }}><i style={{ height: mark.height }} aria-hidden="true" /></button>
        })}
        {branchNodes.map(node => <button key={node.branch.key} type="button" className="prompt-rail-branch"
          data-draft={node.branch.provisional || undefined} data-missing={node.missing || undefined}
          aria-label={`${node.branch.label}${node.branch.provisional ? '（草稿）' : ''}`}
          style={{ left: laneX(node.lane) - 6, top: node.nodeTop - 6 }}
          onPointerEnter={event => { if (event.pointerType === 'mouse') show({ branch: node }) }}
          onFocus={() => show({ branch: node })} onBlur={() => show()}
          onClick={() => { show(); node.branch.open() }}>
          <i aria-hidden="true" />
        </button>)}
        {hovered && !hoveredBranch && <div className="prompt-rail-preview" role="tooltip"
          style={{ top: Math.min(box.height - 48, Math.max(48, hovered.top + hovered.height / 2)) }}>
          <div>{hovered.at > 0 && <time>{formatStamp(hovered.at)}</time>}
            {hovered.watched && <span className="prompt-rail-watched">已关注</span>}
            {hovered.readOnly && <span className="prompt-rail-auto-read">未修改文件（自动）</span>}
            {shortText(hovered.prompt, 200)}</div>
          {preview?.reply && <p>{preview.reply}</p>}
        </div>}
        {hoveredBranch && <div className="prompt-rail-preview prompt-rail-branch-preview" role="tooltip"
          style={{ top: Math.min(box.height - 48, Math.max(48, hoveredBranch.nodeTop)) }}>
          <div>{hoveredBranch.branch.provisional ? '新分支 · 尚未发送' : hoveredBranch.branch.label}</div>
          <p>{hoveredBranch.missing ? '分支点在更早的对话中；' : ''}{hoveredBranch.branch.status || ''}
            {hoveredBranch.branch.status ? ' · ' : ''}点击打开分支</p>
        </div>}
      </nav>, document.body)}
  </>
}
