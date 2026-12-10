import type { ReactNode } from 'react'
import type { AgentActivity } from './agents.ts'
import { Agents } from './Agents.tsx'
import { keyOf, type Conversation, type HistoryCursor, type HistoryPage, type Session, type SessionRef } from './domain.ts'
import { terminalComposerScope } from './local-drafts.ts'
import { overlayPanels } from './panel-contributions.ts'
import { GoalPanel } from './GoalPanel.tsx'
import { HostedResourcePane, type ResourceTool } from './HostedResourcePane.tsx'
import { SessionBoard } from './SessionBoard.tsx'
import { SessionContext } from './SessionContext.tsx'
import { SessionDocuments } from './SessionDocuments.tsx'
import { SessionExcerpts, SessionMemos, type NotesProps } from './SessionNotes.tsx'
import { SessionLoops, type TriggerOpen } from './SessionLoops.tsx'
import { SideQuestions } from './SideQuestions.tsx'
import { hostedResourceToolIds, type SessionTool } from './session-tools.ts'
import { TerminalScreen, type useTerminalScreen } from './TerminalScreen.tsx'
import { ToolPanel, UnavailableTool } from './tool-panel.tsx'

/** 面板装配所需的工作区状态；工具自己的可用条件留在各自条目里判断。 */
export interface SessionPanelContext {
  dock: { isOpen(tool: SessionTool): boolean; close(tool: SessionTool): void }
  owner?: string
  /** 当前展示的会话；切换期间可能暂时缺省。 */
  conversation?: Conversation
  /** 工具区对应的会话行（可能来自总览，比 conversation 更早可用）。 */
  session?: SessionRef
  /** 会话行是终端只读记录。 */
  terminal: boolean
  /** 会话可写（草稿/权限允许）。 */
  writable: boolean
  /** 当前工作区作用域，用于面板随会话/所有者重挂载。 */
  scopeKey: string
  /** 宿主同时提供画板等共享能力。 */
  hosted: boolean
  /** 当前会话的子代理记录。 */
  agentRows?: AgentActivity[]
  /** 宿主为会话提供文档能力；根目录为空时文档面板不可用。 */
  documents: boolean
  documentRoots?: string[]
  documentWritable: boolean
  /** 会话固定工作目录，供文档面板选根。 */
  pinnedCwd?: string
  /** 右侧文档目录当前是否有详情页。 */
  viewingDocument: boolean
  /** 文档目录内容；没有文档能力但有详情页时作为退回面板。 */
  outline?: ReactNode
  /** 终端屏幕会话与显示状态。 */
  terminalSession?: Session
  terminalDisplay: ReturnType<typeof useTerminalScreen>
  /** 宿主资源面板的会话与文档落位；宿主不提供时三个资源工具都不装配。 */
  resources?: {
    session: Parameters<typeof HostedResourcePane>[0]['session']
    compact: boolean
    active?: ResourceTool
    detail: HTMLElement | null
    outline: HTMLElement | null
    register(tool: ResourceTool, handler?: () => boolean): void
    focus(tool: ResourceTool): void
  }
  /** 会话上下文面板的更早历史分页。 */
  earlier?: HistoryPage<HistoryCursor>
  /** 会话级写操作统一入口：成功后刷新当前会话，失败返回 false。 */
  mutate(operation: () => Promise<unknown>): Promise<boolean>
  /** 打开循环规则编辑器；不可写时装配表不提供该入口。 */
  openTrigger(request: TriggerOpen): void
  /** 当前会话是否支持旁问；不支持的会话显示占位。 */
  sideAvailable: boolean
  /** 旁问使用的会话；切换期间或不可用时缺省。 */
  sideSession?: SessionRef
  /** 当前可读写的会话备忘数据；没有选中可写会话时缺省。 */
  notes?: Omit<NotesProps, 'close'>
  /** 摘录跳到原消息：由工作区负责定位并收起移动端面板。 */
  jumpExcerpt(id: string): void
}

/** 一个工具面板的装配规则：给定工作区状态，返回面板内容或不可用提示。 */
export type SessionPanel = (context: SessionPanelContext) => ReactNode

const closeTool = (dock: SessionPanelContext['dock'], tool: SessionTool) => () => dock.close(tool)

/**
 * 工具面板的装配表。工作台仍以 `panels` 映射为公共接口，
 * 这里只按工具把「何时可用、渲染什么」从工作区里分出来，便于后续逐组迁移。
 */
const sessionToolPanels: Partial<Record<SessionTool, SessionPanel>> = {
  goal: ({ dock, owner, conversation, writable }) => conversation?.goalAvailable &&
    <GoalPanel key={keyOf(conversation.session) + owner} session={conversation.session} open={dock.isOpen('goal')}
      writable={writable} running={!!conversation.turn} close={closeTool(dock, 'goal')} />,
  'session-context': ({ dock, conversation, earlier }) => conversation
    ? <SessionContext conversation={conversation} earlier={earlier} open={dock.isOpen('session-context')}
      close={closeTool(dock, 'session-context')} />
    : <UnavailableTool tool="session-context" reason="选择会话后查看上下文。" close={closeTool(dock, 'session-context')} />,
  'session-loops': ({ dock, owner, conversation, writable, mutate, openTrigger }) => conversation?.triggers
    ? <SessionLoops key={keyOf(conversation.session) + owner} target={conversation.session} rules={conversation.triggers}
      writable={writable} mutate={mutate} close={closeTool(dock, 'session-loops')}
      advanced={writable ? openTrigger : undefined} />
    : <UnavailableTool tool="session-loops" reason={conversation ? '当前会话不支持循环任务。' : '选择会话后管理循环任务。'}
      close={closeTool(dock, 'session-loops')} />,
  'session-agents': ({ dock, session, terminal, conversation, scopeKey, agentRows }) =>
    session && !terminal && conversation
      ? <Agents key={scopeKey} rows={agentRows} close={closeTool(dock, 'session-agents')} />
      : <UnavailableTool tool="session-agents" reason="选择支持子代理的会话。" close={closeTool(dock, 'session-agents')} />,
  'md-outline': ({ dock, owner, session, terminal, documents, documentRoots, documentWritable, pinnedCwd,
    viewingDocument, outline }) => documents && documentRoots?.length
    ? session && !terminal
      ? <SessionDocuments key={keyOf(session) + (owner ?? '')} target={session} roots={documentRoots} cwd={pinnedCwd}
        writable={documentWritable} open={dock.isOpen('md-outline')} close={closeTool(dock, 'md-outline')}
        title={viewingDocument ? '文档目录' : undefined} outline={outline} />
      : <UnavailableTool tool="md-outline" reason={session ? '当前会话没有可用的文件目录。' : '选择会话后查看文件。'}
        close={closeTool(dock, 'md-outline')} />
    : viewingDocument ? <ToolPanel title="文档目录" close={closeTool(dock, 'md-outline')}>{outline}</ToolPanel> : undefined,
  'terminal-screen': ({ dock, owner, terminalSession, terminalDisplay }) => terminalSession &&
    <TerminalScreen key={terminalComposerScope(terminalSession, owner)} session={terminalSession} owner={owner}
      open={dock.isOpen('terminal-screen')} display={terminalDisplay} close={closeTool(dock, 'terminal-screen')} />,
  board: ({ dock, owner, session, terminal, writable, hosted }) => session && !terminal
    ? <SessionBoard key={keyOf(session) + (owner ?? '')} session={session} writable={writable} hosted={hosted}
      open={dock.isOpen('board')} close={closeTool(dock, 'board')} />
    : <UnavailableTool tool="board" reason={session ? '当前会话是终端只读会话。' : '选择会话后使用画板。'}
      close={closeTool(dock, 'board')} />,
  btw: ({ dock, owner, sideAvailable, sideSession }) => <>
    <SideQuestions key={owner ?? ''} owner={owner} open={dock.isOpen('btw')} session={sideSession}
      close={closeTool(dock, 'btw')} />
    {!sideAvailable && <UnavailableTool tool="btw" reason="选择支持旁问的会话。" close={closeTool(dock, 'btw')} />}
  </>,
  'session-memos': ({ dock, owner, notes }) => notes
    ? <SessionMemos key={JSON.stringify([owner, keyOf(notes.data.session)])} {...notes}
      close={closeTool(dock, 'session-memos')} />
    : <UnavailableTool tool="session-memos" reason="选择会话后查看备忘。" close={closeTool(dock, 'session-memos')} />,
  'session-excerpts': ({ dock, owner, notes, jumpExcerpt }) => notes
    ? <SessionExcerpts key={JSON.stringify([owner, keyOf(notes.data.session)])} {...notes}
      close={closeTool(dock, 'session-excerpts')} onJump={jumpExcerpt} />
    : <UnavailableTool tool="session-excerpts" reason="选择会话后查看会话摘录。" close={closeTool(dock, 'session-excerpts')} />,
}

/** 三个宿主资源工具共用同一面板，工具身份来自资源目录。 */
const resourcePanels = Object.fromEntries(hostedResourceToolIds.map(tool => [tool, (context: SessionPanelContext) => {
  const resources = context.resources
  return resources && <HostedResourcePane key={context.scopeKey} tool={tool} session={resources.session}
    compact={resources.compact} visible={context.dock.isOpen(tool)} active={resources.active === tool}
    detailTarget={resources.detail} outlineTarget={resources.outline} register={resources.register}
    focus={() => resources.focus(tool)} close={closeTool(context.dock, tool)} />
}])) as Partial<Record<SessionTool, SessionPanel>>

export const sessionPanelContributions: Partial<Record<SessionTool, SessionPanel>> = {
  ...sessionToolPanels,
  ...resourcePanels,
}

/** 已迁移到装配表的工具面板，按当前工作区状态生成；不可用的工具不产生条目。 */
export function sessionPanels(context: SessionPanelContext) {
  const generated: Partial<Record<SessionTool, ReactNode>> = {}
  for (const [tool, panel] of Object.entries(sessionPanelContributions)) {
    generated[tool as SessionTool] = panel(context)
  }
  return overlayPanels({}, generated)
}
