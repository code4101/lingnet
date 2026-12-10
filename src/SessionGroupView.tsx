import type { CSSProperties, DragEvent, ReactNode } from 'react'
import { ChevronDown, ChevronRight, Eye, Pencil, ShieldCheck } from 'lucide-react'
import { keyOf, type Folder, type Harness, type Session } from './domain.ts'
import { InlineName } from './InlineName.tsx'
import type { SessionDraft } from './local-drafts.ts'
import { NewSessionControl } from './NewSessionControl.tsx'
import { showOverflowTitle } from './session-display.ts'

export type SessionRowNode = { session: Session; depth: number; hasChildren: boolean }

/** 分组头拖拽：落点与排序规则仍由 catalog-drag 决定，视图只负责挂属性。 */
export interface SessionGroupDrag {
  edge?: 'before' | 'inside' | 'after'
  dragging?: boolean
  events: {
    onDragOver(event: DragEvent): void
    onDragLeave(event: DragEvent): void
    onDrop(event: DragEvent): void
  }
  begin(event: DragEvent): void
  clear(): void
}

export interface SessionGroupViewProps {
  group: Folder
  web: boolean
  label: string
  permissionLabel: string
  arrange: boolean
  manage: boolean
  collapsed: boolean
  editingGroup: boolean
  todayOnly: boolean
  count: number
  total: number
  rowId: string
  newHarness?: Harness
  available: readonly Harness[]
  savingNew: boolean
  colors?: { ink: string; background: string; accent: string }
  shown: { items: readonly SessionRowNode[]; remaining: number }
  drafts: readonly SessionDraft[]
  headDrag: SessionGroupDrag
  listDrop?: 'inside'
  listEvents: {
    onDragOver(event: DragEvent): void
    onDragLeave(event: DragEvent): void
    onDrop(event: DragEvent): void
  }
  /** 非分组分类（如旧版 Claude 分组）也要显示设置与新会话入口。 */
  showActions: boolean
  onToggleCollapsed(): void
  onStartRename(): void
  onFinishRename(name?: string): void
  onOpenMenu(trigger: HTMLElement, point?: { x: number; y: number }): void
  onRemove(): void
  onSelectHarness(ai: Harness): void
  onCreate(ai: Harness): void
  onLoadMore(): void
  renderRow(session: Session, depth: number, hasChildren: boolean): ReactNode
  renderDraft(draft: SessionDraft, depth: number): ReactNode
}

/** 侧栏中的一个分组：分组头的改名/折叠/拖拽入口；分组设置走右键菜单。 */
export function SessionGroupView({ group, web, label, permissionLabel, arrange, manage, collapsed, editingGroup,
  todayOnly, count, total, rowId, newHarness, available, savingNew, colors, shown, drafts, headDrag, listDrop,
  listEvents, showActions, onToggleCollapsed, onStartRename, onFinishRename, onOpenMenu, onRemove,
  onSelectHarness, onCreate, onLoadMore, renderRow, renderDraft }: SessionGroupViewProps) {
  const PermissionIcon = group.permission === 'read' ? Eye : group.permission === 'edit' ? Pencil : ShieldCheck
  const style = colors && { '--folder-ink': colors.ink, '--folder-bg': colors.background, '--folder-accent': colors.accent } as CSSProperties
  return <section className={`group${colors ? ' web-group' : ''}`} aria-label={label} style={style}>
    <div className="group-head" draggable={arrange && !editingGroup} data-drop={headDrag.edge}
      data-catalog-dragging={headDrag.dragging || undefined}
      onContextMenu={event => {
        if (!web || !(event.target instanceof Element) || event.target.closest('.group-actions, input')) return
        const trigger = event.currentTarget.querySelector<HTMLElement>('.group-toggle')
        if (!trigger) return
        event.preventDefault()
        onOpenMenu(trigger, { x: event.clientX, y: event.clientY })
      }}
      onDragStart={headDrag.begin} onDragEnd={headDrag.clear} {...headDrag.events}>
      {editingGroup ? <InlineName label="分组名称" name={group.name} limit={80} finish={onFinishRename} />
        : <button type="button" className="group-toggle"
          aria-label={`${label} ${collapsed ? '展开' : '折叠'}`} aria-expanded={!collapsed} aria-controls={rowId}
          aria-description={web ? permissionLabel : undefined}
          title={web ? (manage ? '拖动排序，双击改名，Delete 删除分组' : '只有分组管理员可以修改') : undefined}
          onClick={onToggleCollapsed}
          onDoubleClick={() => { if (manage && web) onStartRename() }}
          onKeyDown={event => {
            if (!web || event.nativeEvent.isComposing) return
            if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
              event.preventDefault()
              onOpenMenu(event.currentTarget)
            } else if (manage && event.key === 'F2') {
              event.preventDefault()
              onStartRename()
            } else if (manage && event.key === 'Delete') {
              event.preventDefault()
              onRemove()
            }
          }}>
          {web ? <PermissionIcon size={14} className="group-permission" aria-hidden="true" /> :
            collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span className="group-name" onMouseEnter={event => showOverflowTitle(event.currentTarget)}>{label}</span>
          <small>{todayOnly ? `${count}/${total}` : count}</small>
        </button>}
      {showActions && <div className="group-actions">
        <NewSessionControl group={group.name} choice={newHarness} available={available} saving={savingNew}
          select={onSelectHarness} create={onCreate} />
      </div>}
    </div>
    <div id={rowId} className="group-list" hidden={collapsed} data-drop={listDrop} {...listEvents}>
      {shown.items.map(({ session, depth, hasChildren }) => {
        const id = keyOf(session)
        const children = drafts.filter(draft => draft.parent && keyOf(draft.parent) === id)
        return <div key={id}>
          {renderRow(session, depth, hasChildren)}
          {children.map(draft => renderDraft(draft, depth + 1))}
        </div>
      })}
      {drafts.filter(draft => !draft.parent).map(draft => renderDraft(draft, 0))}
      {shown.remaining > 0 && <button type="button" className="folder-more" onClick={onLoadMore}>加载更多…（还有 {shown.remaining} 个）</button>}
    </div>
  </section>
}
