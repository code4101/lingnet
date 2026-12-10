import type { ComponentProps, ReactNode } from 'react'
import { X } from 'lucide-react'
import { sessionTools, type SessionTool } from './session-tools.ts'

/** 工具面板的统一外壳：标题、可选操作与关闭按钮，标题以工具目录为准。 */
export function ToolPanel({ title, label, close, closeLabel, hidden, children, className = 'tools', headerClassName,
  action, bodyClassName, ...asideProps }: {
  /** 可见标题，可带活动数等附加内容。 */
  title: ReactNode
  /** 无文字标题时供读屏使用的名称；文字标题默认直接取 title。 */
  label?: string
  /** 关闭动作；自定义头部操作组自带关闭按钮时省略。 */
  close?: () => void
  /** 关闭按钮的读屏名称，默认「关闭面板」。 */
  closeLabel?: string
  children: ReactNode; className?: string; headerClassName?: string
  action?: ReactNode; bodyClassName?: string; hidden?: boolean
} & Omit<ComponentProps<'aside'>, 'className' | 'children' | 'aria-label' | 'hidden' | 'title'>) {
  return <aside {...asideProps} className={className} hidden={hidden}
    aria-label={label ?? (typeof title === 'string' ? title : undefined)}>
    <header className={headerClassName}><strong>{title}</strong>{action}
      {close && <ToolCloseButton close={close} label={closeLabel} />}
    </header>
    {bodyClassName ? <div className={bodyClassName}>{children}</div> : children}
  </aside>
}

/** 面板头部的关闭按钮；与「新建」等操作同组时由面板自行摆放。 */
export function ToolCloseButton({ close, label = '关闭面板' }: { close(): void; label?: string }) {
  return <button type="button" className="icon" aria-label={label} onClick={close}><X size={16} /></button>
}

/** 会话不支持某工具时显示的占位面板；标题与工具 id 保持同一来源。 */
export function UnavailableTool({ tool, reason, close }: { tool: SessionTool; reason: string; close(): void }) {
  return <ToolPanel title={sessionTools[tool].title} headerClassName="cards-header" close={close}>
    <p className="aside-empty">{reason}</p>
  </ToolPanel>
}
