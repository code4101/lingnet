import { Check, Eye, EyeOff, FolderPlus, Pencil, Settings2, Trash2, Users } from 'lucide-react'
import { MessageActionMenu, type MessageMenuTarget } from './MessageActionMenu.tsx'

type Popup = { target: MessageMenuTarget; close(): void }
type Select = (action: () => void) => void

/** 侧栏空白处的右键菜单统一放置分组配置、视图选项和低频身份切换，标题栏只留分类标签。 */
export function SidebarBackgroundMenu({ target, close, create, showFolders, switchIdentity, todayOnly, setTodayOnly }: Popup & {
  create?: () => void; showFolders?: () => void; switchIdentity?: () => void
  todayOnly: boolean; setTodayOnly(on: boolean): void
}) {
  return <MessageActionMenu target={target} close={close} label="会话侧栏菜单">{invoke => <>
    {create && <button type="button" role="menuitem" onClick={() => invoke(create)}><FolderPlus size={15} />新建分组</button>}
    {showFolders && <button type="button" role="menuitem" onClick={() => invoke(showFolders)}><Eye size={15} />显示分组…</button>}
    <button type="button" role="menuitemcheckbox" aria-checked={todayOnly} onClick={() => invoke(() => setTodayOnly(!todayOnly))}>
      <span className="sidebar-menu-check">{todayOnly && <Check size={14} />}</span>仅看当天会话
    </button>
    {switchIdentity && <button type="button" role="menuitem" className="menu-divided" onClick={() => invoke(switchIdentity)}>
      <Users size={15} />切换身份…</button>}
  </>}</MessageActionMenu>
}

/** 自动与归档是低频视图，收进标题栏的更多菜单，选中后菜单按钮直接显示当前视图名。 */
export function SidebarViewMenu({ target, close, view, choose }: Popup & {
  view?: 'automatic' | 'archive'; choose(value: 'automatic' | 'archive'): void
}) {
  const option = (label: string, value: 'automatic' | 'archive', invoke: Select) =>
    <button type="button" role="menuitemradio" aria-checked={view === value} onClick={() => invoke(() => choose(value))}>
      <span className="sidebar-menu-check">{view === value && <Check size={14} />}</span>{label}
    </button>
  return <MessageActionMenu target={target} close={close} label="更多会话分类">{invoke => <>
    {option('自动', 'automatic', invoke)}
    {option('归档', 'archive', invoke)}
  </>}</MessageActionMenu>
}

/** 会话栏的低频配置入口收在“会话”标题右键菜单，避免底部常驻按钮占位。 */
export function SidebarHeaderMenu({ target, close, settings }: Popup & { settings(): void }) {
  return <MessageActionMenu target={target} close={close} label="会话栏菜单">{invoke => <>
    <button type="button" role="menuitem" onClick={() => invoke(settings)}><Settings2 size={15} />配置</button>
  </>}</MessageActionMenu>
}

export function SidebarFolderMenu({ target, close, manage, hide, settings, remove }: Popup & {
  manage: boolean; hide(): void; settings(): void; remove(): void
}) {
  return <MessageActionMenu target={target} close={close} label="分组菜单">{invoke => <>
    <button type="button" role="menuitem" onClick={() => invoke(hide)}><EyeOff size={15} />隐藏分组</button>
    {manage && <button type="button" role="menuitem" title="组内会话移入归档" onClick={() => invoke(remove)}><Trash2 size={15} />删除分组</button>}
    {manage && <button type="button" role="menuitem" className="menu-divided" onClick={() => invoke(settings)}>
      <Settings2 size={15} />设置</button>}
  </>}</MessageActionMenu>
}

export function SidebarDraftMenu({ target, close, pending, remove, rename }: Popup & { pending: boolean; remove(): void; rename?: () => void }) {
  return <MessageActionMenu target={target} close={close} label="草稿菜单">{invoke => <>
    <button type="button" role="menuitem" disabled={pending} onClick={() => invoke(remove)}><Trash2 size={15} />删除草稿</button>
    {rename && <button type="button" role="menuitem" className="touch-placement" onClick={() => invoke(rename)}><Pencil size={15} />重命名</button>}
  </>}</MessageActionMenu>
}
