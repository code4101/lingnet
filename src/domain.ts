import type { AgentActivity } from './agents.ts'
import type { TerminalState } from './terminal-choice.ts'

export const harnesses = ['codex', 'claude-code', 'dsh'] as const
export type Harness = typeof harnesses[number]
export interface ModelEfforts { efforts: string[]; defaultEffort?: string }
export interface RuntimeModels { models: string[]; defaultModel?: string; efforts?: string[]; modelEfforts?: Record<string, ModelEfforts> }
export const codexSandboxes = ['read-only', 'workspace-write'] as const
export type CodexSandbox = typeof codexSandboxes[number]
export type ContinuationPermission = 'read-only' | 'runner-default'
/** 供应渠道的实时计价档位；目前用于 DeepSeek 官方与 OpenCode Go 的忙闲时。 */
export type ChannelAvailability = { phase: 'peak' | 'offpeak'; phase_label: string; phase_title: string }
export interface RuntimeSupplier { id: string | null; label: string; catalog: RuntimeModels; unavailable?: boolean; quotaAvailable?: boolean; availability?: ChannelAvailability }
export interface WorkingDirectories { default: string; choices: string[]; browseRoots?: string[] }
export interface DirectoryEntry { path: string; name: string }
export interface DirectoryPage {
  path: string; parent: string | null; breadcrumbs: DirectoryEntry[]; directories: DirectoryEntry[]; truncated: boolean
}
export type SessionDocumentKind = 'directory' | 'file'
export interface SessionDocument extends DirectoryEntry { kind: SessionDocumentKind }
export interface DocumentDirectoryPage extends DirectoryPage { files: DirectoryEntry[] }
/** 会话画板：Markdown 内容保存在会话工作目录，configured 表示此前是否显式启用过。 */
export interface SessionBoardState {
  configured: boolean
  enabled: boolean
  path: string
  file: string
  content: string
  revision: string
}
export interface SessionBoardSave {
  conflict: boolean
  revision: string
  path: string
  file: string
  content?: string
}
export const harnessLabel: Record<Harness, string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', dsh: 'DSH',
}
export type SessionRef = { ai: Harness; id: string }
export type WorkspaceEvent = { type: 'ready' } | { type: 'catalog' } | ({ target: SessionRef } & (
  { type: 'refresh' | 'activity' } | { type: 'delta'; turnId: string; offset: number; text: string; at?: number }
  | { type: 'thinking'; turnId: string; text: string; at?: number }
))
export const folderRoles = ['manage', 'edit', 'read'] as const
export type FolderRole = typeof folderRoles[number]
export type FolderGrants = Record<FolderRole, string[]>
export interface Viewer {
  id: string
  name: string
  superuser: boolean
  /** 身份预览：上面三项是被预览的身份，actual 保留真实登录者。 */
  actual?: { id: string; name: string; superuser: boolean }
}
export type ActivityKind = 'turn' | 'model'
export type ActivitySpan = [start: number, end: number]
export type SidebarActivity = Record<string, ActivitySpan[]>
export type SessionOutput = { agents: number; outputRate: number }
export type SidebarOutput = Record<string, SessionOutput>
export type FolderSort = 'created-asc' | 'created-desc' | 'updated-asc' | 'updated-desc'
export interface SessionPlacement {
  sourceFolder: string
  folder: string
  parent: SessionRef | null
  relative: SessionRef | null
  after: boolean
}
export type Session = SessionRef & {
  name: string
  folder: string
  parent: SessionRef | null
  /** 从父会话的哪条消息分支；没有此项的父子会话只是普通层级。 */
  branchMessage?: string
  cwd?: string
  model?: string
  supplier?: string
  effort?: string
  legacyPermissionMode?: string
  updatedAt: number
  status: 'idle' | 'busy'
  sidebarState?: { waiting?: true; unread?: number; unseen?: true; failed?: true; closed?: true; agents?: number; outputRate?: number }
  unreadReplyId?: string
  liveTerminal?: 'iterm2' | 'automatic'
  terminalInput?: boolean
  terminalState?: TerminalState
  renewing?: true
  archived: boolean
  /** 置顶只是独立视图里的收集标记，会话本身仍由所属分组管理。 */
  pinned?: boolean
  /** 置顶视图自己的顺序，和分组内位置相互独立。 */
  pinnedRank?: number
  memoCount: number
  queueCount: number
  /** Native queue rows still outstanding, including failed and uncertain deliveries. */
  queueDepth?: number
}
export type SessionRenewal = { id: string } & (
  { state: 'pending' } | { state: 'completed'; session: SessionRef } | { state: 'failed'; error: string }
)
export interface TerminalDeliveryState { id: string; state: 'sending' | 'uncertain' }
export type TerminalModelControl = Partial<Record<'permission_mode' | 'model' | 'effort' | 'cwd' | 'resource', string>>
export type TerminalQueuePlacement = { anchor: string; side: 'before' | 'after' }

export interface TerminalQueueItem {
  id: string
  text: string
  images?: string[]
  imageDigests?: string[]
  editToken?: string
  editRevision?: string
  state: 'pending' | 'sending' | 'confirming' | 'uncertain'
  retryAt?: number
  legacyReview?: { detail: string; retryable: boolean }
  guide?: boolean
  pause?: { resumeAt: number | null }
  modelControl?: TerminalModelControl
  comments?: SessionComment[]
}
export interface TerminalQueueView {
  items: TerminalQueueItem[]
  paused: boolean
  autoPlan?: { model: string; resource: string; effort: string } | null
  plan?: QueuePlanView
  settings?: TerminalModelControl
  unattachedComments?: TerminalUnattachedComment[]
}
export interface TerminalUnattachedComment { id: string; text: string; comments: SessionComment[] }
export interface TerminalRecoveryView {
  id: string
  phase: 'resume' | 'renew' | 'handoff'
  state: 'scheduled' | 'waiting' | 'review' | 'disabled'
  retries: number
  dueAt: number
  manual?: true
  issue?: string
  needsReceipt?: true
}
export const folderDisplayLimits = [10, 20, 50, 100, 0] as const
export const validFolderDisplayLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000

export interface FolderSidebarSettings {
  preferredHarness?: Harness
  displayLimit?: number
}
export interface FolderRuntimeDefaults {
  model?: string
  effort?: string
}
export type FolderRuntimeDefaultsByHarness = Partial<Record<Harness, FolderRuntimeDefaults>>
export type FolderSupplierSetting = { supplier: string | null } | { legacyResource: string }
export type FolderSupplierChoice = { supplier: string | null } | { unavailable: true }
export type DraftPermissionOption = { mode: string; direct?: true }
export type FolderPermissionChoice = DraftPermissionOption & { available: boolean }
export interface FolderUpdateOptions extends FolderSidebarSettings {
  runtime?: Harness
  supplier?: string | null
  permissionMode?: string | null
}
export interface Folder extends FolderSidebarSettings {
  id: string
  name: string
  harness: Harness
  color: string
  writable: boolean
  permission?: FolderRole
  owner?: string
  ownerName?: string
  hostToolApproval?: true | 'shared'
  model?: string
  effort?: string
  runtimeDefaults?: FolderRuntimeDefaultsByHarness
  supplierDefaults?: Partial<Record<Harness, FolderSupplierSetting>>
  draftSuppliers?: Partial<Record<Harness, FolderSupplierChoice>>
  permissionDefaults?: Partial<Record<Harness, string>>
  draftPermissions?: Partial<Record<Harness, FolderPermissionChoice>>
  cwd?: string
  sort?: FolderSort
  archived?: boolean
  source?: 'terminal' | 'automatic' | 'archive'
}
export function folderRuntimeDefaults(folder: Folder | undefined, ai: Harness | undefined): FolderRuntimeDefaults {
  if (!folder || !ai) return {}
  return folder.harness === ai ? { model: folder.model, effort: folder.effort } : folder.runtimeDefaults?.[ai] ?? {}
}
export interface Selection {
  session?: SessionRef
  draft?: { id: string; folder: string; ai: Harness; parent: SessionRef | null; branchMessage?: string }
}
export const sessionNameLimit = 200
export interface DraftTitle { name: string; revision: number }
export interface ContextUsage {
  used: number
  size?: number
}

export interface MessageUsage {
  input?: number
  output?: number
  cachedInput?: number
  cacheWriteInput?: number
  cacheWriteLongInput?: number
  scope?: 'main-loop'
  incomplete?: boolean
  priceUnavailable?: true
  usd?: number
  costSource?: 'claude-estimate' | 'legacy-estimate'
  estimatedCost?: MessageCost
  context?: ContextUsage
}

export interface MessageCost {
  usd: number
  breakdown?: { kind: string; label: string; tokens: number | null; usd: number | null }[]
  assumptions?: string[]
}

export interface ChatMessage {
  id: string
  terminalPosition?: [segment: number, offset: number, index: number]
  terminalComments?: SessionComment[]
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  model?: string
  attachments?: Attachment[]
  planSources?: QueuePlanSource[]
  /** 本轮结束后的过程记录：思考、工具调用与中间正文，按发生顺序折叠在提问之后。 */
  trace?: TurnStep[]
  images?: string[]
  legacyFiles?: { name: string; url: string }[]
  usage?: MessageUsage
  activity?: ToolActivity[]
  favorite?: boolean
  /** 用户主动关注的提问，在右侧导航条用黄色标出。 */
  watched?: boolean
}
export interface ToolActivity {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed' | 'denied' | 'unknown'
  input?: { text: string; length: number }
  output?: { text: string; length: number; full?: Attachment }
}
export interface Attachment { id: string; name: string; type: string; size: number }
export const deliveryDecisions = ['retry-undelivered', 'resume-delivered', 'save-final', 'discard', 'restore-queue'] as const
export type DeliveryDecision = typeof deliveryDecisions[number]
export interface DeliveryEvidence {
  checkpoint: 'unverified' | 'undelivered' | 'thread-created' | 'accepted' | 'final'
  nativeId?: string
  revision: number
  decisions: DeliveryDecision[]
}
export interface MigratedControlRuntime { supplier?: string | null; cwd?: string | null; permissionMode?: string | null }
interface CapturedControlRuntime { captured: true; supplier: string | null; cwd: string | null; permissionMode: string | null }
export type QueueControlRuntime = (MigratedControlRuntime & { captured?: undefined }) | CapturedControlRuntime
export type QueueControl = { kind: 'pause'; resumeAt: number | null } | ({ kind: 'model' } &
  ({ model: string | null; effort?: string | null; runtime?: undefined } |
   { model?: undefined; effort: string | null; runtime?: undefined } |
   { model?: string | null; effort?: string | null; runtime: QueueControlRuntime }))
export type NewQueueControl = QueueControl | { kind: 'current-model'; cwd?: string }
export const commentTextLimit = 10_000
export const commentPageSize = 50
export const feedbackCategories = {
  'ui-not-clean': '前端设计不够简洁优雅', 'not-finished': '没做完就停', unverified: '没核实就下结论',
  'off-target': '没理解需求', 'scope-creep': '擅自扩大范围', verbose: '啰嗦或无效文字',
  'broke-convention': '违反已有约定', 'wrong-result': '结果错误',
}
export interface FeedbackCategory {
  key: string
  label: string
  description: string
  archived: boolean
  rank: number
  createdAt: number
  updatedAt: number
}
export interface FeedbackTaxonomy {
  categories: FeedbackCategory[]
  tags: { tag: string; count: number }[]
  categoriesWritable: boolean
  tagsWritable: boolean
}
export interface FeedbackDetails {
  rating: '' | 'up' | 'down'
  kind: '' | 'dislike' | 'issue'
  scope: '' | 'general' | 'personal'
  categories: string[]
  comment: string
  expected: string
  derived: string[]
  categoryLabels?: Record<string, string>
}
export function hasFeedback(row?: FeedbackDetails) {
  return !!(row && (row.kind || row.rating || row.scope || row.categories.length || row.comment.trim() || row.expected.trim() || row.derived.length))
}
export interface SessionComment {
  id: string
  remark: string
  tag: string
  author?: string
  createdAt: number
  feedback?: FeedbackDetails
  hasSnapshot?: boolean
}
export interface FeedbackSnapshot {
  role: ChatMessage['role']
  text: string
  ts?: number | null
  prompt?: string
  prompt_mid?: string
  answer?: string
  answer_mid?: string
  previous_answer?: string
  previous_answer_mid?: string
  next_prompt?: string
  next_prompt_mid?: string
  cwd?: string
  tools?: string[]
}
export interface CommentPage {
  items: SessionComment[]
  nextOffset: number | null
  phase: 'queue' | 'history'
}
export interface CollectionQuery {
  kind?: 'comment' | 'favorite'
  ai?: Harness
  role?: ChatMessage['role']
  tag?: string
  q?: string
  category?: string
}
export const collectionPageSize = 50
export interface CollectionPage {
  items: { kind: 'comment' | 'favorite'; id: string; session: SessionRef; name: string; message: string;
    role: ChatMessage['role']; text: string; remark?: string; tag?: string; at: number | null; feedback?: FeedbackDetails; hasSnapshot?: boolean }[]
  nextOffset: number | null
}
export interface QueueItem {
  /** 队列权重：越大越先投递；同权重保持原有先后，默认 0。 */
  weight?: number
  /** 用户主动关注，送达后仍保留在消息上。 */
  watched?: boolean
  goalContinuation?: boolean
  sandbox?: CodexSandbox
  runnerDefaultPermission?: true
  codexPlan?: boolean
  id: string
  text: string
  createdAt: number
  state: 'pending' | 'running' | 'failed' | 'uncertain'
  retryAt?: number
  notBefore?: number
  editable?: boolean
  editingUntil?: number
  priorityGuide?: boolean
  /** 服务端按排程器同一条件判定的可排程标志；菜单计数只认它。 */
  planEligible?: true
  deliveryEvidence?: DeliveryEvidence
  model?: string
  supplier?: string
  /** login 表示供应登录失效，切换本会话供应可恢复队列。 */
  modelBlocked?: 'model' | 'quota' | 'login'
  effort?: string
  error?: string
  attachments?: Attachment[]
  planSources?: QueuePlanSource[]
  control?: QueueControl
  legacy?: {
    id: string
    state: 'pending' | 'failed' | 'uncertain'
    kind: 'message' | 'pause' | 'model'
    channel: 'chat' | 'terminal'
    steer: boolean
    editing: boolean
    requestId?: string
    updatedAt?: number
    sentAt?: number
    options?: Record<string, unknown>
    control?: Record<string, unknown>
  }
}
export interface LegacyOutboxState {
  manualPaused: boolean
  operatorPaused?: boolean
  sourceStopped?: true
  turnStatus: string | null
  failedTurn: boolean
  recovery?: { pending: boolean; attempts: number; retryAt: number }
  settings: Record<string, unknown>
  activePlan?: unknown
  autoplan: boolean
  autoplanSettings?: { model?: string; effort?: string; resource?: string }
  hasDeliveryMetadata: boolean
}
export interface LegacyCheckpoint {
  runId: string
  status: 'running' | 'failed' | 'interrupted'
  startedAt: number
  finishedAt?: number
  nativeId?: string
  outboxId?: string
  delivered: boolean
  recoveryDelivered: boolean
  pendingHandoff: boolean
  retryOriginal: boolean
  resumeRequested: boolean
  awaitingEvidence: boolean
  handoffs: number
  prompt: string
  options: Record<string, unknown>
  error?: string
}
export interface LegacyContinuation {
  checkpoint: LegacyCheckpoint
  attachments: Attachment[]
  plan: {
    action: 'hold' | 'continue-thread' | 'new-thread' | 'retry-original'
    reason: string
    nativeId?: string
    includeOriginal?: boolean
    includeAttachments?: boolean
    previewPrompt?: string
  }
}
export interface ToolApproval {
  id: string
  tool: string
  input: string
}
export interface TurnQuestion {
  id: string
  header: string
  question: string
  options: { label: string; description: string }[]
  isOther: boolean
  isSecret: boolean
}
export interface TurnQuestionRequest {
  id: string
  questions: TurnQuestion[]
}
export type TurnQuestionAnswers = Record<string, string>
/** 一轮运行的原始顺序：思考、工具调用、正文分段交替出现，和模型实际工作过程一致。 */
export interface TurnStep {
  kind: 'thinking' | 'text' | 'tools'
  text?: string
  ids?: string[]
  at: number
}
export interface Turn {
  id: string
  replyId?: string
  steerable?: boolean
  interruptible?: boolean
  phase: 'thinking' | 'replying' | 'working'
  text: string
  /** 已作为独立消息落在引导消息之前的正文长度；实时回复只展示它之后的部分。 */
  textBase?: number
  trace?: TurnStep[]
  lastActivityAt?: number
  contextUsage?: ContextUsage
  approvals?: ToolApproval[]
  questionRequests?: TurnQuestionRequest[]
}
export interface Memo { id: string; text: string; updatedAt: number }
export interface Excerpt {
  messageId: string
  text: string
  updatedAt: number
  source?: { role: ChatMessage['role']; createdAt?: number }
  sourceMissing?: boolean
  summaryOnly?: true
}
export type HistoryCursor = number | string
export interface HistoryPage<C = number> { messages: ChatMessage[]; nextBefore: C | null }
export const queuePlanMinimum = 5
export const queueAutomaticPlanMinimum = 2
export const queuePlanTaskLimit = 12_000
export interface QueuePlanSource { id: string; text: string; files?: string[] }
export interface QueuePlanGroup { ids: string[]; task: string }
export interface QueuePlanBranch extends QueuePlanGroup { session: SessionRef }
export interface QueuePlanView {
  id: string
  state: 'running' | 'ready' | 'applied' | 'failed'
  count: number
  automatic?: boolean
  immediate?: boolean
  order?: string[]
  parallel?: QueuePlanGroup[]
  branches?: QueuePlanBranch[]
  reasons?: Record<string, string>
  summary?: string
  error?: string
  moved?: number
}
export interface Conversation<C = HistoryCursor> {
  session: Session
  promptSuggestion?: { replyId: string; text: string }
  canReopenArchive?: boolean
  continuationPermission?: ContinuationPermission
  activeCombinationSupplier?: string | null
  pendingCombinationSupplier?: string | null
  combinationSuppliers?: (string | null)[]
  combinationQuota?: { supplier: string | null; state: 'unknown' | 'available' | 'exhausted'; observedAt?: number }[]
  supplierQuota?: boolean
  goalAvailable?: boolean
  sideAvailable?: boolean
  terminalThread?: number
  terminalUnattachedComments?: TerminalUnattachedComment[]
  messages: ChatMessage[]
  nextBefore?: C | null
  agents?: AgentActivity[]
  queue: QueueItem[]
  queuePaused?: boolean
  queueAutoPlan?: boolean
  queuePlan?: QueuePlanView
  triggers?: import('./session-trigger.ts').SessionTrigger[]
  legacyOutbox?: LegacyOutboxState
  hasLegacyCheckpoint?: boolean
  canGuideInterruptedTurn?: true
  turn: Turn | null
  memos: Memo[]
  excerpts: Excerpt[]
}
export interface ArchivePage { sessions: Session[]; nextOffset: number | null }
export interface ArchiveQuery { q?: string; ais?: Harness[] }
export interface Overview {
  sessionRenewal?: true
  codexSandboxes?: readonly CodexSandbox[]
  draftPermissionOptions?: Partial<Record<Harness, DraftPermissionOption[]>>
  sessionPermissionOptions?: Partial<Record<Harness, string[]>>
  codexPlan?: boolean
  hostToolApprovalRuntimes?: Harness[]
  ownerNativeDefaults?: Partial<Record<Harness, string>>
  folders: Folder[]
  sessions: Session[]
  harnesses?: Harness[]
  runtimeModels?: Partial<Record<Harness, RuntimeModels>>
  runtimeSuppliers?: Partial<Record<Harness, RuntimeSupplier[]>>
  combinationManagement?: boolean
  workingDirectories?: WorkingDirectories
  documentRoots?: string[]
  replyWebRoutes?: import('./reply-web.ts').ReplyWebRoute[]
  sessionDocuments?: boolean
  sessionDocumentsWritable?: boolean
  viewer?: Viewer
  mode?: 'demo' | 'compatibility' | 'native' | 'recovery'
  aclRehearsal?: boolean
  legacyWriteRehearsal?: boolean
  legacyHostedTakeover?: boolean
  legacyClaude?: true
  hostedSessionResources?: boolean
  peerManagement?: import('./peer-directory.ts').PeerManagement
  nextArchiveOffset?: number | null
  archiveCounts?: Partial<Record<Harness, number>>
  archivePeers?: import('./peer-messages.ts').PeerConversation[]
}
export const keyOf = (node: SessionRef) => `${node.ai}/${node.id}`
export const counts = (memos: number, queue: number) => memos ? `${memos}/${queue}` : queue ? String(queue) : ''

export function sessionRows(sessions: Session[], folded: ReadonlySet<string>) {
  const nodes = new Map(sessions.map(session => [keyOf(session), session]))
  const children = new Map<string, Session[]>()
  const roots: Session[] = []
  for (const session of sessions) {
    const parentKey = session.parent ? keyOf(session.parent) : ''
    const parent = nodes.get(parentKey)
    if (!parent || parent.folder !== session.folder) {
      roots.push(session)
      continue
    }
    const siblings = children.get(parentKey)
    if (siblings) siblings.push(session)
    else children.set(parentKey, [session])
  }
  const rows: { session: Session; depth: number; hasChildren: boolean }[] = []
  const visited = new Set<string>()
  const visit = (session: Session, depth: number): void => {
    const key = keyOf(session)
    if (visited.has(key)) return
    visited.add(key)
    const nested = children.get(key) ?? []
    rows.push({ session, depth, hasChildren: nested.length > 0 })
    if (folded.has(key)) {
      // Traverse hidden descendants to distinguish them from orphaned cyclic data.
      const pending = [...nested]
      while (pending.length) {
        const descendant = pending.pop()!
        const id = keyOf(descendant)
        if (visited.has(id)) continue
        visited.add(id)
        pending.push(...(children.get(id) ?? []))
      }
    } else {
      for (const child of nested) visit(child, depth + 1)
    }
  }
  for (const root of roots) visit(root, 0)
  for (const session of sessions) visit(session, 0)
  return rows
}
