import type { ReactNode, RefObject } from 'react'
import { Eye, MoreHorizontal, X } from 'lucide-react'
import type { Viewer } from './domain.ts'
import type { createLongPress } from './long-press.ts'
import type { SessionCategory } from './sidebar-preferences.ts'

export interface SessionSidebarProps {
  loaded: boolean
  category: SessionCategory
  terminalGroups: readonly { name: string }[]
  /** 分类页签放不下时显示的当前分类名。 */
  hiddenCategory?: string
  categoryMenuOpen: boolean
  compact: boolean
  /** 实时连接已断开一段时间；短暂重连不展示。 */
  offline?: boolean
  /** 身份预览中的实际查看者。 */
  viewer?: Viewer
  /** 活动条采样使用的滚动容器。 */
  scrollRef: RefObject<HTMLElement | null>
  press: ReturnType<typeof createLongPress>
  onCategory(category: SessionCategory): void
  onCategoryMenu(trigger: HTMLElement, point: { x: number; y: number }): void
  onClose(): void
  onOpenIdentity(): void
  onExitIdentity(): void
  onBackgroundMenu(trigger: HTMLElement, point: { x: number; y: number }): void
  onHeaderMenu?: (trigger: HTMLElement, point: { x: number; y: number }) => void
  /** 分类视图：归档、分组、置顶与空状态。 */
  children: ReactNode
}

/** 会话侧栏外壳：分类页签、身份条、滚动容器与底部入口；各分类视图由工作区装配。 */
export function SessionSidebar({ loaded, category, terminalGroups, hiddenCategory, categoryMenuOpen, compact,
  offline, viewer, scrollRef, press, onCategory, onCategoryMenu, onClose, onOpenIdentity, onExitIdentity,
  onBackgroundMenu, onHeaderMenu, children }: SessionSidebarProps) {
  return <aside ref={scrollRef} className="sidebar" aria-label="会话列表">
    <div className="side-head" onTouchStart={event => press.touchStart(event.nativeEvent)}
      onTouchMove={event => press.touchMove(event.nativeEvent)} onTouchEnd={press.cancel} onTouchCancel={press.cancel}
      onContextMenuCapture={event => { if (event.nativeEvent.isTrusted) press.cancel() }} onClickCapture={press.click}
      onContextMenu={event => {
        if (!onHeaderMenu || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('button, a')) return
        event.preventDefault()
        onHeaderMenu(event.currentTarget, { x: event.clientX, y: event.clientY })
      }}><div className="side-title"><strong>会话</strong>
        {offline && <span className="connection" role="status" title="实时连接已断开，正在自动重连">
          <i />离线</span>}
    </div><nav className="toggle session-categories" aria-label="会话分类">
      <button className={category === 'pinned' ? 'chosen' : ''} aria-pressed={category === 'pinned'} disabled={!loaded} onClick={() => onCategory('pinned')}>置顶</button>
      <button className={category === 'current' ? 'chosen' : ''} aria-pressed={category === 'current'} disabled={!loaded} onClick={() => onCategory('current')}>分组</button>
      {!!terminalGroups.length && <button className={category === 'terminal' ? 'chosen' : ''} aria-pressed={category === 'terminal'}
        onClick={() => onCategory('terminal')}>{terminalGroups.length === 1 ? terminalGroups[0].name : '终端'}</button>}
      <button type="button" className={(hiddenCategory ? 'view-more chosen' : 'icon view-more')} disabled={!loaded}
        aria-label={hiddenCategory ? `更多会话分类，当前${hiddenCategory}` : '更多会话分类'}
        aria-haspopup="menu" aria-expanded={categoryMenuOpen}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          onCategoryMenu(event.currentTarget, { x: rect.left, y: rect.bottom + 2 })
        }}>{hiddenCategory ?? <MoreHorizontal size={16} aria-hidden="true" />}</button>
    </nav>{compact && <button type="button" className="icon" aria-label="关闭工具" onClick={onClose}><X size={16} /></button>}</div>
    {viewer?.actual && <div className="identity-chip">
      <button type="button" className="identity-chip-open" onClick={onOpenIdentity}>
        <Eye size={13} aria-hidden="true" /> <span>以 {viewer.name} 查看</span>
      </button>
      <button type="button" className="identity-chip-exit" aria-label="退出身份预览" title="退出身份预览"
        onClick={onExitIdentity}><X size={13} /></button>
    </div>}
    <div className="group-scroll" tabIndex={-1} onTouchStart={event => press.touchStart(event.nativeEvent)}
      onTouchMove={event => press.touchMove(event.nativeEvent)} onTouchEnd={press.cancel} onTouchCancel={press.cancel}
      onContextMenuCapture={event => { if (event.nativeEvent.isTrusted) press.cancel() }} onClickCapture={press.click}
      onDoubleClickCapture={press.doubleClick}
      onContextMenu={event => {
        if (event.defaultPrevented || category !== 'current' ||
          !(event.target instanceof Element) || event.target.closest('.session-row, .group-head, input, button, a')) return
        event.preventDefault()
        onBackgroundMenu(event.currentTarget, { x: event.clientX, y: event.clientY })
      }}>
      {children}
    </div>
  </aside>
}
