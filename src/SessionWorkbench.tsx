import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { bounded, dockSideLabels, dockSides, inheritMissingDockTools, isDockToolVisible, locateTool, minimumDockSizes, moveDockTool, openDockTool,
  restoreDockLayout, selectDockTool, type DockLayout, type DockSide } from './dock-layout.ts'
import { hostedResourceToolIds, sessionToolDefinitions, sessionToolIds, sessionTools, type SessionTool } from './session-tools.ts'
import './session-workbench.css'

export type { SessionTool } from './session-tools.ts'
const storageKey = 'lingnet:session-tools:v2'
const compactQuery = '(max-width: 600px)'
const dragType = 'text/x-lingnet-session-tool'
const sideRail = 38
const bottomRail = 28
type Pair = [SessionTool, SessionTool]

function loadLayout() {
  const read = (key: string) => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || 'null')
      if (saved?.version === 1 || saved?.version === 2) return saved
    } catch { /* Try the other saved layout. */ }
  }
  const current = read(storageKey), previous = read('lingnet:session-tools:v2')
  if (current && previous) return inheritMissingDockTools(restoreDockLayout(sessionToolDefinitions, current), current, previous,
    sessionToolDefinitions, hostedResourceToolIds)
  if (current || previous) return restoreDockLayout(sessionToolDefinitions, current ?? previous)
  const layout = restoreDockLayout(sessionToolDefinitions, null)
  layout.regions.right.size = 273
  return layout
}

export function useSessionDock() {
  const [layout, setLayout] = useState(loadLayout)
  const [compact, setCompact] = useState(() => matchMedia(compactQuery).matches)
  const [mobile, setMobile] = useState<SessionTool | undefined>(() =>
    matchMedia(compactQuery).matches && !location.hash.startsWith('#sessions/') ? 'web' : undefined)
  useEffect(() => {
    const query = matchMedia(compactQuery)
    const sync = () => { setCompact(query.matches); setMobile(undefined) }
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(layout)) } catch { /* May be disabled. */ }
  }, [layout])
  function change(update: (draft: DockLayout) => void) {
    setLayout(previous => {
      const draft = structuredClone(previous)
      update(draft)
      return draft
    })
  }
  const closeMobile = useCallback(() => setMobile(undefined), [])
  return {
    compact, layout, mobile: compact ? mobile : undefined, closeMobile,
    isOpen(id: SessionTool) { return compact ? mobile === id : isDockToolVisible(layout, id) },
    open(id: SessionTool, additive = false) {
      if (compact) setMobile(id)
      else change(draft => openDockTool(draft, id, !additive))
    },
    close(id: SessionTool) {
      if (compact) { setMobile(previous => previous === id ? undefined : previous); return }
      change(draft => {
        const side = locateTool(draft, id)
        if (side) draft.regions[side].active = draft.regions[side].active.filter(tool => tool !== id)
      })
    },
    toggle(id: SessionTool, additive: boolean) {
      if (compact) setMobile(previous => previous === id ? undefined : id)
      else change(draft => selectDockTool(draft, id, additive))
    },
    move(id: SessionTool, side: DockSide, before?: string) {
      change(draft => moveDockTool(draft, id, side, before))
    },
    resize(side: DockSide, size: number, max: number) {
      const min = Math.min(minimumDockSizes[side], max)
      change(draft => { draft.regions[side].size = bounded(size, minimumDockSizes[side], min, max) })
    },
    split(side: DockSide, [first, second]: Pair, ratio: number) {
      change(draft => {
        const weights = draft.regions[side].weights
        const total = (weights[first] ?? 1) + (weights[second] ?? 1)
        weights[first] = total * bounded(ratio, .5, .1, .9)
        weights[second] = total - weights[first]
      })
    },
  }
}

export function SessionWorkbench({ dock, panels, leadingActions, actions, children, documentPanel, viewingDocument, onSelectTool, outlineTitle }: {
  dock: ReturnType<typeof useSessionDock>; panels: Partial<Record<SessionTool, ReactNode>>
  /** 工作区级操作固定在左栏（会话列表一侧），会话级操作留在右栏。 */
  leadingActions?: ReactNode; actions?: ReactNode; children: ReactNode
  documentPanel?: ReactNode; viewingDocument?: boolean; onSelectTool?(tool: SessionTool): void; outlineTitle?: string
}) {
  const root = useRef<HTMLDivElement>(null)
  const mobileRail = useRef<HTMLElement>(null)
  const mobilePanel = useRef<HTMLElement>(null)
  const mobileId = useId()
  const slots = useRef<Partial<Record<DockSide | 'mobile', HTMLDivElement | null>>>({})
  const gesture = useRef<{ move(event: PointerEvent<HTMLDivElement>): void }>(undefined)
  const [size, setSize] = useState({ width: 1200, height: 800 })
  const [dragging, setDragging] = useState<SessionTool>()
  const [resizing, setResizing] = useState(false)
  const [menu, setMenu] = useState<{ id: SessionTool; x: number; y: number }>()
  const [visited, setVisited] = useState<ReadonlySet<SessionTool>>(() => new Set(['web', 'btw']))
  const enabled = (id: SessionTool) => !!panels[id]
  const regions = dockSides.map(side => {
    const region = dock.layout.regions[side]
    const available = region.tools.filter((id): id is SessionTool => enabled(id as SessionTool))
    const opened = region.visible ? available.filter(id => region.active.includes(id)) : []
    return { side, region, ids: available, opened,
      shown: !!(available.length || dragging || (side === 'right' && actions) || (side === 'left' && leadingActions)) }
  })
  const [left, right, bottom] = regions as [typeof regions[number], typeof regions[number], typeof regions[number]]
  const visible = dock.compact ? dock.mobile && enabled(dock.mobile) ? [dock.mobile] : [] : regions.flatMap(region => region.opened)
  const preferred = ({ opened, region, ids, side }: typeof left) =>
    opened.length ? region.size : dragging && !ids.length ? side === 'bottom' ? 48 : 72 : 0
  const sideSpace = Math.max(0, size.width - (Number(left.shown) + Number(right.shown)) * sideRail - 240)
  const total = preferred(left) + preferred(right)
  const scale = total ? Math.min(1, sideSpace / total) : 0
  const bottomSize = Math.max(0, Math.floor(size.height * .45 - bottomRail))
  const sideSize = (view: typeof left) => view.shown ? sideRail + preferred(view) * scale : 0
  const geometry = dock.compact ? undefined : {
    gridTemplateColumns: `${sideSize(left)}px minmax(0, 1fr) ${sideSize(right)}px`,
    gridTemplateRows: 'minmax(0, 1fr) ' + (bottom.shown ? bottomRail + Math.min(bottomSize, preferred(bottom)) : 0) + 'px',
  }

  useLayoutEffect(() => {
    const node = root.current
    if (!node) return
    const measure = () => {
      const { width, height } = node.getBoundingClientRect()
      if (width && height) setSize(old => old.width === width && old.height === height ? old : { width, height })
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(node)
    return () => watch.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (visible.some(id => !visited.has(id))) setVisited(new Set([...visited, ...visible]))
  })
  useEffect(() => {
    if (dock.mobile && !visible.length) dock.closeMobile()
  }, [dock.mobile, visible.length, dock.closeMobile])
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(undefined)
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [menu])

  const mobile = dock.compact && visible.length ? visible[0] : undefined
  const previousMobile = useRef<SessionTool>(undefined)
  useLayoutEffect(() => {
    if (mobile) mobilePanel.current?.focus({ preventScroll: true })
    else if (dock.compact && previousMobile.current) {
      mobileRail.current?.querySelector<HTMLButtonElement>(`[data-dock-button="${previousMobile.current}"]`)?.focus({ preventScroll: true })
    }
    previousMobile.current = mobile
  }, [dock.compact, mobile])

  function allowDrop(event: DragEvent) {
    if (!dragging || !event.dataTransfer.types.includes(dragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
  }
  function drop(event: DragEvent, side: DockSide, before?: SessionTool) {
    if (!dragging || event.dataTransfer.getData(dragType) !== dragging) return
    event.preventDefault()
    event.stopPropagation()
    dock.move(dragging, side, before)
    setDragging(undefined)
  }
  function otherSide(side: 'left' | 'right') { return side === 'left' ? right : left }
  function limit(side: DockSide) {
    if (side === 'bottom') return bottomSize
    const other = otherSide(side)
    return Math.max(0, sideSpace - Math.min(preferred(other), minimumDockSizes[other.side]))
  }

  function resize(side: DockSide, pixels: number, maximum: number) {
    const desired = bounded(pixels, minimumDockSizes[side], Math.min(minimumDockSizes[side], maximum), maximum)
    const other = side === 'bottom' ? 0 : preferred(otherSide(side))
    const requested = other && desired + other > sideSpace ? desired * other / (sideSpace - desired) : desired
    dock.resize(side, requested, 8192)
  }
  function beginResize(event: PointerEvent<HTMLDivElement>, side: DockSide, pair?: Pair) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const bounds = handle.parentElement!.getBoundingClientRect()
    const horizontal = side === 'bottom'
    const axis = pair ? horizontal ? 'clientX' : 'clientY' : horizontal ? 'clientY' : 'clientX'
    const origin = event[axis]
    const maximum = limit(side)
    const { weights } = dock.layout.regions[side]
    const weight = (id: SessionTool) => weights[id] ?? 1
    const active = regions.find(region => region.side === side)!.opened
    const totalWeight = active.reduce((sum, id) => sum + weight(id), 0)
    const pairWeight = pair ? weight(pair[0]) + weight(pair[1]) : 1
    const length = (horizontal ? bounds.width : bounds.height) * pairWeight / totalWeight
    const initial = pair ? weight(pair[0]) / pairWeight : horizontal ? bounds.height - bottomRail : bounds.width - sideRail
    gesture.current = { move(next) {
      const delta = next[axis] - origin
      if (pair) dock.split(side, pair, initial + delta / Math.max(1, length))
      else resize(side, initial + delta * (side === 'left' ? 1 : -1), maximum)
    } }
    handle.setPointerCapture(event.pointerId)
    setResizing(true)
  }

  function resizeEvents(side: DockSide, pair?: Pair) {
    return {
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => beginResize(event, side, pair),
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) gesture.current?.move(event)
      },
      onLostPointerCapture: () => { gesture.current = undefined; setResizing(false) },
    }
  }

  function toolButton(id: SessionTool, side?: DockSide) {
    const { title: defaultTitle, icon: Icon } = sessionTools[id]
    const title = (id === 'md-outline' && outlineTitle) || defaultTitle
    const pressed = visible.includes(id)
    const showMenu = (trigger: HTMLButtonElement, x?: number, y?: number) => {
      const rect = trigger.getBoundingClientRect()
      setMenu({ id, x: x || rect.left, y: y || rect.bottom })
    }
    return <button type="button" className="icon" key={id} data-dock-button={id} aria-label={title}
      title={side ? title + '（Ctrl＋单击添加或收起）' : title}
      aria-pressed={side ? pressed : undefined} aria-expanded={!side ? pressed : undefined}
      aria-controls={!side ? mobileId : undefined}
      onClick={event => { onSelectTool?.(id); dock.toggle(id, event.ctrlKey || event.metaKey) }}
      draggable={!!side} onDragStart={side && (event => {
        event.dataTransfer.setData(dragType, id)
        event.dataTransfer.effectAllowed = 'move'
        setDragging(id)
      })} onDragEnd={side && (() => setDragging(undefined))}
      onDragOver={side && allowDrop} onDrop={side && (event => drop(event, side, id))}
      onContextMenu={side && (event => { event.preventDefault(); showMenu(event.currentTarget, event.clientX, event.clientY) })}
      onKeyDown={side && (event => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        showMenu(event.currentTarget)
      })}>
      <Icon size={19} strokeWidth={1.65} />{(side === 'bottom' || !side) && <span>{title}</span>}
    </button>
  }

  return <div ref={root} className="workbench" data-compact={dock.compact} data-resizing={resizing} style={geometry}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (mobile && !document.querySelector('dialog[open]')) dock.closeMobile()
      setDragging(undefined)
    }}>
    {!dock.compact && regions.map(({ side, region, ids, opened, shown }) => {
      const horizontal = side === 'bottom'
      const weight = (id: string) => region.weights[id] ?? 1
      const total = opened.reduce((sum, id) => sum + weight(id), 0)
      const tracks = opened.map(id => 'minmax(0, ' + weight(id) + 'fr)').join(' ')
      let offset = 0
      return <section key={side} className="dock-region" data-side={side} hidden={!shown} aria-label={dockSideLabels[side] + '工具区'}>
        <nav className={side === 'right' ? 'conversation-toolbar dock-rail' : 'dock-rail'} aria-label={dockSideLabels[side] + '工具栏'}
          onDragOver={allowDrop} onDrop={event => drop(event, side)}>
          {side === 'left' && leadingActions}
          {side === 'right' && actions}
          {ids.map(id => toolButton(id, side))}
        </nav>
        <div className="dock-groups" ref={node => { slots.current[side] = node }} hidden={!opened.length}
          style={horizontal ? { gridTemplateColumns: tracks } : { gridTemplateRows: tracks }}>
          {opened.slice(0, -1).map((id, index) => {
            const next = opened[index + 1]!
            offset += weight(id)
            const ratio = weight(id) / (weight(id) + weight(next))
            return <div key={id} className="dock-split" role="separator" tabIndex={0}
              aria-label={'调整' + sessionTools[id].title + '与' + sessionTools[next].title + '比例'}
              aria-orientation={horizontal ? 'vertical' : 'horizontal'} aria-valuemin={10} aria-valuemax={90} aria-valuenow={Math.round(ratio * 100)}
              style={{ '--dock-offset': offset / total * 100 + '%' } as CSSProperties}
              {...resizeEvents(side, [id, next])} onDoubleClick={() => dock.split(side, [id, next], .5)} onKeyDown={event => {
                const step = { ArrowDown: .05, ArrowRight: .05, ArrowUp: -.05, ArrowLeft: -.05, Home: 0 }[event.key]
                if (step === undefined) return
                event.preventDefault()
                dock.split(side, [id, next], step ? ratio + step : .5)
              }} />
          })}
        </div>
        {!!opened.length && <div className="dock-edge" role="separator" tabIndex={0} aria-label={'调整' + dockSideLabels[side] + '区域大小'}
          aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={Math.round(horizontal ? Math.min(bottomSize, region.size) : region.size * scale)}
          aria-valuemin={Math.min(minimumDockSizes[side], limit(side))} aria-valuemax={limit(side)} {...resizeEvents(side)} onKeyDown={event => {
            const direction = side === 'left' ? 1 : -1
            const step = horizontal ? { ArrowUp: 20, ArrowDown: -20 }[event.key] : { ArrowRight: direction * 20, ArrowLeft: -direction * 20 }[event.key]
            if (step === undefined) return
            event.preventDefault()
            const actual = horizontal ? Math.min(bottomSize, region.size) : region.size * scale
            resize(side, actual + step, limit(side))
          }} />}
        {dragging && (!!opened.length || !ids.length) && <div className="dock-drop" onDragOver={allowDrop} onDrop={event => drop(event, side)}
          data-dock-drop={side}>{dockSideLabels[side]}</div>}
      </section>
    })}
    <div className="dock-main">
      {dock.compact && <nav ref={mobileRail} className="conversation-toolbar dock-mobile-rail" aria-label="工作台工具">
        {sessionToolIds.filter(enabled).map(id => toolButton(id))}{leadingActions}{actions}
      </nav>}
      <div className="dock-content" inert={!!mobile} hidden={viewingDocument}>{children}</div>
      {documentPanel}
    </div>
    {dock.compact && <div className="dock-overlay" hidden={!mobile} data-sidebar={mobile === 'web'}>
      <button className="dock-backdrop" type="button" tabIndex={-1}
        aria-label={mobile === 'web' ? '关闭会话列表' : '收起工作台工具'} onClick={dock.closeMobile} />
      <section ref={mobilePanel} id={mobileId} className="dock-overlay-panel" tabIndex={-1}
        aria-label={mobile && sessionTools[mobile].title}>
        <div className="dock-content" ref={node => { slots.current.mobile = node }} />
      </section>
    </div>}
    {sessionToolIds.filter(id => visited.has(id) || visible.includes(id)).map(id => {
      const located = regions.find(region => region.region.tools.includes(id))
      const order = located?.opened.indexOf(id) ?? -1
      const side = dock.compact ? 'mobile' : located?.side
      return <DockContent key={id} open={visible.includes(id)}
        destination={() => side ? slots.current[side] ?? null : null}
        row={side !== 'bottom' ? order + 1 : 1} column={side === 'bottom' ? order + 1 : 1}>{panels[id]}</DockContent>
    })}
    {menu && <MoveMenu {...menu} side={locateTool(dock.layout, menu.id)!} close={() => setMenu(undefined)} move={side => {
      dock.move(menu.id, side)
      setMenu(undefined)
      requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-dock-button="' + menu.id + '"]')?.focus())
    }} />}
  </div>
}

export function moveDockContent(container: HTMLElement, target: HTMLElement) {
  if (container.parentElement === target) return
  // Moving a connected element in place keeps its embedded editor live.
  const destination = target as HTMLElement & { moveBefore?: (child: Node, before: Node | null) => void }
  if (container.isConnected && target.isConnected && destination.moveBefore) destination.moveBefore(container, null)
  else target.append(container)
}

function DockContent({ open, row, column, destination, children }: {
  open: boolean; row: number; column: number; destination(): HTMLDivElement | null; children: ReactNode
}) {
  const [container] = useState(() => Object.assign(document.createElement('div'), { className: 'dock-content' }))
  useLayoutEffect(() => () => container.remove(), [container])
  useLayoutEffect(() => {
    const target = destination()
    if (target) moveDockContent(container, target)
    container.hidden = !open
    container.style.gridRow = String(Math.max(1, row))
    container.style.gridColumn = String(Math.max(1, column))
  })
  return createPortal(children, container)
}

function MoveMenu({ id, side, x, y, close, move }: {
  id: SessionTool; side: DockSide; x: number; y: number; close(): void; move(side: DockSide): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current!
    node.style.left = Math.max(4, Math.min(x, innerWidth - node.offsetWidth - 4)) + 'px'
    node.style.top = Math.max(4, Math.min(y, innerHeight - node.offsetHeight - 4)) + 'px'
    node.querySelector('button')?.focus()
  }, [x, y])
  // 右侧工具栏附近展开二级菜单会超出视口，空间不够时改向左侧展开
  useLayoutEffect(() => {
    const sub = ref.current?.querySelector<HTMLElement>('.dock-move-submenu')
    if (!sub) return
    sub.style.left = ''; sub.style.right = ''
    if (sub.getBoundingClientRect().right > innerWidth - 4) { sub.style.left = 'auto'; sub.style.right = '100%' }
  }, [expanded])
  return createPortal(<div ref={ref} className="context dock-move-menu" role="menu" aria-label={sessionTools[id].title + '工具菜单'}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close() }} onKeyDown={event => {
      if (event.key === 'Escape') {
        close()
        document.querySelector<HTMLElement>('[data-dock-button="' + id + '"]')?.focus()
      }
      if (event.key === 'ArrowLeft' && expanded) {
        event.preventDefault(); setExpanded(false); event.currentTarget.querySelector('button')?.focus(); return
      }
      if (event.key === 'ArrowRight' && !expanded) { event.preventDefault(); setExpanded(true); return }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      const buttons = [...(expanded ? event.currentTarget.querySelectorAll('.dock-move-submenu button') : event.currentTarget.querySelectorAll(':scope > button'))] as HTMLButtonElement[]
      const index = buttons.indexOf(event.target as HTMLButtonElement)
      buttons[(index + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length]?.focus()
    }} onMouseLeave={() => setExpanded(false)}>
    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={expanded}
      onMouseEnter={() => setExpanded(true)} onClick={() => setExpanded(true)}><span>移动</span><span aria-hidden="true">›</span></button>
    {expanded && <div className="dock-move-submenu" role="menu" aria-label="移动到">
      {dockSides.filter(next => next !== side).map(next => <button type="button" role="menuitem" key={next}
        onClick={() => move(next)}>{dockSideLabels[next]}</button>)}
    </div>}
  </div>, document.body)
}

