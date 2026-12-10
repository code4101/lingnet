import { BookOpen, Bookmark, Bot, FileText, Flag, Info, Library, ListTodo, MessagesSquare, PanelLeft, PenTool, Repeat, ScrollText, Terminal,
  type LucideIcon } from 'lucide-react'
import type { DockSide } from './dock-layout.ts'

/** 会话工作台的工具目录。后续插件贡献沿用同一形状，由工作台统一排版。 */
export interface SessionToolDefinition {
  id: string
  title: string
  icon: LucideIcon
  position: DockSide
  open?: boolean
  /** 宿主资源面板使用的 CodeYun 资源名。 */
  resource?: 'skills' | 'instructions' | 'memory'
}

/** 内置工具保持既有 id 与默认位置；布局存储仍由 SessionWorkbench 负责。 */
export const sessionTools = {
  web: { title: '会话列表', icon: PanelLeft, position: 'left', open: true },
  'project-skills': { title: '工程技能', icon: Library, position: 'left', resource: 'skills' },
  'session-instructions': { title: '指令', icon: ScrollText, position: 'left', resource: 'instructions' },
  'session-memory': { title: '记忆', icon: BookOpen, position: 'left', resource: 'memory' },
  'session-context': { title: '会话上下文', icon: Info, position: 'right' },
  board: { title: '画板', icon: PenTool, position: 'right' },
  'session-loops': { title: '循环任务', icon: Repeat, position: 'right' },
  'session-memos': { title: '备忘', icon: ListTodo, position: 'right' },
  'session-excerpts': { title: '会话摘录', icon: Bookmark, position: 'right' },
  'session-agents': { title: '子代理', icon: Bot, position: 'right' },
  'md-outline': { title: '会话文件', icon: FileText, position: 'right' },
  btw: { title: '旁问', icon: MessagesSquare, position: 'right' },
  goal: { title: '目标', icon: Flag, position: 'right' },
  'terminal-screen': { title: '终端屏幕', icon: Terminal, position: 'right' },
} as const

export type SessionTool = keyof typeof sessionTools

export const sessionToolIds = Object.keys(sessionTools) as SessionTool[]

export const sessionToolDefinitions: readonly SessionToolDefinition[] =
  sessionToolIds.map(id => ({ id, ...sessionTools[id] }))

/** 带宿主资源绑定的工具；资源名与工具身份只在目录里声明一次。 */
export type HostedResourceTool = { [K in SessionTool]:
  (typeof sessionTools)[K] extends { readonly resource: string } ? K : never }[SessionTool]

export const hostedResourceToolIds = sessionToolIds
  .filter((id): id is HostedResourceTool => 'resource' in sessionTools[id])

export const hostedResource = (tool: HostedResourceTool) => sessionTools[tool].resource
