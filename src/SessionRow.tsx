import type { CSSProperties, DragEvent } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { sessionNameLimit, type ActivitySpan, type Session, type SessionOutput } from './domain.ts'
import { InlineName } from './InlineName.tsx'
import { activitySegments } from './sidebar-activity.ts'
import { showOverflowTitle } from './session-display.ts'
import { SessionListState } from './SessionListState.tsx'

/** 拖拽只由侧栏装配：行负责挂载属性，落点与排序规则留在 catalog-drag。 */
export interface SessionRowDrag {
  drop?: 'before' | 'inside' | 'after'
  dragging?: boolean
  handlers: {
    onDragOver(event: DragEvent): void
    onDragLeave(event: DragEvent): void
    onDrop(event: DragEvent): void
  }
  begin(event: DragEvent): void
  clear(): void
}

export interface SessionRowProps {
  session: Session
  depth: number
  hasChildren: boolean
  folded: boolean
  selected: boolean
  /** 分组可写且会话不是终端只读记录。 */
  editable: boolean
  /** 正在行内改名。 */
  renaming: boolean
  movable: boolean
  axis?: { from: number; to: number }
  spans?: readonly ActivitySpan[]
  /** 活动条按回合显示且会话正在运行时，末尾一段跟随刷新。 */
  running: boolean
  spinTokens: number
  output?: SessionOutput
  /** 悬停标题时补充的目录信息。 */
  titleDetail?: string
  href: string
  drag?: SessionRowDrag
  toggleFold(): void
  startRename(): void
  rename(name?: string): void
  openMenu(trigger: HTMLElement, point?: { x: number; y: number }): void
  choose(): void
  prefetch(): void
  archive(): void
}

/** 侧栏里的一行会话：树形缩进、行内改名与拖拽排序；置顶等操作走右键菜单。 */
export function SessionRow({ session, depth, hasChildren, folded, selected, editable, renaming, movable,
  axis, spans, running, spinTokens, output, titleDetail, href, drag, toggleFold, startRename, rename, openMenu,
  choose, prefetch, archive }: SessionRowProps) {
  return <div className={`session-row ${selected ? 'selected' : ''}`} data-harness={session.ai}
    style={{ '--branch-indent': `${Math.min(depth, 8) * 12}px` } as CSSProperties}
    draggable={movable && !renaming}
    data-drop={drag?.drop}
    data-catalog-dragging={drag?.dragging || undefined}
    {...(drag?.handlers ?? {})}
    onDragStart={drag?.begin}
    onDragEnd={drag?.clear}>
    {hasChildren ? <button className="icon branch" aria-label={folded ? '展开子会话' : '折叠子会话'} onClick={toggleFold}>
      {folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button> : <span className="branch-spacer" />}
    {renaming ? <div className="session-link"><InlineName label="会话名称" name={session.name} limit={sessionNameLimit}
      finish={rename} /></div>
      : <a className="session-link" draggable={false} href={href} aria-current={selected ? 'page' : undefined}
        onPointerEnter={prefetch} onPointerDown={prefetch}
        onContextMenu={event => {
          event.preventDefault()
          openMenu(event.currentTarget, { x: event.clientX, y: event.clientY })
        }}
        onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault(); choose()
        }} onDoubleClick={event => {
          if (!editable) return
          event.preventDefault(); startRename()
        }} onKeyDown={event => {
          if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
            event.preventDefault()
            openMenu(event.currentTarget)
            return
          }
          if (!editable || event.nativeEvent.isComposing) return
          if (event.key === 'F2') { event.preventDefault(); startRename() }
          if (event.key === 'Delete' && !session.renewing) { event.preventDefault(); archive() }
        }} onFocus={event => {
          prefetch()
          const name = event.currentTarget.querySelector<HTMLElement>('.session-name')
          if (name) showOverflowTitle(name, titleDetail)
        }}><span className="session-name" onMouseEnter={event => showOverflowTitle(event.currentTarget, titleDetail)}>{session.name}</span>
      <SessionListState session={session} spinTokens={spinTokens} output={output} />
      {axis && !!spans?.length && <span className="session-timeline" aria-hidden="true">
        {activitySegments(spans, axis, running).map((segment, index) => <i key={index} style={segment} />)}
      </span>}
    </a>}
  </div>
}
