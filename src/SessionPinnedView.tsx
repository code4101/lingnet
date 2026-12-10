import { Fragment, type DragEvent, type ReactNode } from 'react'
import { keyOf, type Folder, type Session } from './domain.ts'
import type { SessionRowNode } from './SessionGroupView.tsx'

export interface SessionPinnedViewProps {
  /** 置顶会话数量；为 0 时显示空状态。 */
  count: number
  rows: readonly SessionRowNode[]
  groups: readonly Folder[]
  listEvents: {
    onDragOver(event: DragEvent): void
    onDragLeave(event: DragEvent): void
    onDrop(event: DragEvent): void
  }
  renderRow(session: Session, group: Folder, depth: number, hasChildren: boolean): ReactNode
}

/** 置顶视图：跨分组按手动顺序平铺置顶会话，只调整置顶顺序，不改分组与层级。 */
export function SessionPinnedView({ count, rows, groups, listEvents, renderRow }: SessionPinnedViewProps) {
  return <section className="group pinned-view" aria-label="置顶会话">
    <div className="group-head"><span className="group-name">置顶</span><small>{count}</small></div>
    <div className="group-list" {...listEvents}>
      {rows.map(({ session, depth, hasChildren }) => {
        const group = groups.find(item => item.id === session.folder)
        return group ? <Fragment key={keyOf(session)}>
          {renderRow(session, group, depth, hasChildren)}</Fragment> : null
      })}
      {!count && <p className="aside-empty">暂无置顶会话</p>}
    </div>
  </section>
}
