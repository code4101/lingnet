import { Fragment, useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, CSSProperties, DragEvent, FormEvent, KeyboardEvent, PointerEvent, ReactNode, Ref } from 'react'
import { isHostPath } from './host-path.ts'
import { Archive, ArrowUp, BookOpen, Bookmark, Copy, Folder as FolderIcon, GitBranch,
  Image as ImageIcon, KeyRound, MessageSquare, MoreHorizontal, Paperclip, Pause, Pencil, PenLine, Pin, Plus,
  Quote, RotateCcw, Settings2, Star, Waypoints, X } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, RequestError, setViewAs, viewingAs, type Submission } from './client.ts'
import { folderRuntimeDefaults, harnessLabel, keyOf, sessionNameLimit, sessionRows, type ChatMessage, type ContextUsage, type Conversation, type Folder, type Overview, type Harness,
  type DeliveryEvidence, type HistoryCursor, type HistoryPage, type QueueItem, type RuntimeModels, type RuntimeSupplier, type Selection, type Session, type SessionPlacement, type SessionRef, type WorkingDirectories } from './domain.ts'
import { alignImageMarkers, clipboardFiles, imageAttachmentLabels, insertImageMarkers, isInlineImageType, nativeAttachments, nativeAttachmentSizes, readClipboardImages, removeImageMarker, snapshotFiles, withoutImageMarkers } from './attachments.ts'
import { browserDraftScope, draftAttachments, draftQuotes, localDraft, outgoing, sessionDrafts, terminalComposerScope, type DraftQuote, type LocalMessage, type SavedQueueEdit, type SessionDraft } from './local-drafts.ts'
import { rememberLocalAttachments } from './local-attachments.ts'
import { writableBrowserDraft } from './legacy-draft-import.ts'
import { collectionRoute, deviceRoute, peerHref, readDraftRoute, readPeerRoute, readRoute, selectionHref } from './router.ts'
import { rememberLastRoute, restoreLastRoute } from './last-route.ts'
import { hasBranchPrompt, withoutBranchPrompt } from './branch.ts'
import type { TranscriptBranch } from './TranscriptNavigation.tsx'
import { PeerHistory } from './PeerHistory.tsx'
import { useConversations } from './use-conversations.ts'
import { claudeAgentEvidence, mergeAgentEvidence } from './agents.ts'
import { useCatalogDrag, usePinnedDrag } from './catalog-drag.ts'
import { FolderEditor } from './FolderEditor.tsx'
import { TurnQuestionCard } from './TurnQuestionCard.tsx'
import { PauseIcon } from './PauseIcon.tsx'
import { UsageDetails } from './MessageUsage.tsx'
import { MessageQuestionSize } from './MessageQuestionSize.tsx'
import { ContextMeter, latestContextUsage } from './ContextMeter.tsx'
import { TurnStyleControl, useTurnStyle } from './TurnStyleControl.tsx'
import { useTerminalScreen } from './TerminalScreen.tsx'
import { TerminalActions } from './TerminalActions.tsx'
import type { TurnQuestionAnswers } from './domain.ts'
import { DirectoryPicker, directoryName } from './DirectoryPicker.tsx'
import { PlacementEditor } from './PlacementEditor.tsx'
import { ArchiveSidebar } from './ArchiveSidebar.tsx'
import { useSidebarPreferences, type QuestionImageStyle, type SessionCategory } from './sidebar-preferences.ts'
import { useMessageGap } from './message-spacing.ts'
import { FolderVisibility } from './FolderVisibility.tsx'
import { IdentitySwitch } from './IdentitySwitch.tsx'
import { folderTitle, useFolderOwnerNames } from './folder-display.ts'
import { SidebarBackgroundMenu, SidebarDraftMenu, SidebarFolderMenu, SidebarHeaderMenu, SidebarViewMenu } from './SidebarMenus.tsx'
import { SidebarSettings, usePermissionControl, useSendBehavior } from './SendBehaviorSettings.tsx'
import { shortcutModifier } from './keyboard-platform.ts'
import { activityAxis, activitySegments, useActivityPreferences, useSidebarActivity, useSidebarOutput } from './sidebar-activity.ts'
import { ModelSelect } from './ModelSelect.tsx'
import { SupplierList, SupplierSelect } from './SupplierSelect.tsx'
import { SessionPermissionSelect, permissionModeLabel } from './DraftPermissionSelect.tsx'
import { EffortSelect, effortLabel } from './EffortSelect.tsx'
import { emptyRuntimePreferences, offeredModel, preferredRuntimeChoice, type RuntimeChoice, type RuntimePreferences } from './runtime-preferences.ts'
import { effortLevels } from './runtime-efforts.ts'
import { QueuedPause, QueueEditor } from './QueueEditor.tsx'
import { QueueEditRecovery } from './QueueEditRecovery.tsx'
import { QueuedAttachment } from './QueuedAttachment.tsx'
import { QueuePlanPanel, canPlanQueueItem } from './QueuePlanPanel.tsx'
import { QueueContextMenu, queueInteractive, selectedQueueText } from './QueueContextMenu.tsx'
import { observeComposerShrink, type ComposerShrinkPart } from './composer-shrink.ts'
import { SessionComments } from './SessionComments.tsx'
import { TerminalComments, TerminalUnattachedComments } from './TerminalComments.tsx'
import { ReplyMarkdown } from './ReplyMarkdown.tsx'
import { LegacyCheckpointPanel } from './LegacyCheckpointPanel.tsx'
import { MessageCollection } from './MessageCollection.tsx'
import { PeerDirectory } from './PeerDirectory.tsx'
import { CombinationEditor } from './CombinationEditor.tsx'
import { SupplierManager } from './SupplierManager.tsx'
import { controlLabel } from './QueueControl.tsx'
import { DeliveryReview } from './DeliveryReview.tsx'
import { quotaRows, SupplierQuota, SupplierQuotaPicker, type QuotaChoiceGroup } from './SupplierQuota.tsx'
import { TranscriptNavigation } from './TranscriptNavigation.tsx'
import { createScrollFollower, type ScrollFollower, type ScrollPosition } from './scroll-follower.ts'
import { DraftAttachments } from './DraftAttachments.tsx'
import { ImageAnnotator } from './ImageAnnotator.tsx'
import { ExecutionProcess, formatDuration } from './ExecutionProcess.tsx'
import { TurnTrace } from './TurnTrace.tsx'
import { turnStatusLabel } from './turn-status.ts'
import { turnFileEffect } from './turn-write-state.ts'
import { SessionTriggerEditor } from './SessionTriggerEditor.tsx'
import type { TriggerOpen } from './SessionLoops.tsx'
import { goalContinuationPrefix } from './goal.ts'
import { folderPalette, shortSessionTime, showOverflowTitle, visibleSessionRows } from './session-display.ts'
import { SessionGroupView } from './SessionGroupView.tsx'
import { SessionPinnedView } from './SessionPinnedView.tsx'
import { SessionRow } from './SessionRow.tsx'
import { SessionSidebar } from './SessionSidebar.tsx'
import { InlineName } from './InlineName.tsx'
import { createLongPress } from './long-press.ts'
import { sessionPanels } from './session-panels.tsx'
import { ToolPanel, UnavailableTool } from './tool-panel.tsx'
import { SessionWorkbench, useSessionDock, type SessionTool } from './SessionWorkbench.tsx'
import { canDockHostedResources, resourceTitle, resourceTools, type ResourceTool } from './HostedResourcePane.tsx'
import { ComposerPopover } from './ComposerPopover.tsx'
import { MessageActionMenu, type MessageMenuTarget } from './MessageActionMenu.tsx'
import { MessageImages, messageImageTarget, type MessageImageTarget } from './MessageImages.tsx'
import { splitUserBody } from './UserMessageBody.tsx'
import { LocalImageLink } from './LocalImage.tsx'
import { watchWebRelease } from './web-release.ts'

type MessageComposer = {
  quote(item: ChatMessage, selection?: string): void
  duplicate(item: ChatMessage): void
  workingDirectory?: string
}

const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
/** 对齐一代 formatStamp：今天只显示时间，更早的带日期，跨年带年份。 */
function messageStamp(ms: number) {
  const date = new Date(ms), today = new Date()
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === today.toDateString()) return clock
  const day = date.getFullYear() === today.getFullYear()
    ? date.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
    : date.toLocaleDateString([], { year: 'numeric', month: '2-digit', day: '2-digit' })
  return `${day} ${clock}`
}
const queueTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const queueDragType = 'application/x-lingnet-outbox'
// 底栏太窄时按这个顺序压缩、再整项隐藏：运行权限优先级最低先收，其次提问偏好和思考强度，目录、模型留到最后。
const composerShrinkParts: readonly ComposerShrinkPart[] = [
  { selector: '.composer-select[aria-label="运行权限"]', min: 44 },
  { selector: '.composer-turn-style', min: 56 },
  { selector: '.composer-select[aria-label="思考强度"]', min: 44 },
  { selector: '.composer-supplier', min: 48, hideWith: '.composer-sep' },
  { selector: '.composer-directory-choice', min: 40 },
  { selector: '.composer-select[aria-label="会话模型"]', min: 40 },
]
const localTarget = (item: LocalMessage) => item.sentSession ?? item.target.session ?? item.target.draft
const problem = (error: unknown) => error instanceof Error ? error.message : String(error)
const empty: Overview = { folders: [], sessions: [] }
// 切换会话会重建输入区，运行偏好按运行器缓存：重建时先用上次结果，过期后再后台确认。
const runtimePreferencesCache = new Map<Harness, { at: number; value: RuntimePreferences }>()
const runtimePreferencesLoads = new Map<Harness, Promise<RuntimePreferences>>()
const runtimePreferencesFreshMs = 30_000
function loadRuntimePreferences(ai: Harness) {
  let load = runtimePreferencesLoads.get(ai)
  if (load) return load
  load = api.runtimePreferences(ai).then(value => {
    runtimePreferencesCache.set(ai, { at: Date.now(), value })
    return value
  }).finally(() => runtimePreferencesLoads.delete(ai))
  runtimePreferencesLoads.set(ai, load)
  // 调用方各自处理失败；这里先挂一个处理，避免共享请求变成未处理的拒绝。
  void load.catch(() => {})
  return load
}
function categoryOf(folder?: Folder): SessionCategory {
  if (folder?.archived || folder?.source === 'archive') return 'archive'
  if (folder?.source === 'automatic' || folder?.source === 'terminal') return folder.source
  return 'current'
}

const productionHost = isHostPath(location.pathname)
/** 宿主页负责登录；嵌入时的 401 只是登录衔接暂未恢复，不应当成用户要处理的登录错误。 */
const embedded = typeof window !== 'undefined' && window.parent !== window

function publishHostRoute() {
  if (window.parent !== window && productionHost) {
    window.parent.postMessage({ type: 'lingnet:route', hash: location.hash || '#sessions' }, location.origin)
  }
}

/** 会话右键菜单在桌面用右键打开；触屏没有右键，工具栏才保留「会话操作」入口。 */
function useTouchPointer() {
  const [touch, setTouch] = useState(() => matchMedia('(hover: none)').matches)
  useEffect(() => {
    const query = matchMedia('(hover: none)')
    const sync = () => setTouch(query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  return touch
}

export function App() {
  const [selection, setSelection] = useState<Selection>(() => {
    // 宿主刷新会重新从默认入口加载；同一文档内保留的草稿仍优先。
    if ((location.hash === '' || location.hash === '#sessions') && history.state?.lingnet?.draft) {
      return history.state.lingnet as Selection
    }
    const hash = restoreLastRoute(location.hash)
    if (hash !== location.hash) history.replaceState({ lingnet: readRoute(hash) }, '', hash)
    rememberLastRoute(hash)
    return readRoute(hash)
  })
  const [routedDraft, setRoutedDraft] = useState(() => readDraftRoute(location.hash))
  const [overview, setOverview] = useState(empty)
  const owner = overview.viewer?.id
  const palette = useMemo(() => folderPalette(overview.folders.filter(folder => categoryOf(folder) === 'current').map(folder => folder.id),
    overview.legacyHostedTakeover), [overview.folders, overview.legacyHostedTakeover])
  const [local, setLocal] = useState<LocalMessage[]>([])
  const [error, setError] = useState('')
  const [online, setOnline] = useState(navigator.onLine)
  // 连接短暂抖动时不在界面闪“离线”；持续断开才在会话标题旁提示。
  const [offlineNotice, setOfflineNotice] = useState(false)
  useEffect(() => {
    if (online) { setOfflineNotice(false); return }
    const timer = window.setTimeout(() => setOfflineNotice(true), 2000)
    return () => window.clearTimeout(timer)
  }, [online])
  const preferences = useSidebarPreferences(overview.mode, owner)
  const { category, setCategory } = preferences
  const archive = category === 'archive'
  const followCategory = useEffectEvent((next: SessionCategory) => { if (category !== next) setCategory(next) })
  const [showVisibility, setShowVisibility] = useState(false)
  const [showIdentity, setShowIdentity] = useState(false)
  const [showSendSettings, setShowSendSettings] = useState(false)
  const [archiving, setArchiving] = useState(new Set<string>())
  const [folded, setFolded] = useState(new Set<string>())
  const [shownMore, setShownMore] = useState<Record<string, { limit: number; extra: number }>>({})
  const [draftHarnesses, setDraftHarnesses] = useState<Record<string, Harness>>({})
  const messageComposer = useRef<MessageComposer>(null)
  const [savingHarnesses, setSavingHarnesses] = useState<Partial<Record<string, Harness>>>({})
  const [menu, setMenu] = useState<{ session: Session; target: MessageMenuTarget; keyboard: boolean; owner?: string }>()
  const [sidebarMenu, setSidebarMenu] = useState<{ target: MessageMenuTarget; owner?: string; kind: 'folder' | 'draft' | 'background' | 'header' }>()
  const closeSidebarMenu = useCallback(() => setSidebarMenu(undefined), [])
  const [categoryMenu, setCategoryMenu] = useState<MessageMenuTarget>()
  const closeCategoryMenu = useCallback(() => setCategoryMenu(undefined), [])
  const [actionFeedback, setActionFeedback] = useState<{ owner?: string; text: string; error?: boolean }>()
  const [renewalRequests] = useState(() => new Map<string, AbortController>())
  const closeSessionMenu = useCallback(() => setMenu(undefined), [])
  useEffect(() => {
    if (!actionFeedback) return
    const timer = setTimeout(() => setActionFeedback(undefined), 3500)
    return () => clearTimeout(timer)
  }, [actionFeedback])
  // 警告与失败原因是旁路提示，展示几秒后自动收起，不要求用户先点关闭才能继续。
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 5000)
    return () => clearTimeout(timer)
  }, [error])
  useEffect(() => () => {
    for (const request of renewalRequests.values()) request.abort()
    renewalRequests.clear()
  }, [owner, renewalRequests])
  const [folderEdit, setFolderEdit] = useState<{ folder?: Folder; remove?: boolean; section?: 'sharing' | 'directory' }>()
  const [renaming, setRenaming] = useState<{ kind: 'session' | 'folder' | 'draft'; key: string; owner?: string }>()
  const editingDraftRow = useRef<HTMLDivElement>(null)
  const [sidebarPress] = useState(createLongPress)
  useEffect(() => sidebarPress.cancel, [sidebarPress])
  const [queueEditing, setQueueEditing] = useState<{ target: SessionRef; id: string; owner?: string; restored?: SavedQueueEdit }>()
  // 排队消息拖动排序时，标出松手后会落在哪一行之前/之后。
  const [queueDrag, setQueueDrag] = useState<{ from: string; to?: string; after?: boolean }>()
  const [commentTarget, setCommentTarget] = useState<{ target: SessionRef; item: string; owner?: string; role?: ChatMessage['role'] }>()
  const [collection, setCollection] = useState<{ owner?: string }>()
  const [routedCollection, setRoutedCollection] = useState(() => collectionRoute(location.hash))
  const [routedDevice, setRoutedDevice] = useState(() => deviceRoute(location.hash))
  const [routedPeer, setRoutedPeer] = useState(() => readPeerRoute(location.hash))
  const [peerPanel, setPeerPanel] = useState<{ owner?: string }>()
  const [combinationPanel, setCombinationPanel] = useState<{ owner?: string }>()
  const [supplierPanel, setSupplierPanel] = useState<{ owner?: string }>()
  const [queueMenu, setQueueMenu] = useState<{ session: string; owner?: string; row?: string; comment?: string; watch?: string; target: MessageMenuTarget }>()
  const closeQueueMenu = useCallback(() => setQueueMenu(undefined), [])
  const [queuePress] = useState(createLongPress)
  useEffect(() => queuePress.cancel, [queuePress])
  const queueRef = useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    element.addEventListener('touchend', queuePress.preventClickOnRelease, { passive: false })
    return () => element.removeEventListener('touchend', queuePress.preventClickOnRelease)
  }, [queuePress])
  const [triggerTarget, setTriggerTarget] = useState<{ target: SessionRef; owner?: string } & TriggerOpen>()
  const [review, setReview] = useState<{ target: SessionRef; id: string; owner?: string; evidence: DeliveryEvidence }>()
  const [placementEdit, setPlacementEdit] = useState<Session>()
  const dock = useSessionDock()
  const touchPointer = useTouchPointer()
  const { closeMobile } = dock
  const unsentFiles = useRef(new Map<string, File[]>())
  const [attachmentsScope, setAttachmentsScope] = useState('')
  const [, updateDraftRows] = useState(0)
  const [jump, setJump] = useState<{ id: string; key: string }>()
  const [loaded, setLoaded] = useState(false)
  // 预览账号失效（被停用或宿主拒绝）时服务端会忽略请求头；这里同步清掉本地状态，避免一直发无效头。
  useEffect(() => {
    if (loaded && overview.viewer && viewingAs() && !overview.viewer.actual) setViewAs(undefined)
  }, [loaded, overview.viewer])
  const selected = useRef(selection)
  const active = selection.session && keyOf(selection.session)
  function openSessionMenu(session: Session, trigger: HTMLElement, point?: { x: number; y: number }, keyboard = !point) {
    const rect = trigger.getBoundingClientRect()
    const position = point ?? { x: rect.left, y: rect.bottom + 4 }
    closeSidebarMenu()
    setMenu({ session, owner, keyboard, target: { id: keyOf(session), trigger, ...position, anchor: !point } })
  }
  function openSidebarMenu(kind: 'folder' | 'draft' | 'background' | 'header', id: string, trigger: HTMLElement, point?: { x: number; y: number }) {
    const rect = trigger.getBoundingClientRect()
    const position = point ?? { x: rect.left, y: rect.bottom + 4 }
    const target = { id, trigger, ...position, anchor: !point }
    closeSessionMenu()
    setSidebarMenu({ kind, owner, target })
  }
  async function copySessionId(session: Session) {
    try {
      await navigator.clipboard.writeText(session.id)
      setActionFeedback({ owner, text: '已复制会话 ID' })
    } catch {
      setActionFeedback({ owner, text: '复制失败，请检查浏览器剪贴板权限', error: true })
    }
  }
  const resourceLeaves = useRef(new Map<ResourceTool, () => boolean>())
  const registerResourceLeave = useCallback((tool: ResourceTool, handler?: () => boolean) => {
    if (handler) resourceLeaves.current.set(tool, handler)
    else resourceLeaves.current.delete(tool)
  }, [])
  const leavesResources = useCallback((next?: SessionRef) => {
    const previous = selected.current.session
    return !previous || (next && keyOf(next) === keyOf(previous)) || [...resourceLeaves.current.values()].every(handler => handler())
  }, [])
  const choose = useCallback((next: Selection, replace = false) => {
    if (!leavesResources(next.session)) return
    selected.current = next
    setSelection(next)
    setRoutedDraft(undefined)
    setRoutedCollection(false)
    setRoutedDevice(false)
    setRoutedPeer(undefined)
    closeMobile()
    const href = selectionHref(next)
    if (replace) history.replaceState({ lingnet: next }, '', href)
    else history.pushState({ lingnet: next }, '', href)
    rememberLastRoute(href)
    publishHostRoute()
  }, [closeMobile, leavesResources])
  function choosePeer(key: string) {
    if (!leavesResources()) return
    selected.current = {}
    setSelection(selected.current)
    setRoutedDraft(undefined)
    setRoutedPeer(key)
    closeMobile()
    const href = peerHref(key)
    history.pushState(null, '', href)
    rememberLastRoute(href)
    publishHostRoute()
  }
  useEffect(() => {
    function follow() {
      const draft = readDraftRoute(location.hash)
      const next = draft ? {} : history.state?.lingnet as Selection | undefined ?? readRoute(location.hash)
      if (!leavesResources(next.session)) {
        history.pushState({ lingnet: selected.current }, '', selectionHref(selected.current))
        publishHostRoute()
        return
      }
      selected.current = next
      setSelection(next)
      setRoutedDraft(draft)
      setRoutedCollection(collectionRoute(location.hash))
      setRoutedDevice(deviceRoute(location.hash))
      const peer = readPeerRoute(location.hash)
      setRoutedPeer(peer)
      rememberLastRoute(location.hash)
      if (next.session || peer) closeMobile()
      if (!collectionRoute(location.hash) && !deviceRoute(location.hash)) publishHostRoute()
    }
    addEventListener('popstate', follow)
    return () => removeEventListener('popstate', follow)
  }, [closeMobile, leavesResources])
  // 恢复上次会话或直接深链接进入时，宿主地址也要立即跟上当前 iframe 路由。
  useEffect(() => { publishHostRoute() }, [])

  const listSequence = useRef(0)
  // 同一会话的置顶请求按顺序完成，避免连点后服务端最后落成和界面相反的状态。
  const pinRequests = useRef(new Set<string>())
  // 发布新前端后，空闲的页面自己换上；工作中的会话等这一轮结束再说。
  const latestOverview = useRef(overview)
  latestOverview.current = overview
  useEffect(() => watchWebRelease(() =>
    latestOverview.current.sessions.some(row => row.status === 'busy') || unsentFiles.current.size > 0), [])
  // 宿主重启后内存里的登录衔接会短暂失效；前几次静默重连，不弹出误导性的登录提示。
  const loginRetries = useRef(0)
  useEffect(() => {
    setShownMore(previous => {
      const entries = Object.entries(previous)
      if (!entries.length) return previous
      const limits = new Map(overview.folders.map(folder => [folder.id, folder.displayLimit]))
      const matching = entries.filter(([folder, entry]) =>
        limits.has(folder) && (limits.get(folder) === undefined || limits.get(folder) === entry.limit))
      return matching.length === entries.length ? previous : Object.fromEntries(matching)
    })
  }, [overview.folders])
  const refreshOverview = useCallback(async () => {
    const sequence = ++listSequence.current
    try {
      const data = await api.overview()
      if (sequence === listSequence.current) {
        setOverview(data)
        setLoaded(true)
      }
      // 登录衔接恢复后让之前失败的图片重试，而不是一直停在加载失败的占位。
      if (loginRetries.current) window.dispatchEvent(new Event('lingnet:host-restored'))
      loginRetries.current = 0
      return data
    } catch (error) {
      if (sequence === listSequence.current && error instanceof RequestError && error.status === 401) {
        setOverview(empty)
        setLoaded(false)
        loginRetries.current++
        // 嵌入宿主时先静默重连；持续失败才提示，且文案由客户端改成重连状态而不是“请登录”。
        if (!embedded || loginRetries.current >= 3) setError(error.message)
      }
      throw error
    }
  }, [])
  useEffect(() => {
    if (overview.mode) return
    let waiting = false
    const load = async () => {
      if (waiting || !navigator.onLine) return
      waiting = true
      try { await refreshOverview(); setError('') }
      catch (error) {
        if (!(embedded && error instanceof RequestError && error.status === 401 && loginRetries.current < 3)) setError(problem(error))
      }
      finally { waiting = false }
    }
    void load()
    const retry = setInterval(() => void load(), 5000)
    return () => clearInterval(retry)
  }, [overview.mode, refreshOverview])
  // 宿主续接登录后会通知重连，立即补拉概览，不必等下一轮 5 秒轮询。
  useEffect(() => {
    if (!embedded) return
    const reconnect = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== window.location.origin ||
          event.data?.type !== 'lingnet:reconnect') return
      void refreshOverview().catch(() => {})
    }
    window.addEventListener('message', reconnect)
    return () => window.removeEventListener('message', reconnect)
  }, [refreshOverview])
  const { current, refresh, cached } = useConversations(selection.session, overview.mode, refreshOverview, setError, setOnline, owner)
  // 循环任务可能刚在别的窗口或接口里改过，打开面板时补一次快照，避免空面板误导。
  const loopsOpen = dock.isOpen('session-loops')
  const loopsTarget = loopsOpen ? selection.session : undefined
  const loopsScope = loopsTarget && keyOf(loopsTarget)
  useEffect(() => {
    if (loopsTarget) void refresh(loopsTarget, true)
  }, [loopsScope, refresh])
  // 切换会话时先显示新会话自己的加载态，不能把上一个会话的正文留在中间栏里。
  const displayedConversation = current
  const showLegacyDiagnostics = overview.mode === 'recovery'
  const conversationElement = useRef<HTMLElement>(null)
  const unreadReply = current?.session.unreadReplyId
  const displayedUnreadReply = unreadReply && current?.messages.some(message => message.id === unreadReply) ? unreadReply : undefined
  const sessionAI = selection.session?.ai
  const sessionID = selection.session?.id
  const canReadReply = !routedPeer && !routedDevice && !dock.mobile && (overview.mode === 'demo' || overview.mode === 'native')
  useEffect(() => {
    const element = conversationElement.current
    if (!canReadReply || !element || !sessionAI || !sessionID || !displayedUnreadReply) return
    let onScreen = false
    let sent = false
    let disposed = false
    const read = () => {
      if (disposed || sent || !onScreen || document.visibilityState !== 'visible' || !navigator.onLine) return
      sent = true
      void api.markSessionRead({ ai: sessionAI, id: sessionID }, displayedUnreadReply)
        .then(() => { if (!disposed) void refreshOverview().catch(() => {}) })
        .catch(() => { sent = false })
    }
    // The host can hide the iframe while its document is still marked visible.
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting && entry.intersectionRatio > 0
      read()
    })
    observer.observe(element)
    document.addEventListener('visibilitychange', read)
    window.addEventListener('online', read)
    return () => {
      disposed = true
      observer.disconnect()
      document.removeEventListener('visibilitychange', read)
      window.removeEventListener('online', read)
    }
  }, [canReadReply, displayedUnreadReply, sessionAI, sessionID, owner, refreshOverview])
  const refreshQueueEdit = useCallback((target: SessionRef) => { void refresh(target, true) }, [refresh])
  // 指针进入或键盘聚焦时就预取，点击时通常已有缓存，正文不必再等一轮往返。
  const prefetchConversation = useCallback((session: SessionRef) => {
    if (!cached(session)) void refresh(session)
  }, [cached, refresh])
  useEffect(() => {
    if (queueEditing && (keyOf(queueEditing.target) !== active || queueEditing.owner !== owner)) setQueueEditing(undefined)
    if (commentTarget && (keyOf(commentTarget.target) !== active || commentTarget.owner !== owner)) setCommentTarget(undefined)
    if (review && (keyOf(review.target) !== active || review.owner !== owner)) setReview(undefined)
  }, [queueEditing, commentTarget, review, active, owner])
  const row = active ? overview.sessions.find(item => keyOf(item) === active) ?? displayedConversation?.session : undefined
  const terminal = row?.liveTerminal === 'iterm2' && !row.archived ? row : undefined
  const terminalScreenOpen = dock.isOpen('terminal-screen')
  const terminalDisplay = useTerminalScreen(terminal, owner, terminalScreenOpen || !!terminal?.terminalInput && terminal.status === 'busy')
  const terminalSession = terminal && terminalDisplay.view?.state
    ? { ...terminal, terminalState: terminalDisplay.view.state } : terminal
  const folder = overview.folders.find(item => item.id === (row?.folder ?? selection.draft?.folder))
  const selectedCategory = routedPeer || row?.archived ? 'archive' : folder && categoryOf(folder)
  const followedSelection = useRef<string | undefined>(undefined)
  useEffect(() => {
    // Archiving the open conversation changes its derived category, not the selection.
    // Follow tabs only when the user actually opens another conversation.
    const signature = `${owner ?? ''}/${overview.mode}/${active ?? ''}/${row ? 'loaded' : 'pending'}`
    const changed = followedSelection.current !== signature
    followedSelection.current = signature
    if (!changed && row?.archived) return
    // 置顶视图是一个独立的收集视图；打开其中仍处于置顶的会话时留在原视图。
    if (category === 'pinned' && row?.pinned && !row.archived) return
    if (selectedCategory) followCategory(selectedCategory)
  }, [active, routedPeer, selectedCategory, owner, overview.mode])
  const pinnedCwd = row?.cwd
  const selectedAI = row?.ai ?? selection.draft?.ai
  const draftDefaults = selection.draft ? folderRuntimeDefaults(folder, selectedAI) : undefined
  const canSaveDraftDefaults = !!selection.draft && !!folder?.writable && (!owner || folder.permission === 'manage')
  const defaultCatalog = selectedAI ? overview.runtimeModels?.[selectedAI] : undefined
  const suppliers = (selectedAI && overview.runtimeSuppliers?.[selectedAI]) || []
  const draftSupplierChoice = selection.draft && selectedAI ? folder?.draftSuppliers?.[selectedAI] : undefined
  const legacyResource = overview.legacyClaude && selection.draft ? folder?.supplierDefaults?.['claude-code'] : undefined
  const draftSupplierUnavailable = !!draftSupplierChoice && 'unavailable' in draftSupplierChoice
  // 切换会话时 displayedConversation 会暂时保留上一个会话；供应必须跟当前选中的会话走，
  // 否则新会话的模型会被拿去旧的供应目录里校验，闪出“模型/强度不可用”。
  const sessionSupplier = draftSupplierChoice && 'supplier' in draftSupplierChoice ? draftSupplierChoice.supplier ?? undefined
    : legacyResource && 'legacyResource' in legacyResource ? legacyResource.legacyResource || undefined
    : current ? current.session.supplier : row?.supplier
  const catalogFor = (supplier?: string) => supplier ? suppliers.find(item => item.id === supplier && !item.unavailable)?.catalog : defaultCatalog
  const available: Harness[] = overview.legacyClaude ? ['claude-code'] :
    overview.harnesses ?? [...new Set(overview.folders.filter(item => item.writable).map(item => item.harness))]
  const legacyClaudeFolder = (group?: Folder) => !!overview.legacyClaude && !!group && !group.source &&
    group.permission !== 'read' && (!overview.viewer || overview.viewer.superuser ||
      group.permission === 'edit' || group.permission === 'manage')
  const legacyClaudeCompose = selectedAI === 'claude-code' && legacyClaudeFolder(folder) && !row?.archived && !row?.liveTerminal
  const writable = !!folder?.writable && (!row?.archived || !folder.source) && !row?.renewing
  const commentsAvailable = overview.mode !== 'compatibility' && !!folder && !!current && !row?.liveTerminal
  const collectionAvailable = loaded && overview.mode !== 'compatibility'
  function openComments(item: string, role?: ChatMessage['role']) {
    if (current) setCommentTarget({ target: current.session, item, owner, role })
  }
  const cardsWritable = overview.mode !== 'recovery' && (writable || (!!owner && !!folder && !!current))
  const reopenArchived = row?.archived && current?.canReopenArchive ? true : undefined
  const canCompose = (writable || reopenArchived || legacyClaudeCompose) && !!selectedAI && available.includes(selectedAI)
  const draftId = active || (selection.draft && keyOf(selection.draft)) || ''
  const draftParent = selection.draft?.parent && keyOf(selection.draft.parent)
  const draftScope = browserDraftScope(overview.mode, owner)
  const draftKey = draftId ? draftScope + draftId : ''
  const [earlier, setEarlier] = useState<{ key: string; page: HistoryPage<HistoryCursor> }>()
  const earlierHistory = earlier?.key === draftKey ? earlier.page : undefined
  const observeEarlierHistory = useCallback((page: HistoryPage<HistoryCursor>) => setEarlier({ key: draftKey, page }), [draftKey])
  useEffect(() => setEarlier(undefined), [draftKey])
  const previousDraftKey = selection.draft ? draftScope + selection.draft.id : undefined
  const draftScopeRef = useRef(draftScope)
  draftScopeRef.current = draftScope
  useEffect(() => {
    if (!routedDraft || !loaded) return
    const session = overview.sessions.find(row => keyOf(row) === keyOf(routedDraft))
    if (session) { choose({ session: routedDraft }, true); return }
    const saved = overview.mode === 'native' && owner &&
      sessionDrafts.read(draftScope).find(row => keyOf(row) === keyOf(routedDraft))
    if (saved && writableBrowserDraft(overview, saved)) {
      const { ai, id, folder, parent } = saved
      choose({ draft: { ai, id, folder, parent } }, true)
    } else {
      setRoutedDraft(undefined)
      setError('此草稿在当前浏览器和账号下不可用')
    }
  }, [choose, draftScope, loaded, overview, owner, routedDraft])

  useEffect(() => {
    if (overview.mode !== 'native' && overview.mode !== 'demo' && !overview.legacyClaude) return
    let current = true
    void draftAttachments.all(draftScope).then(files => {
      if (current) unsentFiles.current = files
    }).catch(error => {
      if (current) setError(problem(error))
    }).finally(() => {
      if (current) setAttachmentsScope(draftScope)
    })
    return () => { current = false }
  }, [draftScope, overview.mode, overview.legacyClaude])

  function saveDraftAttachments(key: string, files: File[]) {
    if (files.length) unsentFiles.current.set(key, files)
    else unsentFiles.current.delete(key)
    updateDraftRows(count => count + 1)
    void draftAttachments.save(draftScope, key, files).catch(error => setError(problem(error)))
  }
  const savedDrafts = sessionDrafts.read(draftScope)
  useEffect(() => {
    const key = sessionDrafts.key(draftScope)
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) updateDraftRows(count => count + 1)
    }
    addEventListener('storage', sync)
    return () => removeEventListener('storage', sync)
  }, [draftScope])
  const savedDraft = savedDrafts.find(draft => draft.id === selection.draft?.id && draft.ai === selection.draft?.ai)
  const draftDefaultCwd = (savedDraft?.defaultCwd ?? folder?.cwd) || overview.workingDirectories?.default
  const pendingDraftIds = new Set(local.filter(item => item.mode === overview.mode && item.owner === owner && !item.sentAt)
    .flatMap(item => item.target.draft ? [item.target.draft.id] : []))
  const containsDraft = (draft: SessionDraft) => {
    const key = draftScope + keyOf(draft)
    const previous = draftScope + draft.id
    return !!(draft.title || localDraft.read(key, previous).trim() || draftQuotes.read(key, previous).length ||
      unsentFiles.current.get(key)?.length || pendingDraftIds.has(draft.id))
  }
  const visibleDrafts = savedDrafts.filter(draft => draft.id === selection.draft?.id || draft.branchMessage || containsDraft(draft))

  const branchParentKey = displayedConversation ? keyOf(displayedConversation.session) : ''
  const branchChildren = useMemo<TranscriptBranch[]>(() => {
    if (!branchParentKey) return []
    const children = overview.sessions.filter(session => !session.archived && session.parent &&
      keyOf(session.parent) === branchParentKey && session.branchMessage).map(session => ({
      key: 'session:' + keyOf(session), anchor: session.branchMessage!, label: session.name,
      status: session.status === 'busy' ? '运行中' : session.renewing ? '换新中' : session.queueCount ? `${session.queueCount} 条待发` : '',
      provisional: false,
      open: () => { choose({ session: { ai: session.ai, id: session.id } }); closeMobile() },
    }))
    const drafts = savedDrafts.filter(draft => draft.parent && keyOf(draft.parent) === branchParentKey && draft.branchMessage)
      .map(draft => ({ key: 'draft:' + draft.id, anchor: draft.branchMessage!, label: draft.title?.name || '未发送的分支',
        status: '草稿', provisional: true, open: () => openDraft(draft) }))
    return [...children, ...drafts]
  }, [branchParentKey, overview.sessions, savedDrafts, choose, closeMobile])
  const branchOrigin = useMemo(() => {
    const origin = selection.draft?.branchMessage && selection.draft.parent
      ? { parent: selection.draft.parent, messageId: selection.draft.branchMessage, provisional: true }
      : displayedConversation?.session.branchMessage && displayedConversation.session.parent
        ? { parent: displayedConversation.session.parent, messageId: displayedConversation.session.branchMessage, provisional: false }
        : undefined
    if (!origin) return undefined
    const parentSession = overview.sessions.find(session => keyOf(session) === keyOf(origin.parent))
    return { ...origin, parentName: parentSession?.name ?? '原会话',
      open: () => { choose({ session: origin.parent }); setJump({ id: origin.messageId, key: keyOf(origin.parent) }); closeMobile() } }
  }, [selection.draft, displayedConversation, overview.sessions, choose, closeMobile])


  const flushing = useRef(false)
  const flush = useCallback(async () => {
    if ((overview.mode !== 'demo' && overview.mode !== 'native' && !overview.legacyClaude) || flushing.current || !navigator.onLine) return
    flushing.current = true
    try {
      const messages = (await outgoing.all()).filter(message => message.mode === overview.mode && message.owner === owner && !message.sentAt)
        .sort((a, b) => a.createdAt - b.createdAt)
      const blocked = new Set<string>()
      // 已入队但后端尚未 running 完的 session，本轮 flush 只发第一条，其余跳过等下次
      const sent = new Set<string>()
      for (const queuedMessage of messages) {
        if (draftScopeRef.current !== draftScope) break
        const message = await outgoing.read(queuedMessage.id)
        const ref = message?.target.session ?? message?.target.draft
        if (!message || !ref) continue
        // 刷新后从本地待发队列恢复的文件同样留在内存里，后续排队行预览不必回源。
        rememberLocalAttachments(message.files)
        const target = keyOf(ref)
        if (message.failure || blocked.has(target)) { blocked.add(target); continue }
        // 同一 session 本轮已发过一条，后续排队等下次 flush
        if (sent.has(target)) continue
        sent.add(target)
        try {
          let result
          let sentRevision = -1
          // A rename while the opening message is in flight uses the same receipt and never adds another turn.
          const draft = message.target.draft
          let currentTitle = draft && (sessionDrafts.read(draftScope).find(item => item.id === draft.id)?.title ?? message.draftTitle)
          do {
            result = await api.send({ ...message, draftTitle: currentTitle })
            sentRevision = currentTitle?.revision ?? 0
            if (draftScopeRef.current !== draftScope) break
            currentTitle = draft && sessionDrafts.read(draftScope).find(item => item.id === draft.id)?.title
          } while (currentTitle && currentTitle.revision > sentRevision)
          if (draftScopeRef.current !== draftScope) break
          if (draft) {
            if (editingDraftRow.current?.dataset.draftId === keyOf(draft)) {
              blocked.add(target)
              continue
            }
            const previous = draftScope + draft.id
            const key = draftScope + keyOf(draft)
            if (localDraft.read(previous)) localDraft.save(key, localDraft.read(key, previous), previous)
            if (draftQuotes.read(previous).length) draftQuotes.save(key, draftQuotes.read(key, previous), previous)
            sessionDrafts.save(draftScope, draft, true)
          }
          // 服务端已接收，但会话快照可能还没带出这条队列项。先保留本地行，
          // 由确认后的快照换到正式队列行，避免整条消息闪一下消失。
          const sentSession = message.target.draft ? result.session : undefined
          const sentAt = Date.now()
          await outgoing.markSent(message.id, sentSession)
          setLocal(previous => previous.map(item => item.id === message.id ? { ...item, sentAt, sentSession } : item))
          if (draftScopeRef.current !== draftScope) break
          if (message.steerTurn && !message.notBefore && message.target.session) {
            // The server queue already has this ID. A stale turn keeps normal delivery order.
            void api.steerQueued(message.target.session, message.id, message.steerTurn, message.steerInterrupt).catch(error => {
              if (!(error instanceof RequestError) || error.status !== 409) setError(problem(error))
            })
          }
          if (message.target.draft) {
            // The acceptance already contains the new session. Keep its composer mounted while the catalog catches up.
            const session = result.session
            listSequence.current++
            setOverview(view => view.sessions.some(row => keyOf(row) === keyOf(session)) ? view :
              { ...view, sessions: [...view.sessions, session] })
            if (selected.current.draft?.id === message.target.draft.id) choose({ session: { ai: session.ai, id: session.id } }, true)
          }
          void refreshOverview().catch(() => {})
        } catch (error) {
          if (error instanceof RequestError && error.status === 401) { void refreshOverview().catch(() => {}); break }
          if (!(error instanceof RequestError) || error.status >= 500 || error.status === 429) break
          blocked.add(target)
          await outgoing.setFailure(message.id, problem(error))
        }
      }
    } catch (error) { setError(problem(error)) }
    finally {
      flushing.current = false
      void outgoing.all().then(setLocal).catch(e => setError(problem(e)))
    }
  }, [choose, refreshOverview, draftScope, overview.mode, overview.legacyClaude, owner])
  useEffect(() => {
    function connected() { setOnline(true); void flush() }
    function disconnected() { setOnline(false) }
    void outgoing.all().then(setLocal).catch(e => setError(problem(e)))
    void flush()
    const retry = setInterval(() => { if (document.visibilityState === 'visible') void flush() }, 5000)
    addEventListener('online', connected); addEventListener('offline', disconnected)
    return () => { clearInterval(retry); removeEventListener('online', connected); removeEventListener('offline', disconnected) }
  }, [flush])

  async function submit(value: Submission) {
    const mode = overview.mode
    if (mode !== 'demo' && mode !== 'native' && !(mode === 'compatibility' && legacyClaudeCompose)) throw new Error('当前预览只读')
    const draftTitle = value.target.draft && sessionDrafts.read(draftScope).find(item => item.id === value.target.draft?.id)?.title
    const cwd = value.cwd ?? (legacyClaudeCompose && value.target.draft ? draftDefaultCwd || undefined : undefined)
    const message: LocalMessage = { ...value, cwd, draftTitle, mode, owner, createdAt: Date.now() }
    try {
      // 只有待发消息持久化后，输入框才能清空草稿。
      await outgoing.put(message)
    } catch (cause) {
      throw new Error('本机未能保存待发消息，请重试', { cause })
    }
    rememberLocalAttachments(value.files)
    setLocal(previous => [...previous, message])
    void flush()
  }
  async function runAction(operation: () => Promise<unknown>, transient = false) {
    try {
      const target = selected.current.session
      await operation()
      if (target && selected.current.session && keyOf(target) === keyOf(selected.current.session)) {
        await refresh(target, true)
      }
      return true
    } catch (error) {
      // 拖拽移组是轻量操作，失败原因悬浮一段时间自动消失，不占住页面。
      if (transient) setActionFeedback({ owner, text: problem(error), error: true })
      else setError(problem(error))
      return false
    }
  }
  /** 排程门槛是队列自己的约束，用非布局的即时提示说明，不升级成页面级错误。 */
  async function queueAction(operation: () => Promise<unknown>) {
    const target = selected.current.session
    try {
      await operation()
      if (target && selected.current.session && keyOf(target) === keyOf(selected.current.session)) await refresh(target, true)
      return true
    } catch (failure) {
      if (failure instanceof RequestError && failure.status === 409) {
        setActionFeedback({ owner, text: problem(failure), error: true })
      } else setError(problem(failure))
      return false
    }
  }
  function addQuickQueueControl(kind: 'pause' | 'model', placement?: { anchor: string; side: 'before' | 'after' }) {
    if (!writable || !current || active !== keyOf(current.session)) return
    const cwd = overview.legacyHostedTakeover && current.session.ai === 'codex' ? messageComposer.current?.workingDirectory : undefined
    void runAction(() => api.addQueueControl(current.session, crypto.randomUUID(),
      kind === 'pause' ? { kind, resumeAt: null } : { kind: 'current-model', cwd }, placement))
  }
  function saveDraftDefaults({ model, effort, supplier, permissionMode }: {
    model?: string | null; effort?: string | null; supplier?: string | null; permissionMode?: string | null
  }) {
    const draft = selection.draft
    if (!canSaveDraftDefaults || !draft) return Promise.resolve(false)
    return runAction(async () => {
      // 服务端保存后会广播 catalog，概览由后台补齐，不在切换模型的路径上等整页刷新。
      await api.updateFolder(draft.folder, undefined, undefined, model, undefined, effort, { runtime: draft.ai, supplier, permissionMode })
    })
  }
  function placeSession(session: Session, placement: SessionPlacement) {
    return runAction(async () => {
      await api.placeSession(session, placement)
      if (placement.parent) setFolded(previous => {
        const next = new Set(previous)
        next.delete(keyOf(placement.parent!))
        return next
      })
      await refreshOverview()
    }, true)
  }
  const catalogDrag = useCatalogDrag(overview.folders, overview.sessions, {
    place: (session, placement) => void placeSession(session, placement),
    order: ids => void runAction(async () => { await api.orderFolders(ids); await refreshOverview() }),
  })
  const pinnedDrag = usePinnedDrag({
    move: (session, relative, after) => void runAction(async () => {
      await api.orderPinned(session, relative, after)
      await refreshOverview()
    }, true),
  })
  function startRename(kind: 'session' | 'folder' | 'draft', key: string) {
    setMenu(undefined)
    closeSidebarMenu()
    setRenaming({ kind, key, owner })
  }
  function finishRename(previous: string, next: string | undefined, update: (name: string) => Promise<unknown>,
    optimistic?: (name: string) => void) {
    setRenaming(undefined)
    if (!next || next === previous) return
    // 名字先落到界面，提交和会话栏刷新在后台完成；提交失败再拉回真实状态。
    optimistic?.(next)
    void runAction(async () => {
      try {
        await update(next)
      } catch (error) {
        await refreshOverview().catch(() => {})
        throw error
      }
      await refreshOverview()
    })
  }
  function isRenaming(kind: 'session' | 'folder' | 'draft', key: string) {
    return renaming?.kind === kind && renaming.key === key && renaming.owner === owner
  }
  function preferredHarness(group: Folder) {
    const key = `${owner ?? ''}/${group.id}`
    const chosen = savingHarnesses[key] ?? draftHarnesses[key] ?? group.preferredHarness ?? preferences.folderHarness(group.id)
    return chosen && available.includes(chosen) ? chosen : available.includes(group.harness) ? group.harness : available[0]
  }
  function chooseFolderHarness(group: Folder, ai: Harness, manage: boolean) {
    const key = `${owner ?? ''}/${group.id}`
    if (manage) {
      if (ai === group.preferredHarness || savingHarnesses[key]) return
      setSavingHarnesses(previous => ({ ...previous, [key]: ai }))
      void runAction(async () => {
        await api.updateFolder(group.id, undefined, undefined, undefined, undefined, undefined, { preferredHarness: ai })
        await refreshOverview()
      }).finally(() => setSavingHarnesses(previous => ({ ...previous, [key]: undefined })))
      return
    }
    // Editors may create drafts with an available engine. The shared default is managed by the folder managers.
    setDraftHarnesses(previous => ({ ...previous, [key]: ai }))
  }
  const folderLimit = (folder: Folder) => folder.displayLimit ?? preferences.folderLimit(folder.id)
  function newDraft(group: Folder, parent: SessionRef | null = null, ai = preferredHarness(group)) {
    if (!ai || !(group.writable || legacyClaudeFolder(group)) || !available.includes(ai)) return
    if (preferences.isFolderHidden(group)) preferences.setFolderVisible(group, true)
    if (preferences.collapsed.has(group.id)) preferences.toggleCollapsed(group.id)
    if (parent) setFolded(value => {
      const next = new Set(value)
      next.delete(keyOf(parent))
      return next
    })
    const previous = savedDrafts.find(draft => draft.ai === ai && draft.folder === group.id && !draft.branchMessage && (!parent ? !draft.parent
      : draft.parent && keyOf(draft.parent) === keyOf(parent)) && !containsDraft(draft))
    if (previous?.id === selected.current.draft?.id && previous) { closeMobile(); return }
    const draft = previous ?? { ai, id: crypto.randomUUID(), folder: group.id, parent }
    if (!previous) sessionDrafts.save(draftScope, { ...draft, defaultCwd: group.cwd ?? '' })
    openDraft(draft)
  }

  function openDraft({ ai, id, folder, parent, branchMessage }: NonNullable<Selection['draft']>) {
    choose({ draft: { ai, id, folder, parent, ...(branchMessage ? { branchMessage } : {}) } })
  }

  /** 从一条消息开新分支：只记录父会话和分支点，首条消息发送时由服务端带上此前的上下文。 */
  function branchDraft(source: Session, message: ChatMessage) {
    const group = overview.folders.find(item => item.id === source.folder)
    if (!group) return
    const parent = { ai: source.ai, id: source.id }
    const ai = available.includes(source.ai) ? source.ai : preferredHarness(group)
    if (!ai || !available.includes(ai)) return
    const previous = savedDrafts.find(draft => draft.ai === ai && draft.folder === source.folder &&
      draft.branchMessage === message.id && draft.parent && keyOf(draft.parent) === keyOf(parent) && !containsDraft(draft))
    if (previous) { openDraft(previous); return }
    const draft = { ai, id: crypto.randomUUID(), folder: source.folder, parent, branchMessage: message.id }
    sessionDrafts.save(draftScope, { ...draft, defaultCwd: group.cwd ?? '' })
    openDraft(draft)
  }

  async function removeDraft(draft: NonNullable<Selection['draft']>) {
    try {
      if (pendingDraftIds.has(draft.id) || (await outgoing.all()).some(item =>
        item.mode === overview.mode && item.owner === owner && !item.sentAt && item.target.draft?.id === draft.id)) {
        setActionFeedback({ owner, text: '草稿已进入发件箱，需先处理待发消息', error: true })
        return
      }
      if (draftScopeRef.current !== draftScope) return
      const key = draftScope + keyOf(draft)
      const previous = draftScope + draft.id
      sessionDrafts.save(draftScope, draft, true)
      localDraft.save(key, '', previous)
      draftQuotes.save(key, [], previous)
      saveDraftAttachments(key, [])
      if (selected.current.draft?.id === draft.id) choose({}, true)
    } catch (error) { setActionFeedback({ owner, text: problem(error), error: true }) }
  }

  function draftRow(draft: SessionDraft, depth: number, writable: boolean) {
    const key = draftScope + keyOf(draft)
    const previous = draftScope + draft.id
    const label = draft.title?.name || localDraft.read(key, previous).trim().split(/\r?\n/, 1)[0]?.slice(0, 70) ||
      draftQuotes.read(key, previous)[0]?.text.trim().slice(0, 70) ||
      unsentFiles.current.get(key)?.[0]?.name || (draft.branchMessage ? '新分支' : '新会话')
    const selected = selection.draft?.id === draft.id
    const outbox = local.filter(item => item.mode === overview.mode && item.owner === owner && item.target.draft?.id === draft.id)
    const state = outbox.some(item => item.failure) ? '未能发送' : outbox.length ? '发送中' : '草稿'
    const className = `session-row draft-row${selected ? ' selected' : ''}`
    const style = { paddingInlineStart: Math.min(depth, 8) * 12 + 28 }
    if (writable && isRenaming('draft', keyOf(draft))) return <div key={draft.id} ref={editingDraftRow} className={className}
      data-draft-id={keyOf(draft)} data-harness={draft.ai} style={style}>
      <InlineName label="草稿名称" name={label} limit={sessionNameLimit} finish={next => {
        setRenaming(undefined)
        if (next && next !== draft.title?.name) {
          sessionDrafts.rename(draftScope, draft.id, next)
          updateDraftRows(count => count + 1)
        }
      }} /><small>{state}</small>
    </div>
    return <button type="button" key={draft.id} className={className}
      data-harness={draft.ai} aria-current={selected ? 'page' : undefined} title={writable ? '双击重命名' : `打开 ${harnessLabel[draft.ai]} 草稿`}
      style={style} onDoubleClick={() => { if (writable) startRename('draft', keyOf(draft)) }}
      onContextMenu={event => {
        event.preventDefault()
        openSidebarMenu('draft', keyOf(draft), event.currentTarget, { x: event.clientX, y: event.clientY })
      }} onClick={() => openDraft(draft)} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
          event.preventDefault()
          openSidebarMenu('draft', keyOf(draft), event.currentTarget)
        } else if (writable && event.key === 'F2') {
          event.preventDefault()
          startRename('draft', keyOf(draft))
        } else if (event.key === 'Delete') {
          event.preventDefault()
          void removeDraft(draft)
        }
      }}><span title={label}>{label}</span><small>{state}</small></button>
  }
  async function archiveSession(session: Session) {
    const key = keyOf(session)
    setArchiving(value => new Set(value).add(key))
    try {
      const updated = await api.archive(session)
      // Invalidate any catalog request that started before the archive was confirmed.
      listSequence.current++
      setOverview(view => ({ ...view, sessions: view.sessions.map(item => {
        if (keyOf(item) === key) return updated
        return item.parent && keyOf(item.parent) === key ? { ...item, parent: session.parent } : item
      }) }))
      void refreshOverview().catch(() => {})
    } catch (error) {
      setError(problem(error))
    } finally {
      setArchiving(value => {
        const next = new Set(value)
        next.delete(key)
        return next
      })
    }
  }
  /** 置顶状态先在会话栏生效，网络失败时退回原状态；分组归属和位置完全不动。 */
  async function setPinned(session: Session, pinned: boolean) {
    const key = keyOf(session)
    const apply = (value: boolean) => setOverview(view => ({ ...view,
      sessions: view.sessions.map(item => keyOf(item) === key ? { ...item, pinned: value } : item) }))
    if (pinRequests.current.has(key)) return
    pinRequests.current.add(key)
    apply(pinned)
    try {
      const updated = await api.setSessionPinned(session, pinned)
      setOverview(view => ({ ...view, sessions: view.sessions.map(item => keyOf(item) === key ? updated : item) }))
    } catch (error) {
      apply(!pinned)
      setError(problem(error))
    } finally { pinRequests.current.delete(key) }
  }
  async function renewSession(session: Session) {
    const key = keyOf(session)
    if (renewalRequests.has(key)) return
    const request = new AbortController()
    renewalRequests.set(key, request)
    const { signal } = request
    const originalSelection = selected.current
    setActionFeedback({ owner, text: '正在创建接替会话…' })
    try {
      let renewal = await api.renew(session, signal)
      const deadline = Date.now() + 90_000
      while (!signal.aborted && renewal.state === 'pending' && Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, 500))
        signal.throwIfAborted()
        const current = await api.renewal(session, renewal.id, signal)
        if (!current) throw new Error('换新记录暂不可用')
        renewal = current
      }
      if (renewal.state === 'pending') {
        setActionFeedback({ owner, text: '接替会话仍在创建，可从会话菜单继续查看进度' })
        return
      }
      if (renewal.state === 'failed') throw new Error(renewal.error)
      if (selected.current === originalSelection || selected.current.session && keyOf(selected.current.session) === key) {
        choose({ session: renewal.session })
      }
      setActionFeedback({ owner, text: '已换新，交接记录已发到新会话' })
    } catch (error) {
      if (!signal.aborted) setActionFeedback({ owner, text: `换新未完成：${problem(error)}`, error: true })
    } finally {
      if (renewalRequests.get(key) === request) renewalRequests.delete(key)
      if (!signal.aborted) void refreshOverview().catch(() => {})
    }
  }
  async function renewTerminal(session: Session) {
    const key = keyOf(session)
    if (renewalRequests.has(key)) return
    const request = new AbortController()
    renewalRequests.set(key, request)
    const originalSelection = selected.current
    try {
      await api.renewTerminal(session, crypto.randomUUID(), request.signal)
      const currentSession = selected.current.session
      const sameSession = !!currentSession && keyOf(currentSession) === key
      if (selected.current === originalSelection || sameSession) {
        if (!sameSession) choose({ session })
        dock.open('terminal-screen')
      }
      setActionFeedback({ owner, text: '终端换新已开始' })
    } catch (error) {
      if (!request.signal.aborted) setActionFeedback({ owner, text: `换新未开始：${problem(error)}`, error: true })
    } finally {
      if (renewalRequests.get(key) === request) renewalRequests.delete(key)
    }
  }

  const title = row?.name ?? savedDraft?.title?.name ?? (selectedAI ? '新会话' : '会话')
  const awaiting = local.filter(item => {
    const target = localTarget(item)
    return item.mode === overview.mode && item.owner === owner && target && keyOf(target) === draftId &&
      !current?.queue.some(row => row.id === item.id) && !current?.messages.some(message => message.id === item.id)
  })
  const queued = (current ?? displayedConversation)?.queue.filter(item => item.state !== 'running' || !(current ?? displayedConversation)!.messages.some(message => message.id === item.id)) ?? []
  const queueRows: { id: string; item?: QueueItem; pending?: LocalMessage }[] = [
    ...queued.map(item => ({ id: item.id, item })),
    ...awaiting.map(pending => ({ id: pending.id, pending })),
  ]
  // 后端快照确认同一条消息后，才回收本地行；确认前保持同一个队列控件。
  useEffect(() => {
    if (!current || !local.length) return
    const confirmed = new Set([...current.queue.map(item => item.id), ...current.messages.map(message => message.id)])
    const done = local.filter(item => {
      const target = localTarget(item)
      return item.sentAt && item.mode === overview.mode && item.owner === owner && target &&
        keyOf(target) === keyOf(current.session) && confirmed.has(item.id)
    })
    if (!done.length) return
    const ids = new Set(done.map(item => item.id))
    setLocal(previous => previous.filter(item => !ids.has(item.id)))
    for (const item of done) void outgoing.remove(item.id)
  }, [current, local, overview.mode, owner])
  const scopedQueueEdit = queueEditing && writable && queueEditing.owner === owner && keyOf(queueEditing.target) === active ? queueEditing : undefined
  const editedQueueItem = scopedQueueEdit && queued.find(item => item.id === scopedQueueEdit.id)
  const inlineQueueEdit = scopedQueueEdit && editedQueueItem && !editedQueueItem.control ? scopedQueueEdit : undefined
  const closeQueueEdit = () => setQueueEditing(value => value === scopedQueueEdit ? undefined : value)
  const movable = queued.filter(item => item.editable && !item.editingUntil).map(item => item.id)
  const queuePlanning = overview.mode === 'native' && writable && displayedConversation
  useEffect(() => {
    closeQueueMenu()
    queuePress.cancel()
  }, [active, closeQueueMenu, owner, queuePress, writable])
  const activeQueueMenu = queueMenu?.owner === owner && queueMenu?.session === active ? queueMenu : undefined
  const menuQueueItem = writable && activeQueueMenu?.row && movable.includes(activeQueueMenu.row)
    ? queued.find(item => item.id === activeQueueMenu.row) : undefined
  const menuCommentItem = activeQueueMenu?.comment ? queued.find(item => item.id === activeQueueMenu.comment) : undefined
  const menuTargetItem = (activeQueueMenu?.watch ?? activeQueueMenu?.row)
    ? queued.find(item => item.id === (activeQueueMenu.watch ?? activeQueueMenu.row)) : undefined
  function queueCommentable(item: QueueItem) {
    return commentsAvailable && !item.control && (!item.legacy || item.legacy.kind === 'message')
  }
  function openQueueMenu(element: Element, queue: HTMLElement, point?: { x: number; y: number }) {
    if (!current || !active) return false
    const row = element.closest<HTMLElement>('.queue-row[data-queue-id]')
    const rowId = row?.dataset.queueId
    const queuedItem = rowId ? queued.find(item => item.id === rowId) : undefined
    // 评论走右键菜单，不再随悬停出按钮；只读演练里没有其它操作时也保留这一项。
    const comment = queuedItem && queueCommentable(queuedItem) ? queuedItem.id : undefined
    const item = writable && rowId && movable.includes(rowId) ? rowId : undefined
    const watch = writable && queuedItem && !queuedItem.control && !queuedItem.legacy
      ? queuedItem.id : undefined
    if (!item && !comment && !watch && !queuePlanning) return false
    const trigger = ((item || comment || watch) && row) || queue
    const rect = trigger.getBoundingClientRect()
    const position = point ?? { x: rect.left, y: rect.bottom + 4 }
    setQueueMenu({ session: active, owner, row: item, comment, watch,
      target: { id: item ?? comment ?? watch ?? 'queue', trigger, ...position, anchor: !!(item || comment || watch) || !point } })
    return true
  }
  function moveQueued(id: string, to: string) {
    if (!current || !writable) return
    const from = movable.indexOf(id)
    const destination = movable.indexOf(to)
    if (from < 0 || destination < 0 || destination >= movable.length || from === destination) return
    const next = [...movable]
    next.splice(from, 1); next.splice(destination, 0, id)
    void runAction(() => api.orderQueue(current.session, next))
  }
  // 手机浏览器不支持原生 HTML5 拖放：按住状态徽标拖动时用指针事件接管排序，桌面仍走原生拖放。
  const queueTouchDrag = useRef<{ id: string; x: number; y: number; active: boolean; to?: string } | undefined>(undefined)
  function beginQueueTouch(event: PointerEvent<HTMLElement>, id: string) {
    if (event.pointerType === 'mouse') return
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* 合成事件没有活动指针 */ }
    queueTouchDrag.current = { id, x: event.clientX, y: event.clientY, active: false }
  }
  function moveQueueTouch(event: PointerEvent<HTMLElement>) {
    const drag = queueTouchDrag.current
    if (!drag) return
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 8) return
      drag.active = true
      queuePress.cancel()
      setQueueDrag({ from: drag.id })
    }
    const hit = document.elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('.queue-row[data-queue-id]')?.dataset.queueId
    const to = hit && hit !== drag.id && movable.includes(hit) ? hit : undefined
    drag.to = to
    const after = to ? movable.indexOf(drag.id) < movable.indexOf(to) : undefined
    setQueueDrag(previous => {
      if (!to) return previous?.to ? { from: drag.id } : previous
      return previous?.to === to && previous.after === after ? previous : { from: drag.id, to, after }
    })
  }
  function endQueueTouch(event: PointerEvent<HTMLElement>, commit: boolean) {
    const drag = queueTouchDrag.current
    if (!drag) return
    queueTouchDrag.current = undefined
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* 已释放 */ }
    if (!drag.active) return
    setQueueDrag(undefined)
    if (commit && drag.to) moveQueued(drag.id, drag.to)
  }
  const filtered = overview.sessions.filter(item => !item.archived && !archiving.has(keyOf(item)))
  /** 「仅看当天会话」按本地时区算当天零点；最新更新时间在零点前的分组行不显示。 */
  const todayStart = new Date().setHours(0, 0, 0, 0)
  const archiveRevision = JSON.stringify([overview.archiveCounts, overview.sessions.filter(item => item.archived)
    .map(item => [keyOf(item), item.folder, item.name, item.updatedAt])])
  const groupNames = new Map(overview.folders.map(group => [group.id, group.name]))
  const activeFolders = overview.folders.filter(group => categoryOf(group) === 'current')
  const folderOwnerNames = useFolderOwnerNames(overview.mode, overview.viewer, activeFolders)
  const terminalGroups = overview.folders.filter(group => categoryOf(group) === 'terminal')
  const hiddenCategory = category === 'automatic' ? '自动' : category === 'archive' ? '归档' : undefined
  const currentSidebarMenu = sidebarMenu && sidebarMenu.owner === owner && (sidebarMenu.kind === 'header' || category === 'current')
    ? sidebarMenu : undefined
  const contextFolder = currentSidebarMenu?.kind === 'folder'
    ? activeFolders.find(folder => folder.id === currentSidebarMenu.target.id && !preferences.isFolderHidden(folder)) : undefined
  const contextDraft = currentSidebarMenu?.kind === 'draft'
    ? visibleDrafts.find(draft => keyOf(draft) === currentSidebarMenu.target.id) : undefined
  const canAddFolder = (overview.mode === 'demo' || overview.mode === 'native') && !!available.length && !overview.viewer?.actual

  const [activityPreferences, saveActivityPreferences] = useActivityPreferences()
  const sidebarActivity = useSidebarActivity(activityPreferences.kind,
    loaded && !archive && !routedDevice && overview.mode !== 'recovery' ? `${overview.mode}/${owner ?? ''}` : undefined)
  const sidebarOutput = useSidebarOutput(loaded && !archive && !routedPeer && !routedDevice && dock.isOpen('web') &&
    (overview.mode === 'native' || overview.mode === 'demo') && filtered.some(session => session.status === 'busy')
    ? `${overview.mode}/${owner ?? ''}` : undefined)
  /** 分组视图和置顶视图共用一条会话行；置顶只增删收集标记，不改分组内拖动和层级。 */
  function renderSessionRow(session: Session, group: Folder, depth: number, hasChildren: boolean, movable: boolean,
    axis?: { from: number; to: number }, pinnedOrder = false) {
    const id = keyOf(session)
    const editable = group.writable && !session.liveTerminal
    const drag = movable ? pinnedOrder ? {
      drop: pinnedDrag.edge(session), dragging: pinnedDrag.dragging(session) || undefined,
      handlers: pinnedDrag.events(session), begin: (event: DragEvent) => pinnedDrag.begin(event, session),
      clear: pinnedDrag.clear,
    } : {
      drop: catalogDrag.edge(group, session), dragging: catalogDrag.dragging(group, session) || undefined,
      handlers: catalogDrag.events(group, session),
      begin: (event: DragEvent) => catalogDrag.begin(event, { kind: 'session', session }), clear: catalogDrag.clear,
    } : undefined
    return <SessionRow session={session} depth={depth} hasChildren={hasChildren} folded={folded.has(id)}
      selected={id === active} editable={editable} renaming={editable && isRenaming('session', id)}
      movable={movable} axis={axis} spans={sidebarActivity.spans[id]}
      running={activityPreferences.kind === 'turn' && session.status === 'busy'}
      spinTokens={activityPreferences.spin} output={sidebarOutput.output[id]}
      titleDetail={archive ? session.cwd : undefined} href={selectionHref({ session })} drag={drag}
      toggleFold={() => setFolded(value => {
        const next = new Set(value)
        if (!next.delete(id)) next.add(id)
        return next
      })}
      startRename={() => startRename('session', id)}
      rename={name => finishRename(session.name, name, next => api.rename(session, next),
        value => setOverview(view => ({
          ...view, sessions: view.sessions.map(item => keyOf(item) === id ? { ...item, name: value } : item),
        })))}
      openMenu={(trigger, point) => openSessionMenu(session, trigger, point)}
      choose={() => choose({ session })} prefetch={() => prefetchConversation(session)}
      archive={() => void archiveSession(session)} />
  }
  const sidebar = <SessionSidebar loaded={loaded} category={category} terminalGroups={terminalGroups}
    hiddenCategory={hiddenCategory} categoryMenuOpen={!!categoryMenu} compact={dock.compact}
    offline={offlineNotice}
    viewer={overview.viewer} scrollRef={sidebarOutput.element} press={sidebarPress}
    onCategory={setCategory}
    onCategoryMenu={(trigger, point) => setCategoryMenu({ id: 'session-categories', ...point, trigger, anchor: true })}
    onClose={() => dock.close('web')}
    onOpenIdentity={() => setShowIdentity(true)}
    onExitIdentity={() => { setViewAs(undefined); location.reload() }}
    onBackgroundMenu={(trigger, point) => openSidebarMenu('background', 'sidebar', trigger, point)}
    onHeaderMenu={loaded && overview.mode !== 'recovery'
      ? (trigger, point) => openSidebarMenu('header', 'sidebar', trigger, point) : undefined}>
          {!loaded && <p className="aside-empty">读取会话…</p>}
          {loaded && <ArchiveSidebar key={`${overview.mode}/${owner ?? ''}`} enabled={archive} revision={archiveRevision} counts={overview.archiveCounts}
            peers={overview.archivePeers} activePeer={routedPeer} choosePeer={choosePeer}
            selected={row?.archived ? row : undefined} groups={groupNames} choose={session => choose({ session })} menu={openSessionMenu} />}
          {!archive && category !== 'pinned' && overview.folders.map(group => {
            const web = categoryOf(group) === 'current'
            const allMembers = filtered.filter(item => item.folder === group.id)
            const members = preferences.todayOnly ? allMembers.filter(item => item.updatedAt >= todayStart) : allMembers
            const rows = sessionRows(members, folded)
            const drafts = visibleDrafts.filter(draft => draft.folder === group.id)
            const limit = web ? folderLimit(group) : 0
            const expansion = shownMore[group.id]
            const extra = expansion?.limit === limit ? expansion.extra : 0
            const shown = visibleSessionRows(rows, limit ? limit + extra : 0,
              row => keyOf(row.session) === active || keyOf(row.session) === draftParent)
            if (categoryOf(group) !== category || (web && preferences.isFolderHidden(group))) return null
            const arrange = group.writable
            const manage = arrange && (!owner || group.permission === 'manage')
            const collapsed = preferences.collapsed.has(group.id)
            const editingGroup = manage && isRenaming('folder', group.id)
            const count = members.length + drafts.length
            const total = allMembers.length + drafts.length
            const label = web ? folderTitle(group, folderOwnerNames, overview.viewer) : group.name
            const permissionLabel = group.permission === 'read' ? '只读' : group.permission === 'edit' ? '可编辑' : '可管理'
            const rowId = `folder-sessions-${group.id}`
            const newHarness = preferredHarness(group)
            const colors = palette.get(group.id)
            const axis = activityAxis(members.map(session => sidebarActivity.spans[keyOf(session)]), activityPreferences.hours, sidebarActivity.now)
            return <SessionGroupView key={group.id} group={group} web={web} label={label}
              permissionLabel={permissionLabel} arrange={arrange} manage={manage} collapsed={collapsed}
              editingGroup={editingGroup} todayOnly={preferences.todayOnly} count={count} total={total}
              rowId={rowId} newHarness={newHarness} available={available}
              savingNew={!!savingHarnesses[`${owner ?? ''}/${group.id}`]} colors={colors} shown={shown} drafts={drafts}
              headDrag={{ edge: catalogDrag.edge(group), dragging: catalogDrag.dragging(group) || undefined,
                events: catalogDrag.events(group),
                begin: event => { if (arrange && !editingGroup) catalogDrag.begin(event, { kind: 'folder', folder: group.id }) },
                clear: catalogDrag.clear }}
              listDrop={catalogDrag.zone(group)} listEvents={catalogDrag.groupEvents(group)}
              showActions={arrange || legacyClaudeFolder(group)}
              onToggleCollapsed={() => preferences.toggleCollapsed(group.id)}
              onStartRename={() => startRename('folder', group.id)}
              onFinishRename={name => finishRename(group.name, name, next => api.updateFolder(group.id, next),
                value => setOverview(view => ({
                  ...view, folders: view.folders.map(item => item.id === group.id ? { ...item, name: value } : item),
                })))}
              onOpenMenu={(trigger, point) => openSidebarMenu('folder', group.id, trigger, point)}
              onRemove={() => setFolderEdit({ folder: group, remove: true })}
              onSelectHarness={ai => chooseFolderHarness(group, ai, manage)}
              onCreate={ai => newDraft(group, null, ai)}
              onLoadMore={() => setShownMore(previous => ({ ...previous, [group.id]: { limit, extra: extra + limit } }))}
              renderRow={(session, depth, hasChildren) => renderSessionRow(session, group, depth, hasChildren, arrange, axis)}
              renderDraft={(draft, depth) => draftRow(draft, depth, group.writable)} />
          })}
          {loaded && !archive && category === 'pinned' && (() => {
            // 置顶视图只收集置顶会话：父会话没置顶时，已置顶的子会话作为根显示；
            // 父子都置顶时沿用同一棵树，保证直属关系能看出来。
            const pinnedSessions = filtered.filter(item => item.pinned)
              .sort((left, right) => (left.pinnedRank ?? Number.MAX_SAFE_INTEGER) - (right.pinnedRank ?? Number.MAX_SAFE_INTEGER) ||
                right.updatedAt - left.updatedAt)
            const rows = sessionRows(pinnedSessions, folded)
            const axis = activityAxis(pinnedSessions.map(session => sidebarActivity.spans[keyOf(session)]),
              activityPreferences.hours, sidebarActivity.now)
            return <SessionPinnedView count={pinnedSessions.length} rows={rows} groups={overview.folders}
              listEvents={pinnedDrag.groupEvents()}
              renderRow={(session, group, depth, hasChildren) => renderSessionRow(session, group, depth, hasChildren,
                group.writable, axis, true)} />
          })()}
          {loaded && category === 'automatic' && !overview.folders.some(group => categoryOf(group) === 'automatic') &&
            <p className="aside-empty">暂无自动会话</p>}
  </SessionSidebar>
  const sideAvailable = !!current?.sideAvailable && writable
  const [preferredResource, setPreferredResource] = useState<ResourceTool>()
  const [resourceDetail, setResourceDetail] = useState<HTMLDivElement | null>(null)
  const [resourceOutline, setResourceOutline] = useState<HTMLDivElement | null>(null)
  const dockedResources = canDockHostedResources && overview.hostedSessionResources
  const resourceSession = dockedResources && productionHost && window.parent !== window &&
    overview.viewer?.superuser && owner && displayedConversation && (displayedConversation.session.ai === 'codex' || displayedConversation.session.ai === 'claude-code')
    ? { ai: displayedConversation.session.ai as 'codex' | 'claude-code', id: displayedConversation.session.id, owner } : undefined
  const resourceTool = resourceSession && (preferredResource && dock.isOpen(preferredResource)
    ? preferredResource : resourceTools.findLast(tool => dock.isOpen(tool)))
  const viewingDocument = !!resourceTool && !dock.compact
  const outlineOpenedForResource = useRef(false)
  const alignResourceOutline = useEffectEvent(() => {
    if (viewingDocument && !dock.isOpen('md-outline')) {
      outlineOpenedForResource.current = true
      dock.open('md-outline', true)
    } else if (!viewingDocument && outlineOpenedForResource.current) {
      outlineOpenedForResource.current = false
      if (!dock.compact) dock.close('md-outline')
    }
  })
  useEffect(() => alignResourceOutline(), [viewingDocument])
  const outline = resourceSession && <div className="dock-resource-outline" ref={setResourceOutline} hidden={!viewingDocument} />
  const agentsOpen = dock.isOpen('session-agents')
  const agentRows = useMemo(() => {
    if (!agentsOpen || !displayedConversation || displayedConversation.session.ai !== 'claude-code') return displayedConversation?.agents
    const recent = claudeAgentEvidence(displayedConversation.messages)
    const evidence = earlierHistory ? mergeAgentEvidence(recent, claudeAgentEvidence(earlierHistory.messages)) : recent
    return mergeAgentEvidence(displayedConversation.agents ?? [], evidence)
  }, [agentsOpen, displayedConversation, earlierHistory])
  const notes = row && !row.liveTerminal && displayedConversation ? { data: displayedConversation, writable: cardsWritable,
    hosted: productionHost || location.pathname.startsWith('/cluster/lingnet-preview'),
    changed: () => current ? refresh(current.session, true) : Promise.resolve() } : undefined
  const unavailableTool = (tool: SessionTool, reason: string) =>
    <UnavailableTool tool={tool} reason={reason} close={() => dock.close(tool)} />
  // 评论收藏是工作区工具，不跟当前会话状态走；宿主不再提供顶部导航，正式入口也要能直接打开。
  const showToolbar = !productionHost || collectionAvailable || overview.peerManagement ||
    overview.combinationManagement || (row && !row.liveTerminal)
  // 工作区级操作（评论收藏、节点通讯录、组合供应、在线状态）默认在左栏；会话级操作留在右栏。
  const workspaceActions = showToolbar && <div className="workspace-actions">
          {collectionAvailable && <button type="button" className="icon" aria-label="评论收藏" title="评论收藏"
            onClick={() => setCollection({ owner })}><Star size={17} /></button>}
          {overview.peerManagement && <button type="button" className="icon" aria-label="节点通讯录" title="节点通讯录"
            onClick={() => setPeerPanel({ owner })}><Waypoints size={17} /></button>}
          {overview.combinationManagement && <button type="button" className="icon" aria-label="供应管理" title="供应管理"
            onClick={() => setSupplierPanel({ owner })}><KeyRound size={17} /></button>}
          {overview.combinationManagement && <button type="button" className="icon" aria-label="组合供应设置" title="组合供应设置"
            onClick={() => setCombinationPanel({ owner })}><Settings2 size={17} /></button>}
        </div>
  const conversationActions = showToolbar && <div className="conversation-actions">
          {touchPointer && row && (!row.liveTerminal || row.terminalInput) && <button type="button" className="icon" aria-label="会话操作" aria-haspopup="menu" title="会话操作" onClick={event => {
            openSessionMenu(row, event.currentTarget, undefined, event.detail === 0)
          }}><MoreHorizontal size={19} /></button>}
          {!dockedResources && productionHost && window.parent !== window && overview.viewer?.superuser && row && (row.ai === 'codex' || row.ai === 'claude-code') &&
            <button type="button" className="icon" aria-label="工程资源" title="工程技能、指令和记忆" onClick={() => {
              window.parent.postMessage({ type: 'lingnet:session-resources', ai: row.ai, id: row.id }, location.origin)
            }}><BookOpen size={17} /></button>}
        </div>
  const panels: Partial<Record<SessionTool, ReactNode>> = {
    web: sidebar,
    ...sessionPanels({ dock, owner, conversation: displayedConversation, session: row, terminal: !!row?.liveTerminal,
      writable, earlier: earlierHistory, scopeKey: draftKey,
      sideAvailable, sideSession: sideAvailable ? displayedConversation?.session : undefined,
      documents: !!overview.sessionDocuments, documentRoots: overview.documentRoots,
      documentWritable: !!overview.sessionDocumentsWritable, pinnedCwd, viewingDocument, outline,
      terminalSession, terminalDisplay,
      resources: resourceSession ? { session: resourceSession, compact: dock.compact, active: resourceTool,
        detail: resourceDetail, outline: resourceOutline, register: registerResourceLeave,
        focus: tool => setPreferredResource(tool) } : undefined,
      hosted: productionHost || location.pathname.startsWith('/cluster/lingnet-preview'), agentRows, mutate: runAction,
      openTrigger: request => {
        if (displayedConversation) setTriggerTarget({ target: displayedConversation.session, owner, ...request })
      },
      notes, jumpExcerpt: id => {
      if (!notes) return
      setJump({ id, key: keyOf(notes.data.session) })
      closeMobile()
    } }),
  }

  if (routedDevice) return <main className="workspace peer-device-page">
    {overview.peerManagement ? <PeerDirectory mode={overview.peerManagement} embedded close={() => choose(selected.current, true)}
      openSession={session => choose({ session })} />
      : loaded ? <p>当前账号的节点管理不可用。</p> : <p role={error ? 'alert' : 'status'}>{error || '正在加载设备设置'}</p>}
  </main>

  return <main className={`workspace${productionHost ? ' hosted-workspace' : ''}`}>
    <SessionWorkbench dock={dock} panels={panels} leadingActions={workspaceActions} actions={conversationActions} viewingDocument={viewingDocument}
      outlineTitle={viewingDocument ? '文档目录' : undefined}
      onSelectTool={tool => { if ((resourceTools as SessionTool[]).includes(tool)) setPreferredResource(tool as ResourceTool) }}
      documentPanel={resourceSession && <section className="dock-resource-document" hidden={!viewingDocument}
        aria-label={resourceTool ? resourceTitle(resourceTool) + '文档' : '工程文档'}>
        {resourceTool && <header><strong>{resourceTitle(resourceTool)}</strong><button type="button" className="icon" aria-label="返回会话"
          onClick={() => resourceTools.forEach(tool => dock.close(tool))}><X size={16} /></button></header>}
        <div className="dock-resource-target" ref={setResourceDetail} />
      </section>}>
      {routedPeer ? <section className="conversation archive-peer-conversation" aria-label="工程会话">
        {overview.archivePeers?.some(thread => thread.key === routedPeer) ?
          <PeerHistory key={JSON.stringify([owner, routedPeer])} initialPeer={routedPeer} token=""
            archiveOnly={!overview.peerManagement} canSendPath={!!overview.documentRoots?.length}
            onBack={() => choose({})} onRead={refreshOverview} />
          : <p role="status">{loaded ? '此节点消息会话不可用' : '正在读取节点消息会话'}</p>}
      </section> : <section ref={conversationElement} className="conversation" aria-label={title}>
        {!productionHost && <header className="conversation-head">
          <div className="conversation-title"><h1 onMouseEnter={event => showOverflowTitle(event.currentTarget)}>{title}</h1>{selectedAI && <span title={pinnedCwd}>
            {displayedConversation?.session.legacyPermissionMode &&
              `运行权限 ${permissionModeLabel(displayedConversation.session.legacyPermissionMode)} · `}
            {harnessLabel[selectedAI]}{folder ? ` · ${folder.name}` : ''}{pinnedCwd && ` · ${directoryName(pinnedCwd)}`}
            {(row?.liveTerminal || folder?.source === 'terminal' || folder?.source === 'automatic') && !row?.terminalInput && ' · 只读'}
          </span>}</div>
          {!canCompose && displayedConversation && (displayedConversation.supplierQuota || !!displayedConversation.combinationQuota?.length) &&
            <SupplierQuota key={keyOf(displayedConversation.session)} session={displayedConversation.session} direct={!!displayedConversation.supplierQuota}
              rows={quotaRows(suppliers, sessionSupplier, displayedConversation.combinationQuota)}
              refresh={() => current ? refresh(current.session, true) : Promise.resolve()} />}
          {overview.mode === 'demo' && <span className="mode-label">{overview.legacyWriteRehearsal ? '写入演练 · 投递禁用' : '隔离演示'}</span>}
          {overview.mode === 'compatibility' && <span className="mode-label">{overview.legacyClaude ? 'Claude Code 共用会话' : '旧版只读对照'}</span>}
          {overview.mode === 'recovery' && <span className="mode-label">{overview.aclRehearsal ? '权限映射演练 · 只读' : '恢复演练 · 只读'}</span>}
          {overview.mode === 'native' && !productionHost && <span className="mode-label">{overview.legacyHostedTakeover ? '原生接管演练' : '独立 harness 预览'}</span>}
        </header>}
        <Thread draftKey={draftKey} conversation={displayedConversation} jump={jump?.key === active ? jump : undefined} selected={!!active} draft={!!selection.draft}
          documentRoots={overview.documentRoots} replyWebRoutes={overview.replyWebRoutes}
          imageStyle={preferences.imageStyle}
          onEarlierHistory={observeEarlierHistory}
          onStop={writable || legacyClaudeCompose ? () => current && void runAction(() => api.stop(current.session)) : undefined}
          onToolDecision={(writable || legacyClaudeCompose) && current?.turn
            ? (turnId, id, allow) => void runAction(() => api.decideTool(current.session, turnId, id, allow)) : undefined}
          onToolAnswer={writable && current?.turn
            ? (turnId, id, answers) => runAction(() => api.answerTool(current.session, turnId, id, answers)) : undefined}
          onComments={commentsAvailable ? openComments : undefined}
          onFavorite={current && folder?.writable && collectionAvailable && overview.mode !== 'recovery'
            ? (id, value) => runAction(() => api.setFavorite(current.session, id, value)) : undefined}
          onQuote={canCompose && current ? (item, selection) => messageComposer.current?.quote(item, selection) : undefined}
          onDuplicate={canCompose && current ? item => messageComposer.current?.duplicate(item) : undefined}
          onBranch={canCompose && current ? item => branchDraft(current.session, item) : undefined}
          branches={branchChildren} branchOrigin={branchOrigin}
          onExcerpt={cardsWritable && overview.mode !== 'compatibility' && current && !current.session.liveTerminal ? (item, remove) => {
            if (remove) return runAction(() => api.removeExcerpt(current.session, item.id))
            dock.open('session-excerpts')
            return runAction(() => api.saveExcerpt(current.session, item.id, item.text || '（无文字内容）'))
          } : undefined} />
        {terminalSession?.terminalInput && <TerminalActions key={terminalComposerScope(terminalSession, owner)}
          session={terminalSession} owner={owner} display={terminalDisplay.view} displayError={terminalDisplay.error}
          refresh={terminalDisplay.refresh} showScreen={() => dock.open('terminal-screen')} />}
        {(awaiting.length > 0 || queued.length > 0 || current?.queuePaused || current?.queuePlan ||
          (showLegacyDiagnostics && (current?.legacyOutbox?.failedTurn || current?.hasLegacyCheckpoint))) && <div className={inlineQueueEdit ? 'queue queue-editing' : 'queue'}
          ref={queueRef} aria-label="消息队列"
          tabIndex={queuePlanning ? -1 : undefined}
          onContextMenu={event => {
            if (event.nativeEvent.isTrusted) queuePress.nativeContextMenu()
            if (event.defaultPrevented || !(event.target instanceof Element)) return
            const text = event.target.closest('.queued-text')
            if (event.target.closest(queueInteractive) || (text && selectedQueueText(text))) { closeQueueMenu(); return }
            if (openQueueMenu(event.target, event.currentTarget, { x: event.clientX, y: event.clientY })) event.preventDefault()
          }}
          onKeyDown={event => {
            if (event.key !== 'ContextMenu' && (event.key !== 'F10' || !event.shiftKey)) return
            if (event.target instanceof HTMLElement && !event.target.closest(queueInteractive) &&
                openQueueMenu(event.target, event.currentTarget)) event.preventDefault()
          }}
          onTouchStart={event => {
            // 只读演练也能长按看批注；其它操作仍由 openQueueMenu 按权限过滤。
            if ((writable || commentsAvailable) && event.target instanceof Element && !event.target.closest(queueInteractive + ', .queued-text')) {
              queuePress.touchStart(event.nativeEvent)
            }
          }}
          onTouchMove={event => queuePress.touchMove(event.nativeEvent)} onTouchEnd={queuePress.cancel} onTouchCancel={queuePress.cancel}
          onClickCapture={queuePress.click} onDoubleClickCapture={queuePress.doubleClick}>
          {displayedConversation && overview.mode === 'native' && <QueuePlanPanel key={keyOf(displayedConversation.session)} conversation={displayedConversation}
            editable={writable} action={queueAction} />}
          {current?.queuePaused && <div className="queue-paused" role="status">
            <span>队列已暂停</span>
            {(writable || legacyClaudeCompose) && <button type="button"
              onClick={() => void runAction(() => api.pauseQueue(current.session, false))}>继续</button>}
          </div>}
          {showLegacyDiagnostics && displayedConversation?.legacyOutbox?.failedTurn &&
            <p className="queue-error" role="status">旧版有未完成轮次，已保留对账状态。</p>}
          {showLegacyDiagnostics && displayedConversation?.hasLegacyCheckpoint &&
            <LegacyCheckpointPanel key={keyOf(displayedConversation.session)} target={displayedConversation.session} />}
          {queueRows.map(row => {
            const pending = row.pending
            if (pending) {
              const failed = !!pending.failure
              const body = withoutImageMarkers(pending.text).trim()
              return <div className={`queue-row queue-row-pending${failed ? ' queue-row-failed' : ''}`} key={pending.id}
                data-queue-id={pending.id}>
                <span className="queued-state" title={pending.failure ??
                  (pending.sentAt ? '后端已接收，等待队列快照确认' : '消息已保存在浏览器待发队列')}>
                  {failed ? '发送失败' : pending.sentAt ? '发送中' : '待发送'}</span>
                <div className="queue-content">
                  <div className="queued-message-line">
                    {body && <span className="queued-text">{body}</span>}
                    {!!pending.files.length && <div className="queued-file-list" role="group" aria-label="排队附件">
                      {pending.files.map((file, index) => <QueuedAttachment key={`${file.name}-${index}`} file={file} />)}
                    </div>}
                  </div>
                  {pending.failure && <span className="queue-error">{pending.failure}</span>}
                </div>
                {writable && <button type="button" className="plain queue-review queue-guide" disabled
                  title="等待消息同步后可引导">引导</button>}
                {failed && <button type="button" className="icon" aria-label="重试待发消息"
                  onClick={() => void outgoing.setFailure(pending.id, undefined).then(() => outgoing.all()).then(items => {
                    setLocal(items)
                    return flush()
                  }).catch(e => setError(problem(e)))}><RotateCcw size={14} /></button>}
                <button type="button" className="icon" aria-label="移除待发消息"
                  disabled={!!pending.sentAt && !failed} title={pending.sentAt && !failed ? '等待消息同步后可用' : undefined}
                  onClick={() => void outgoing.remove(pending.id).then(() => outgoing.all()).then(setLocal)}><X size={14} /></button>
              </div>
            }
            const item = row.item!
            if (!displayedConversation) return null
            const messageEditing = inlineQueueEdit?.id === item.id ? inlineQueueEdit : undefined
            const editable = writable && !messageEditing && movable.includes(item.id)
            const reorderable = editable && movable.length > 1
            const pause = item.control?.kind === 'pause' ? item.control : undefined
            const blocking = !!pause && displayedConversation.queue[0]?.id === item.id
            const reason = displayedConversation.queuePlan?.reasons && Object.hasOwn(displayedConversation.queuePlan.reasons, item.id) ? displayedConversation.queuePlan.reasons[item.id] : undefined
            const controlEditable = !(item.control?.kind === 'model' && item.control.runtime && !item.control.runtime.captured)
            const editQueueItem = !pause && !editedQueueItem && editable && controlEditable
              ? () => setQueueEditing({ target: current!.session, id: item.id, owner }) : undefined
            const controlSummary = item.control ? controlLabel(item.control, suppliers) : undefined
            const guideCandidate = writable && item.state === 'pending' && !item.goalContinuation && !item.priorityGuide && !item.control && !item.legacy && !item.retryAt
              && !item.editingUntil && (!item.notBefore || item.notBefore <= Date.now())
            const guideReady = !!(current?.turn?.steerable || current?.turn?.interruptible || current?.canGuideInterruptedTurn)
            const body = item.goalContinuation ? '目标继续推进' : controlSummary ??
              (item.legacy?.kind === 'model' ? '模型切换（旧版设置）' : withoutImageMarkers(item.text).trim())
            return <div className={`queue-row${item.state === 'failed' || item.state === 'uncertain' ? ' queue-row-failed' : ''}${pause ? ' queue-pause' : ''}`}
              data-blocking={blocking || undefined}
              data-queue-dragging={queueDrag?.from === item.id || undefined}
              data-queue-drop={queueDrag?.to === item.id ? queueDrag.after ? 'after' : 'before' : undefined}
              key={item.id} data-queue-id={item.id} tabIndex={editable ? 0 : undefined}
              onDragOver={event => {
                if (writable && movable.includes(item.id) && event.dataTransfer.types.includes(queueDragType)) {
                  event.preventDefault(); event.dataTransfer.dropEffect = 'move'
                  const from = queueDrag?.from
                  // 向下拖是落到目标行之后，向上拖是之前；指示线跟随真实落点，而不是固定画在行上边。
                  if (from && from !== item.id) {
                    const after = movable.indexOf(from) < movable.indexOf(item.id)
                    setQueueDrag(previous => previous?.to === item.id && previous.after === after ? previous : { from, to: item.id, after })
                  }
                }
              }} onDragLeave={event => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
                  setQueueDrag(previous => previous?.to === item.id ? { from: previous.from } : previous)
              }} onDrop={event => {
                if (!event.dataTransfer.types.includes(queueDragType)) return
                event.preventDefault(); setQueueDrag(undefined)
                moveQueued(event.dataTransfer.getData(queueDragType), item.id)
              }}>
              <span className="queued-state" draggable={reorderable}
                onPointerDown={reorderable ? event => beginQueueTouch(event, item.id) : undefined}
                onPointerMove={reorderable ? moveQueueTouch : undefined}
                onPointerUp={reorderable ? event => endQueueTouch(event, true) : undefined}
                onPointerCancel={reorderable ? event => endQueueTouch(event, false) : undefined}
                onDragStart={event => {
                  event.dataTransfer.setData(queueDragType, item.id)
                  event.dataTransfer.effectAllowed = 'move'
                  setQueueDrag({ from: item.id })
                }} onDragEnd={() => setQueueDrag(undefined)}
                title={[item.error,
                  !item.control && !item.legacy && !item.error && item.state === 'pending' && !messageEditing && !item.editingUntil && !item.retryAt && !item.notBefore
                    ? `排队中，加入于 ${new Date(item.createdAt).toLocaleString()}` : undefined,
                  item.notBefore ? `${queueTime.format(item.notBefore)} 发送` : undefined,
                  item.supplier && !(item.control?.kind === 'model' && item.control.runtime?.captured)
                    ? `供应 ${suppliers.find(s => s.id === item.supplier)?.label ?? item.supplier}` : undefined,
                  item.effort ? `思考强度：${effortLabel(item.effort)}` : undefined,
                  item.sandbox ? `权限：${permissionModeLabel(item.sandbox)}` : item.runnerDefaultPermission ? '运行器默认权限' : undefined,
                  item.codexPlan ? '计划模式' : undefined,
                  reorderable ? '拖动排序' : undefined,
                ].filter(Boolean).join('\n') || undefined}>
                {item.legacy ? { pending: '旧版待发', failed: '旧版未送达', uncertain: '旧版待确认' }[item.legacy.state] :
                { pending: pause ? '暂停' : item.control ? '模型' : item.notBefore && item.notBefore > Date.now() ? '定时' : shortSessionTime(item.createdAt) || '排队',
                  running: '运行中', failed: '未送达', uncertain: '待确认' }[item.state]}</span>
              <div className="queue-content">
                {messageEditing ? <QueueEditor target={messageEditing.target} id={item.id} inline="message" initial={item}
                  scope={draftScope} restored={messageEditing.restored} close={closeQueueEdit} changed={refreshQueueEdit}
                  report={setError} /> : pause ?
                <QueuedPause key={JSON.stringify([owner, active])} target={displayedConversation.session} id={item.id}
                  resumeAt={pause.resumeAt} writable={writable} editable={editable} changed={refreshQueueEdit} /> :
                  <div className="queued-message-line">
                    {body && <span className={`queued-text${editQueueItem ? ' editable' : ''}`}
                      title={[controlSummary ?? withoutImageMarkers(item.text).trim(), reason && `AI 排程：${reason}`].filter(Boolean).join('\n') || undefined}
                      onMouseDown={editQueueItem ? event => { if (event.button === 0 && event.detail === 2) event.preventDefault() } : undefined}
                      onDoubleClick={editQueueItem ? event => {
                        event.preventDefault()
                        if (selectedQueueText(event.currentTarget)) window.getSelection()?.removeAllRanges()
                        editQueueItem()
                      } : undefined}>{body}</span>}
                    {!!item.attachments?.length && <div className="queued-file-list" role="group" aria-label="排队附件">
                      {item.attachments.map(file => <QueuedAttachment key={file.id} file={file} />)}
                    </div>}
                  </div>}
                {!messageEditing && item.planSources && <PlanSources sources={item.planSources} />}
                {item.error && <span className="queue-error">{item.error}</span>}
                {writable && item.modelBlocked && (suppliers.length > 0 || item.supplier) && <SupplierSelect suppliers={suppliers}
                  supplier={item.supplier} label={item.modelBlocked === 'login' ? '切换本会话供应并重试' : '更换待发供应并重试'}
                  change={supplier => void runAction(() => api.changeQueuedSupplier(current!.session, item.id, supplier))} />}
                {writable && item.modelBlocked && catalogFor(item.supplier) && <ModelSelect catalog={catalogFor(item.supplier)!} model={item.model}
                  label={item.modelBlocked === 'login' ? '切换本会话模型并重试' : '更换待发模型并重试'}
                  change={model => void runAction(() => api.changeQueuedModel(current!.session, item.id, model))} />}
                {writable && item.modelBlocked && item.effort && <button type="button"
                  onClick={() => void runAction(() => api.resetQueuedEffort(current!.session, item.id))}>改用默认思考强度并重试</button>}
              </div>
              {guideCandidate && <button type="button" className="plain queue-review queue-guide" disabled={!guideReady}
                title={guideReady ? undefined : '等待当前轮次同步后可引导'}
                onClick={() => void runAction(() => current!.turn
                  ? api.steerQueued(current!.session, item.id, current!.turn.id, current!.turn.interruptible)
                  : api.guideInterruptedTurn(current!.session, item.id))}>
                {current?.turn?.interruptible ? '中断并引导' : '引导'}</button>}
              {(writable || legacyClaudeCompose) && item.state === 'failed' && !item.goalContinuation && <button className="icon" title="重试" aria-label="重试" onClick={() => void runAction(() => api.retry(current!.session, item.id))}><RotateCcw size={14} /></button>}
              {writable && item.deliveryEvidence?.decisions.length ? <button type="button" className="plain queue-review"
                onClick={() => setReview({ target: current!.session, id: item.id, owner, evidence: item.deliveryEvidence! })}>核对投递</button> : null}
              {(writable || legacyClaudeCompose || !!item.legacy) && !messageEditing && !item.editingUntil && <button
                title={item.control?.kind === 'pause' ? '删除暂停器并立即继续' : item.control ? '删除模型切换' : '删除'}
                className={`icon${item.control ? ' queue-control-remove' : ''}`}
                disabled={item.state === 'uncertain' || item.state === 'running'}
                aria-label={item.control?.kind === 'pause' ? '删除暂停器并立即继续' : item.control ? '删除模型切换' : item.retryAt ? '取消自动续接' : item.legacy ? '移除旧版待发消息' : '移除排队消息'}
                onClick={() => void runAction(() => api.removeQueued(current!.session, item.id))}><X size={14} /></button>}
            </div>
          })}
        </div>}
        {current && <QueueEditRecovery key={'queue-edit/' + draftScope + keyOf(current.session)} scope={draftScope} target={current.session}
          queue={current.queue} writable={writable} online={online} editing={scopedQueueEdit?.id} changed={refreshQueueEdit}
          restore={restored => setQueueEditing({ target: current.session, id: restored.item, owner, restored })} />}
        {draftKey && canCompose && selectedAI && attachmentsScope === draftScope && <Composer key={draftKey} draftKey={draftKey}
          previousDraftKey={previousDraftKey} selection={selection} messageComposer={messageComposer}
          draftFiles={unsentFiles.current.get(draftKey)} onDraftFiles={files => saveDraftAttachments(draftKey, files)}
          ai={selectedAI} native={overview.mode === 'native'} legacyClaude={legacyClaudeCompose} submit={submit} defaultCatalog={defaultCatalog} reopenArchived={reopenArchived}
          compact={dock.compact} running={!!current?.turn} promptSuggestion={!awaiting.length && !current?.turn && !current?.queue.length ? displayedConversation?.promptSuggestion : undefined}
          legacyTurnStyle={owner && productionHost ? selection.session : undefined}
          contextUsage={current && latestContextUsage(current)}
          steerTurn={!current?.continuationPermission && (current?.turn?.steerable || current?.turn?.interruptible) ? current.turn.id : undefined}
          steerInterrupt={current?.turn?.interruptible}
          suppliers={suppliers} initialSupplier={sessionSupplier} initialSupplierUnavailable={draftSupplierUnavailable}
          activeCombinationSupplier={current?.activeCombinationSupplier}
          pendingCombinationSupplier={current?.pendingCombinationSupplier} combinationSuppliers={current?.combinationSuppliers}
          combinationQuota={current?.combinationQuota} supplierQuota={current?.supplierQuota}
          refreshCombinationQuota={current ? () => refresh(current.session, true) : undefined}
          saveCombinationSupplier={selection.session && writable ? supplier =>
            runAction(() => api.setCombinationSupplier(selection.session!, supplier)) : undefined}
          hasDraftDefaults={draftSupplierChoice !== undefined || legacyResource ||
            draftDefaults?.model !== undefined || draftDefaults?.effort !== undefined ? true : undefined}
          saveDraftRuntime={canSaveDraftDefaults ? saveDraftDefaults : undefined}
          onSessionRuntimeChanged={selection.session && (writable || legacyClaudeCompose) ? async () => {
            await runAction(async () => {
              if (legacyClaudeCompose && selection.session) await refresh(selection.session, true)
              await refreshOverview()
            })
          } : undefined}
          refreshCatalog={supplier => runAction(async () => {
            await api.refreshModels(selectedAI, supplier)
            await refreshOverview()
          })}
          directories={overview.workingDirectories} defaultCwd={selection.draft ? draftDefaultCwd : pinnedCwd || overview.workingDirectories?.default}
          readonly={!writable}
          directoryBusy={!!current?.turn || (!overview.legacyHostedTakeover && !!current?.queue.length)}
          directoryQueued={overview.legacyHostedTakeover && !!current?.queue.length}
          appendPause={current && writable ? () => addQuickQueueControl('pause') : undefined}
          appendModel={current && writable && available.includes(current.session.ai) ? () => addQuickQueueControl('model') : undefined}
          permissionOptions={overview.sessionPermissionOptions?.[selectedAI] ??
            overview.draftPermissionOptions?.[selectedAI]?.map(option => option.mode)}
          ownerNativeDefault={overview.ownerNativeDefaults?.[selectedAI]}
          sessionPermission={current?.session.legacyPermissionMode}
          initialDraftPermission={selection.draft ? folder?.draftPermissions?.[selectedAI] ??
            (legacyClaudeCompose && folder?.permissionDefaults?.['claude-code'] ? { mode: folder.permissionDefaults['claude-code'],
              available: !!overview.draftPermissionOptions?.['claude-code']?.some(option => option.mode === folder.permissionDefaults?.['claude-code']) } : undefined) : undefined}
          sessionReady={!selection.session || !!current} continuationPermission={current?.continuationPermission}
          changeSessionPermission={current && writable && overview.sessionPermissionOptions?.[selectedAI]?.length
            ? async mode => { await runAction(async () => {
              await api.setSessionPermission(current.session, mode)
              await refresh(current.session, true)
            }) } : undefined}
          initialModel={draftDefaults ? draftDefaults.model : current ? current.session.model : row?.model}
          initialEffort={draftDefaults ? draftDefaults.effort : current ? current.session.effort : row?.effort} />}
      </section>}
    </SessionWorkbench>
      {scopedQueueEdit && editedQueueItem?.control?.kind === 'model' && <QueueEditor target={scopedQueueEdit.target} id={scopedQueueEdit.id}
        supplier={editedQueueItem.supplier} suppliers={suppliers} catalogFor={catalogFor}
        close={closeQueueEdit} changed={refreshQueueEdit} />}
      {commentTarget && commentsAvailable && commentTarget.owner === owner && keyOf(commentTarget.target) === active &&
        <SessionComments key={commentTarget.item} target={commentTarget.target} item={commentTarget.item}
          role={commentTarget.role} writable={writable} close={() => setCommentTarget(undefined)} />}
      {collectionAvailable && (routedCollection || (collection && collection.owner === owner)) &&
        <MessageCollection close={() => {
          setCollection(undefined)
          if (routedCollection) choose(selected.current, true)
        }} openMessage={(session, id) => {
          setCollection(undefined)
          closeMobile()
          if (routedCollection || keyOf(session) !== active) choose({ session }, routedCollection)
          setJump({ id, key: keyOf(session) })
        }} />}
      {peerPanel && peerPanel.owner === owner && overview.peerManagement &&
        <PeerDirectory mode={overview.peerManagement} close={() => setPeerPanel(undefined)} openSession={session => {
          setPeerPanel(undefined)
          choose({ session })
        }} />}
      {supplierPanel && supplierPanel.owner === owner && overview.combinationManagement &&
        <SupplierManager close={() => setSupplierPanel(undefined)} />}
      {combinationPanel && combinationPanel.owner === owner && overview.combinationManagement && !!overview.harnesses?.length &&
        <CombinationEditor available={overview.harnesses} close={() => setCombinationPanel(undefined)} />}
      {triggerTarget && writable && triggerTarget.owner === owner && keyOf(triggerTarget.target) === active &&
        <SessionTriggerEditor target={triggerTarget.target} source={triggerTarget.source} message={triggerTarget.message}
          schedule={triggerTarget.schedule} scheduleOnly={triggerTarget.scheduleOnly}
          close={() => setTriggerTarget(undefined)} changed={() => void refresh(triggerTarget.target, true)} />}
      {review && writable && review.owner === owner && keyOf(review.target) === active && <DeliveryReview target={review.target}
        id={review.id} evidence={review.evidence} close={() => setReview(undefined)} changed={() => void refresh(review.target, true)} />}
      {activeQueueMenu && current && (menuQueueItem || menuCommentItem || menuTargetItem || queuePlanning) &&
        <QueueContextMenu target={activeQueueMenu.target}
          item={menuTargetItem && { id: menuTargetItem.id, control: !!menuTargetItem.control, weight: menuTargetItem.weight ?? 0,
            watched: !!menuTargetItem.watched }}
          onWatch={menuTargetItem && !menuTargetItem.control
            ? () => void runAction(() => api.setWatched(current.session, menuTargetItem.id, !menuTargetItem.watched)) : undefined}
          setWeight={menuQueueItem && !menuQueueItem.control
            ? weight => void runAction(() => api.setQueuedWeight(current.session, menuQueueItem.id, weight)) : undefined}
          close={closeQueueMenu} canSetModel={available.includes(current.session.ai)}
          comment={menuCommentItem ? () => openComments(menuCommentItem.id) : undefined}
          add={menuQueueItem ? ({ kind, anchor, side }) => addQuickQueueControl(kind, { anchor, side }) : undefined}
          remove={menuQueueItem ? () => void runAction(() => api.removeQueued(current.session, menuQueueItem.id)) : undefined}
          planning={queuePlanning ? { count: current.queue.filter(canPlanQueueItem).length, running: current.queuePlan?.state === 'running',
            automatic: !!current.queueAutoPlan, start: () => void queueAction(() => api.planQueue(current.session, 'immediate')),
            toggle: () => void runAction(() => api.setAutoQueuePlan(current.session, !current.queueAutoPlan)) } : undefined} />}
    {folderEdit && <FolderEditor folder={folderEdit.folder} confirmRemoval={folderEdit.remove} initialSection={folderEdit.section}
      activeHarness={folderEdit.folder ? preferredHarness(folderEdit.folder) : undefined}
      available={available} sharing={!!owner} runtimeModels={overview.runtimeModels ?? {}} runtimeSuppliers={overview.runtimeSuppliers}
      permissionOptions={overview.draftPermissionOptions}
      directories={overview.workingDirectories}
      close={() => setFolderEdit(undefined)} refresh={refreshOverview} visibleSessions={folderEdit.folder ? folderLimit(folderEdit.folder) : undefined}
      hide={folderEdit.folder ? () => preferences.setFolderVisible(folderEdit.folder!, false) : undefined}
      sessionCount={folderEdit.folder ? overview.sessions.filter(row => row.folder === folderEdit.folder!.id && !row.archived).length : undefined} />}
    {showVisibility && <FolderVisibility folders={activeFolders} names={folderOwnerNames} viewer={overview.viewer}
      hidden={preferences.isFolderHidden} setVisible={preferences.setFolderVisible} close={() => setShowVisibility(false)} />}
    {showIdentity && <IdentitySwitch viewer={overview.viewer} close={() => setShowIdentity(false)} />}
    {showSendSettings && <SidebarSettings preferences={activityPreferences} save={saveActivityPreferences}
      sendAvailable={overview.mode === 'native' || overview.mode === 'demo'}
      retryAvailable={overview.mode === 'native' && !overview.legacyWriteRehearsal && (!overview.viewer || overview.viewer.superuser)}
      imageStyle={preferences.imageStyle} setImageStyle={preferences.setImageStyle}
      close={() => setShowSendSettings(false)} />}
    {placementEdit && <PlacementEditor item={placementEdit} folders={overview.folders} sessions={overview.sessions}
      close={() => setPlacementEdit(undefined)} place={placement => placeSession(placementEdit, placement)} />}
    {(error || actionFeedback && actionFeedback.owner === owner) && <div className="toast-layer">
      {error && <div className="error toast" role="alert"><span>{error}</span>
        <button className="icon" aria-label="关闭提示" onClick={() => setError('')}><X size={16} /></button></div>}
      {actionFeedback && actionFeedback.owner === owner && <output className="action-feedback"
        role={actionFeedback.error ? 'alert' : 'status'}>{actionFeedback.text}</output>}
    </div>}
    {currentSidebarMenu?.kind === 'folder' && contextFolder && <SidebarFolderMenu key={contextFolder.id}
      target={currentSidebarMenu.target} close={closeSidebarMenu}
      manage={contextFolder.writable && (!owner || contextFolder.permission === 'manage')}
      hide={() => preferences.setFolderVisible(contextFolder, false)}
      settings={() => setFolderEdit({ folder: contextFolder })} remove={() => setFolderEdit({ folder: contextFolder, remove: true })} />}
    {currentSidebarMenu?.kind === 'draft' && contextDraft && <SidebarDraftMenu target={currentSidebarMenu.target} close={closeSidebarMenu}
      pending={pendingDraftIds.has(contextDraft.id)} remove={() => void removeDraft(contextDraft)}
      rename={activeFolders.find(group => group.id === contextDraft.folder)?.writable ? () => startRename('draft', keyOf(contextDraft)) : undefined} />}
    {currentSidebarMenu?.kind === 'background' && <SidebarBackgroundMenu target={currentSidebarMenu.target} close={closeSidebarMenu}
      todayOnly={preferences.todayOnly} setTodayOnly={preferences.setTodayOnly}
      create={canAddFolder ? () => setFolderEdit({}) : undefined}
      showFolders={activeFolders.length ? () => setShowVisibility(true) : undefined}
      switchIdentity={(overview.viewer?.actual ?? overview.viewer)?.superuser ? () => setShowIdentity(true) : undefined} />}
    {currentSidebarMenu?.kind === 'header' && <SidebarHeaderMenu target={currentSidebarMenu.target} close={closeSidebarMenu}
      settings={() => setShowSendSettings(true)} />}
    {categoryMenu && <SidebarViewMenu target={categoryMenu} close={closeCategoryMenu}
      view={category === 'archive' ? 'archive' : category === 'automatic' ? 'automatic' : undefined}
      choose={setCategory} />}
    {menu && menu.owner === owner && <MessageActionMenu target={menu.target} close={closeSessionMenu} label="会话菜单">{invoke => {
        const session = row && keyOf(row) === keyOf(menu.session) ? row
          : overview.sessions.find(item => keyOf(item) === keyOf(menu.session)) ?? menu.session
        const group = overview.folders.find(item => item.id === session.folder)
        const editable = group?.writable && !session.archived && !session.liveTerminal
        const canRenew = editable && categoryOf(group) === 'current' && overview.sessionRenewal &&
          session.ai !== 'dsh' && available.includes(session.ai)
        const terminalRenewal = session.liveTerminal === 'iterm2' && session.terminalInput && !session.archived
        // 子会话默认沿用当前会话自己的引擎；分组默认只用于分组标题的新建控件。
        // 仅当会话引擎不可用、回退到分组默认且两者不同时，才在菜单文案里标注引擎。
        const ai = editable ? (available.includes(session.ai) ? session.ai : preferredHarness(group)) : undefined
        return <><button type="button" role="menuitem" onClick={() => invoke(() => void copySessionId(session))}><Copy size={15} />复制ID</button>
          {editable && <>
          <button role="menuitem" onClick={() => invoke(() => void setPinned(session, !session.pinned))}><Pin size={15} />{session.pinned ? '取消置顶' : '置顶'}</button>
          {ai && <button role="menuitem" onClick={() => invoke(() => newDraft(group, session, ai))}><GitBranch size={15} />新建子会话{ai !== session.ai && `(${harnessLabel[ai]})`}</button>}
          <button role="menuitem" className={menu.keyboard ? undefined : 'touch-placement'}
            onClick={() => invoke(() => setPlacementEdit(session))}><GitBranch size={15} />调整会话位置</button>
          <button role="menuitem" className={menu.keyboard ? undefined : 'touch-placement'} onClick={() => invoke(() => {
            dock.open('web')
            setCategory('current')
            if (preferences.isFolderHidden(group)) preferences.setFolderVisible(group, true)
            if (preferences.collapsed.has(group.id)) preferences.toggleCollapsed(group.id)
            startRename('session', keyOf(session))
          })}><Pencil size={15} />重命名</button>
          {canRenew && <button type="button" role="menuitem" disabled={session.status === 'busy'}
            title="开一个新会话接着这个会话做：&#10;· 自动写交接文件（首条提问、最近的对话、原始记录位置），新会话先读它接上背景&#10;· 模型、思考强度、权限模式、工作目录全部照搬原会话&#10;· 名字、分组、位置不变，原会话移入归档&#10;上下文太长、变慢或反复报错时用；运行中不能换新"
            onClick={() => invoke(() => void renewSession(session))}><RotateCcw size={15} />{session.renewing ? '查看换新进度' : '换新'}</button>}
          <button role="menuitem" className="menu-divided" disabled={session.renewing} onClick={() => invoke(() => void archiveSession(session))}><Archive size={15} />归档</button>
          </>}
          {terminalRenewal && <button type="button" role="menuitem"
            disabled={session.status === 'busy' || !!session.terminalState && session.terminalState !== 'idle'}
            title="在原 iTerm2 标签换到新线程，读取交接记录"
            onClick={() => invoke(() => void renewTerminal(session))}><RotateCcw size={15} />换新</button>}
        </>
      }}</MessageActionMenu>}
  </main>
}

function PlanSources({ sources }: { sources: NonNullable<ChatMessage['planSources']> }) {
  return <details className="plan-sources">
    <summary>排程原消息（{sources.length}）</summary>
    <ol>{sources.map(source => <li key={source.id}>
      {source.text && <p className="user-text">{source.text}</p>}
      {!!source.files?.length && <div>{source.files.join('、')}</div>}
    </li>)}</ol>
  </details>
}

function Thread({ draftKey, conversation, selected, draft, jump, onStop, onToolDecision, onToolAnswer, onExcerpt, onQuote, onDuplicate, onComments, onFavorite,
  branches = [], branchOrigin, onBranch, documentRoots, replyWebRoutes, onEarlierHistory, imageStyle = 'marker' }: {
  draftKey: string; conversation?: Conversation; selected: boolean; draft: boolean; jump?: { id: string }; onStop?: () => void
  imageStyle?: QuestionImageStyle
  onExcerpt?: (item: ChatMessage, remove: boolean) => Promise<boolean>
  onQuote?: (item: ChatMessage, selection?: string) => void
  onDuplicate?: (item: ChatMessage) => void
  onComments?: (id: string, role: ChatMessage['role']) => void
  onToolDecision?: (turnId: string, id: string, allow: boolean) => void
  onToolAnswer?: (turnId: string, id: string, answers: TurnQuestionAnswers | null) => Promise<boolean>
  onFavorite?: (id: string, value: boolean) => Promise<boolean>
  branches?: TranscriptBranch[]
  branchOrigin?: { parentName: string; messageId: string; provisional?: boolean; open(): void }
  onBranch?: (item: ChatMessage) => void
  documentRoots?: string[]
  replyWebRoutes?: Overview['replyWebRoutes']
  onEarlierHistory(page: HistoryPage<HistoryCursor>): void
}) {
  const area = useRef<HTMLDivElement>(null)
  const messageGap = useMessageGap()
  const [older, setOlder] = useState<HistoryPage<HistoryCursor>>()
  const [loading, setLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [savingFavorite, setSavingFavorite] = useState<string>()
  const [savingExcerpt, setSavingExcerpt] = useState<string>()
  const [messageMenu, setMessageMenu] = useState<(MessageMenuTarget & { selection?: string })>()
  const [imageAction, setImageAction] = useState<{ id: number; target: MessageImageTarget; menu?: MessageMenuTarget }>()
  const imageActionId = useRef(0)
  const [messagePress] = useState(createLongPress)
  const selectedBeforeRightClick = useRef<{ id: string; text: string } | undefined>(undefined)
  // 触屏长按本身会选中一个词；只有按下前已存在的选区才算用户主动局部引用。
  const selectedBeforeTouch = useRef<{ id: string; text?: string; at: number } | undefined>(undefined)
  const closeMessageMenu = useCallback(() => {
    selectedBeforeRightClick.current = undefined
    setMessageMenu(undefined)
  }, [])
  /** 只取完全落在当前消息内的选区；跨消息或点空白处仍按整条消息处理。 */
  function selectedTextIn(article: HTMLElement) {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount || !selection.anchorNode || !selection.focusNode) return
    if (!article.contains(selection.anchorNode) || !article.contains(selection.focusNode)) return
    const text = selection.toString().replace(/\s+/g, ' ').trim()
    return text ? [...text].slice(0, 4000).join('') : undefined
  }
  const before = older ? older.nextBefore : conversation?.nextBefore
  const request = useRef<AbortController | null>(null)
  const follower = useRef<ScrollFollower | null>(null)
  if (!follower.current) follower.current = createScrollFollower(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  const positions = useRef(new Map<string, ScrollPosition>())
  const switchTarget = useRef<{ key: string; position?: ScrollPosition } | undefined>(undefined)
  const activeKey = useRef(draftKey)
  activeKey.current = draftKey
  const anchor = useRef<{ top: number; height: number } | null>(null)
  const jumpDone = useRef<typeof jump>(undefined)
  const previousTerminalPage = useRef<Conversation | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => messagePress.cancel, [messagePress])
  useLayoutEffect(() => {
    const scroll = follower.current!
    scroll.attach(area.current)
    return () => scroll.attach(null)
  }, [])
  // 切换会话时重置历史、错误和滚动状态，避免上一会话内容残留
  useEffect(() => {
    request.current?.abort()
    request.current = null
    setOlder(undefined)
    setLoading(false)
    setHistoryError('')
    setMessageMenu(undefined)
    anchor.current = null
    jumpDone.current = undefined
    previousTerminalPage.current = undefined
  }, [draftKey])
  useLayoutEffect(() => {
    const saved = positions.current.get(draftKey)
    switchTarget.current = { key: draftKey, position: saved }
    const scroll = follower.current!
    const isCurrent = () => activeKey.current === draftKey
    if (saved && !saved.bottom) scroll.unpin()
    else void scroll.toBottom(true, isCurrent)
  }, [draftKey])
  useEffect(() => { if (older) onEarlierHistory(older) }, [older, onEarlierHistory])
  useLayoutEffect(() => {
    const previous = previousTerminalPage.current
    previousTerminalPage.current = conversation?.terminalThread ? conversation : undefined
    if (!previous || !conversation?.terminalThread || previous.terminalThread === conversation.terminalThread ||
      keyOf(previous.session) !== keyOf(conversation.session)) return
    request.current?.abort()
    request.current = null
    setLoading(false)
    setHistoryError('')
    const recent = new Set(conversation.messages.map(message => message.id))
    setOlder(stored => ({
      messages: [...(stored?.messages ?? []), ...previous.messages],
      nextBefore: previous.messages.some(message => recent.has(message.id))
        ? (stored ? stored.nextBefore : previous.nextBefore ?? null) : conversation.nextBefore ?? null,
    }))
  }, [conversation])
  useLayoutEffect(() => {
    const element = area.current
    const scroll = follower.current
    if (!element || !scroll) return
    if (anchor.current) {
      scroll.restore(anchor.current.top + element.scrollHeight - anchor.current.height)
      anchor.current = null
      return
    }
    const conversationKey = conversation ? keyOf(conversation.session) : ''
    const target = switchTarget.current
    if (target && conversation && target.key === draftKey && draftKey.endsWith(conversationKey)) {
      switchTarget.current = undefined
      const isCurrent = () => activeKey.current === draftKey
      if (!target.position || target.position.bottom) void scroll.toBottom(true, isCurrent)
      else void scroll.hold(target.position.top, isCurrent)
      return
    }
    if (!target && scroll.following()) void scroll.toBottom(false, () => activeKey.current === draftKey)
  }, [conversation, older, draftKey])
  async function loadHistory() {
    if (!conversation || before == null || request.current) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setHistoryError('')
    try {
      const page = await api.history(conversation.session, before, controller.signal)
      if (controller.signal.aborted) return
      if (area.current) anchor.current = { height: area.current.scrollHeight, top: area.current.scrollTop }
      setOlder(previous => ({ messages: [...page.messages, ...(previous?.messages ?? [])], nextBefore: page.nextBefore }))
    } catch (error) {
      if (!controller.signal.aborted) setHistoryError(problem(error))
    } finally {
      if (request.current === controller) request.current = null
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  useEffect(() => {
    if (!jump || jumpDone.current === jump || !conversation) return
    const destination = document.getElementById(`message-${jump.id}`)
    if (destination) {
      jumpDone.current = jump
      switchTarget.current = undefined
      follower.current?.unpin()
      destination.scrollIntoView({ block: 'center' })
      return
    }
    if (loading || historyError) return
    if (before != null) void loadHistory()
    else { jumpDone.current = jump; setHistoryError('找不到原消息') }
  }, [jump, conversation, before, older, loading, historyError])
  async function toggleFavorite(item: ChatMessage) {
    if (!onFavorite || savingFavorite) return
    setSavingFavorite(item.id)
    try {
      const favorite = !item.favorite
      if (await onFavorite(item.id, favorite)) setOlder(previous => previous && ({
        ...previous, messages: previous.messages.map(message => message.id === item.id ? { ...message, favorite } : message),
      }))
    } finally { setSavingFavorite(undefined) }
  }
  const excerptIds = new Set(conversation?.excerpts.map(excerpt => excerpt.messageId))
  async function toggleExcerpt(item: ChatMessage) {
    if (!onExcerpt || savingExcerpt) return
    setSavingExcerpt(item.id)
    try { await onExcerpt(item, excerptIds.has(item.id)) }
    finally { setSavingExcerpt(undefined) }
  }
  const messages = [...new Map([...(older?.messages ?? []), ...(conversation?.messages ?? [])].map(message => [message.id, message])).values()]
  if (conversation?.terminalThread) messages.sort((left, right) => {
    const a = left.terminalPosition
    const b = right.terminalPosition
    return a && b ? a[0] - b[0] || a[1] - b[1] || a[2] - b[2] : 0
  })
  const menuMessage = messageMenu && messages.find(item => item.id === messageMenu.id)
  // 悬浮层只放消息自身的标注操作；引用、分支、复用提问统一走右键菜单，避免同一入口重复出现。
  const hasContextActions = !!(onQuote || onBranch || onDuplicate)
  const turn = conversation?.turn
  const activeRows = turn && messages.find(item => item.id === turn.id)?.activity
  // 一轮的起点是最近一条提问；回复上的执行过程折叠成「用时 …」（同一代）
  // 原生运行的执行记录挂在提问上：提问之后已有回复才折叠，用回复时间算「用时」
  const processLabels = new Map<string, string>()
  const replyIds = new Map<string, string>()
  const foldLabel = (start: number | undefined, end: number) => start && end > start ? `用时 ${formatDuration(end - start)}` : '处理过程'
  for (let start = 0, i = 0; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role === 'user') {
      start = message.createdAt
      const reply = messages[i + 1]
      if (reply?.role === 'assistant') {
        processLabels.set(message.id, foldLabel(start, reply.createdAt))
        replyIds.set(message.id, reply.id)
      }
    } else processLabels.set(message.id, foldLabel(start, message.createdAt))
  }
  // 引导之前的正文已经作为独立消息落在消息流里，实时回复只接在它后面。
  const liveReply = turn ? turn.text.slice(turn.textBase ?? 0) : ''
  // 进行中的一轮里，正文和思考/工具都只放在过程记录这一个容器里按发生顺序往下长。
  // 不再把最后一段正文抽成单独的回复气泡：否则下一批工具调用一到，正文会在
  // “底部气泡”和“过程记录”之间来回换位置，看起来像闪一下又被折叠。
  const liveSteps = turn?.trace?.length ? turn.trace : undefined
  // 兼容没有过程记录的旧会话：正文仍然作为一条临时回复显示。
  const liveAnswer = liveSteps ? '' : liveReply
  const traceSteps = liveSteps
  const pendingReply: ChatMessage | undefined = turn?.replyId && liveAnswer && !messages.some(item => item.id === turn.replyId)
    ? { id: turn.replyId, role: 'assistant', text: liveAnswer, createdAt: 0 } : undefined
  // 引导送达后，引导前的正文已落成独立消息并排在引导之前；继续进行的过程记录必须接在引导之后，
  // 否则会回到原提问下面，显示成「a b x」而不是「a x b」。
  const pendingTrace: ChatMessage | undefined = traceSteps && turn?.textBase && !messages.some(item => item.id === turn.replyId)
    ? { id: turn.replyId ?? `${turn.id}:steer-live`, role: 'assistant', text: '', createdAt: 0 } : undefined
  const runControls = turn && <>
    {turn.approvals?.map(request => <section className="tool-approval" key={request.id} aria-label="工具审批">
      <strong>{request.tool} 请求使用工具</strong>
      <pre dir="ltr" tabIndex={0}>{request.input}</pre>
      {onToolDecision && <div className="working">
        <button type="button" onClick={() => onToolDecision(turn.id, request.id, false)}>拒绝</button>
        <button type="button" onClick={() => onToolDecision(turn.id, request.id, true)}>允许本次</button>
      </div>}
    </section>)}
    {turn.questionRequests?.map(request => <TurnQuestionCard key={request.id} request={request}
      answer={onToolAnswer && (answers => onToolAnswer(turn.id, request.id, answers))} />)}
    <div className="working"><i className="spinner" />
      {turn.lastActivityAt && <time dateTime={new Date(turn.lastActivityAt).toISOString()}>{time.format(turn.lastActivityAt)}</time>}
      <span role="status">{turnStatusLabel(turn, activeRows)}</span>
      {onStop && <button type="button" title="停止" aria-label="停止" onClick={onStop}><PauseIcon /></button>}</div>
  </>
  return <div className="message-scroll" ref={area}
    onTouchStart={event => {
      if (event.target instanceof Element && (event.target.matches('.message-content img') ||
          hasContextActions && event.target.closest('article.message[data-actions]'))) messagePress.touchStart(event.nativeEvent)
    }} onTouchMove={event => messagePress.touchMove(event.nativeEvent)} onTouchEnd={messagePress.cancel} onTouchCancel={messagePress.cancel}
    onContextMenuCapture={event => {
      if (event.nativeEvent.isTrusted) messagePress.cancel()
      const target = messageImageTarget(event.target)
      if (!target) return
      event.preventDefault(); event.stopPropagation()
      closeMessageMenu()
      setImageAction({ id: ++imageActionId.current, target, menu: { id: 'image', trigger: target.trigger, x: event.clientX, y: event.clientY } })
    }} onClickCapture={messagePress.click} onClick={event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const link = event.target instanceof Element && event.target.closest('a')
      if (link && !link.hasAttribute('data-message-image')) return
      const target = messageImageTarget(event.target, event.detail === 0)
      if (!target) return
      event.preventDefault()
      closeMessageMenu()
      setImageAction({ id: ++imageActionId.current, target })
    }}
    onScroll={event => {
      const viewport = event.currentTarget
      positions.current.set(draftKey, { top: viewport.scrollTop,
        bottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 8 })
    }}>
    <TranscriptNavigation area={area} branches={branches} />
    <div className="message-column" style={{ '--message-gap': `${messageGap}px` } as CSSProperties}>
      {branchOrigin && <div className="branch-origin" role="note">
        <GitBranch size={14} aria-hidden="true" />
        <span>{branchOrigin.provisional ? '新分支' : '分支'}自 <button type="button" onClick={branchOrigin.open}>{branchOrigin.parentName}</button></span>
        <small>{branchOrigin.provisional ? '发送第一条消息时带上分支点之前的上下文' : '回到原会话的分支点'}</small>
      </div>}
      {!conversation && (selected && !draft
        ? <div className="history-loading" role="status" aria-label="正在加载会话记录"><i className="spinner" aria-hidden="true" /></div>
        : <div className="empty-state"><BookOpen size={26} /><p>{draft ? '写下第一条消息' : '选择或新建一个会话'}</p></div>)}
      {before != null && <button className="plain history-more" disabled={loading} aria-busy={loading || undefined} onClick={() => void loadHistory()}>
        {loading && <i className="spinner" aria-hidden="true" />}加载更早的对话</button>}
      {historyError && <p role="status" className="history-error">{historyError}</p>}
      <TerminalUnattachedComments items={conversation?.terminalUnattachedComments} />
      {(pendingReply ? [...messages, pendingReply] : pendingTrace ? [...messages, pendingTrace] : messages).map(item => {
        const streaming = item === pendingReply || item === pendingTrace
        const messageActions = hasContextActions && !streaming
        const active = item === pendingTrace || item.id === turn?.id || !!item.activity?.some(row => row.status === 'running')
        const autoReadOnly = !streaming && item.role === 'user' && turnFileEffect(item.activity, item.trace) === 'read-only'
        // 过程正文属于这一轮的回复，交回回复自己的 id 才能解析其中的回复文件链接。
        const replyMarkdown = (text: string, live: boolean) => conversation
          ? <ReplyMarkdown text={text} target={conversation.session}
              message={item === pendingTrace ? turn?.replyId ?? item.id : item.id === turn?.id ? turn.replyId : replyIds.get(item.id) ?? item.id}
              roots={documentRoots} webRoutes={replyWebRoutes} live={live} />
          : <Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown>
        // 进行中的一轮和结束后都挂在提问下面，用同一个组件位置，展开的步骤不会因为轮次结束被重置。
        // 引导之后继续的部分改由末尾的临时过程记录承接，保证它排在引导消息之后。
        const liveItemSteps = item === pendingTrace ? traceSteps : item.id === turn?.id && !turn?.textBase ? traceSteps : undefined
        const steps = liveItemSteps ?? item.trace
        const execution = steps?.length
          ? <TurnTrace steps={steps} rows={item.activity ?? []} textBase={liveItemSteps ? turn?.textBase : 0}
              active={active} label={processLabels.get(item.id)} renderText={replyMarkdown} />
          : !!item.activity?.length && <ExecutionProcess rows={item.activity} active={active}
            label={processLabels.get(item.id)} />
        const branchedPrompt = item.role === 'user' && hasBranchPrompt(item.text)
        const body = item.role === 'user' ? splitUserBody(branchedPrompt ? { ...item, text: withoutBranchPrompt(item.text) } : item,
          api.attachmentUrl, imageStyle) : undefined
        const placed = body?.placed ?? 0
        const imageBase = item.images?.length ?? 0
        const looseImages = body?.looseImages ?? []
        const shownAttachments = body?.shownAttachments ?? item.attachments ?? []
        // 文本标识模式不展开未引用的图片：它们改用 [Image #n] 标识收尾，悬停预览原图。
        const looseAttachments = imageStyle === 'marker'
          ? shownAttachments.filter(file => !isInlineImageType(file.type)) : shownAttachments
        const message = item.role === 'user' && item.text.startsWith(goalContinuationPrefix)
        ? <div id={`message-${item.id}`} className="message-note">↻ 目标还没完成，自动继续推进</div>
        : <article className={`message ${item.role}${streaming ? ' running' : ''}`} id={`message-${item.id}`}
          data-at={streaming ? undefined : item.createdAt}
          data-watched={item.watched || undefined}
          data-auto-read-only={autoReadOnly || undefined}
          data-actions={messageActions || undefined} tabIndex={messageActions ? 0 : undefined}
          onTouchStart={messageActions ? event => {
            selectedBeforeTouch.current = { id: item.id, text: selectedTextIn(event.currentTarget), at: Date.now() }
          } : undefined}
          onMouseDown={messageActions ? event => {
            if (event.button !== 2) { selectedBeforeRightClick.current = undefined; return }
            const text = selectedTextIn(event.currentTarget)
            selectedBeforeRightClick.current = text ? { id: item.id, text } : undefined
          } : undefined}
          onContextMenu={messageActions ? event => {
            if (event.defaultPrevented || event.target instanceof Element && event.target.closest('a,button,img,input,textarea,summary')) return
            event.preventDefault(); event.stopPropagation()
            const touched = selectedBeforeTouch.current
            const touchSelection = touched?.id === item.id && Date.now() - touched.at < 2000 ? touched : undefined
            setMessageMenu({ id: item.id, trigger: event.currentTarget, x: event.clientX, y: event.clientY,
              selection: touchSelection ? touchSelection.text : selectedTextIn(event.currentTarget) ??
                (selectedBeforeRightClick.current?.id === item.id ? selectedBeforeRightClick.current.text : undefined) })
          } : undefined}
          onKeyDown={messageActions ? event => {
            if (event.target !== event.currentTarget || !(event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) return
            event.preventDefault()
            const rect = event.currentTarget.getBoundingClientRect()
            setMessageMenu({ id: item.id, trigger: event.currentTarget, x: rect.left + 4, y: rect.top + 4,
              selection: selectedTextIn(event.currentTarget) })
          } : undefined}>
        <div className="message-content">
          {item.role === 'assistant' ? conversation
            ? <ReplyMarkdown text={item.text} target={conversation.session} message={item.id} roots={documentRoots} webRoutes={replyWebRoutes} live={streaming} />
            : <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
            : (item.text || (imageStyle === 'marker' && looseImages.length > 0)) &&
              <p className="user-text">{body?.text}
                {imageStyle === 'marker' && looseImages.map(image => <span key={image.key}> <LocalImageLink
                  file={image.file} src={image.src} className="image-tag" alt={image.name}
                  name={image.name} download={image.download} previewOnHover>{image.label}</LocalImageLink></span>)}
              </p>}
          {item.planSources && <PlanSources sources={item.planSources} />}
          {imageStyle === 'inline' && imageBase > placed && <div className="historical-images inline">
            {item.images!.map((src, index) => index < placed ? null :
            <LocalImageLink key={index} src={src}
              className="inline-image" alt={`图片 ${index + 1}`} />)}</div>}
          {!!(looseAttachments.length || item.legacyFiles?.length) && <div className="message-attachments">
            {item.legacyFiles?.map(file => <a key={file.url} className="attachment" href={file.url}>
              <Paperclip size={13} />{file.name}
            </a>)}
            {looseAttachments.map(file =>
            isInlineImageType(file.type)
              ? <LocalImageLink key={file.id} file={file} src={api.attachmentUrl(file, true)}
                  className="attachment-image"
                  alt={file.name} name={file.name} download={api.attachmentUrl(file)} />
              : <a key={file.id} className="attachment" href={api.attachmentUrl(file)} target="_blank" rel="noreferrer">
                  <Paperclip size={13} />{file.name}
                </a>)}</div>}
          <TerminalComments comments={item.terminalComments} label="消息批注" />
        </div>
        {streaming ? runControls : <div className="message-meta"><time title={new Date(item.createdAt).toLocaleString()}>{messageStamp(item.createdAt)}</time>
          {item.role === 'assistant' && item.model && <span className="message-model">{item.model}</span>}
          {item.usage && <UsageDetails usage={item.usage} />}
          {item.role === 'user' && <MessageQuestionSize message={item} />}
          {onComments && <button type="button" className="icon" aria-label="消息评论" title="消息评论" onClick={() => onComments(item.id, item.role)}><MessageSquare size={14} /></button>}
          {onFavorite ? <button type="button" className="icon message-favorite" aria-label="收藏消息"
            title={item.favorite ? '取消收藏' : '收藏消息'} aria-pressed={!!item.favorite} disabled={!!savingFavorite}
            onClick={() => void toggleFavorite(item)}><Star size={14} /></button> :
            item.favorite && <Star size={14} className="message-favorite marked" role="img" aria-label="已收藏" />}
          {item.role === 'assistant' && onExcerpt && <button type="button" className="icon" aria-label={excerptIds.has(item.id) ? '移除会话摘录' : '添加会话摘录'}
            title={excerptIds.has(item.id) ? '移除会话摘录' : '添加会话摘录'} aria-pressed={excerptIds.has(item.id)} disabled={!!savingExcerpt}
            onClick={() => void toggleExcerpt(item)}><Bookmark size={14} /></button>}
        </div>}
      </article>
        return <Fragment key={item.id}>
          {item.role === 'assistant' && execution}
          {message}
          {item.role === 'user' && execution}
        </Fragment>
      })}
      {conversation && turn && !pendingReply && !pendingTrace && <article className="message assistant running">
        {/* 过程记录挂在提问下面；提问还没进入消息列表时才在这里兜底显示。 */}
        {traceSteps && !messages.some(item => item.id === turn.id)
          ? <div className="message-content"><TurnTrace steps={traceSteps} rows={activeRows ?? []} textBase={turn.textBase} active
              renderText={(text, live) => <ReplyMarkdown text={text} target={conversation.session} message={turn.replyId}
                roots={documentRoots} webRoutes={replyWebRoutes} live={live} />} /></div>
          : !liveSteps && !turn.replyId && liveReply && <div className="message-content">
            <ReplyMarkdown text={liveReply} target={conversation.session} roots={documentRoots} webRoutes={replyWebRoutes} live />
          </div>}
        {runControls}
      </article>}
    </div>
    {/* 右键菜单只放会派生新草稿或分支的操作；评论、收藏、摘录留在悬浮层，入口不重复。 */}
    {messageMenu && menuMessage && hasContextActions && <MessageActionMenu target={messageMenu} close={closeMessageMenu}>{invoke => <>
      {onQuote && <button type="button" role="menuitem"
        onClick={() => invoke(() => onQuote(menuMessage, messageMenu.selection))}>
        <Quote size={15} />{messageMenu.selection ? '引用选中内容' : '引用这条消息'}</button>}
      {onBranch && <button type="button" role="menuitem" onClick={() => invoke(() => onBranch(menuMessage))}><GitBranch size={15} />从此条消息分支</button>}
      {onDuplicate && menuMessage.role === 'user' && <button type="button" role="menuitem"
        onClick={() => invoke(() => onDuplicate(menuMessage))}><Pencil size={15} />复制并修改提问</button>}
    </>}</MessageActionMenu>}
    {imageAction && <MessageImages key={imageAction.id} target={imageAction.target} initialMenu={imageAction.menu}
      close={() => setImageAction(undefined)} />}
  </div>
}


function Composer({ draftKey, previousDraftKey, selection, messageComposer, draftFiles, onDraftFiles, ai, native, legacyClaude, submit, reopenArchived, compact, running, promptSuggestion, legacyTurnStyle, contextUsage, steerTurn, steerInterrupt, defaultCatalog, suppliers, initialSupplier, initialSupplierUnavailable, activeCombinationSupplier, refreshCatalog,
  pendingCombinationSupplier, combinationSuppliers, combinationQuota, supplierQuota, refreshCombinationQuota, saveCombinationSupplier,
  initialModel, initialEffort, hasDraftDefaults, saveDraftRuntime, onSessionRuntimeChanged,
  appendPause, appendModel,
  directories, defaultCwd, directoryBusy, directoryQueued, readonly,
  initialDraftPermission, permissionOptions, ownerNativeDefault, sessionPermission, sessionReady, continuationPermission,
  changeSessionPermission }: {
  draftKey: string; selection: Selection; ai: Harness; native: boolean; legacyClaude?: boolean
  submit: (value: Submission) => Promise<void>; reopenArchived?: true; steerTurn?: string; steerInterrupt?: boolean
  compact: boolean; running?: boolean
  promptSuggestion?: Conversation['promptSuggestion']
  legacyTurnStyle?: SessionRef
  contextUsage?: ContextUsage
  previousDraftKey?: string; messageComposer: Ref<MessageComposer>
  draftFiles?: File[]; onDraftFiles?(files: File[]): void
  defaultCatalog?: RuntimeModels; suppliers: RuntimeSupplier[]; initialSupplier?: string; initialSupplierUnavailable?: boolean
  activeCombinationSupplier?: string | null
  pendingCombinationSupplier?: string | null; combinationSuppliers?: (string | null)[]
  combinationQuota?: Conversation['combinationQuota']; supplierQuota?: boolean; refreshCombinationQuota?: () => Promise<void>
  saveCombinationSupplier?: (supplier: string | null) => Promise<boolean>
  refreshCatalog: (supplier: string | null) => Promise<boolean>
  initialModel?: string; initialEffort?: string; hasDraftDefaults?: boolean
  saveDraftRuntime?: (choice: RuntimeChoice) => Promise<boolean>
  onSessionRuntimeChanged?: () => Promise<void>
  appendPause?: () => void; appendModel?: () => void
  directories?: WorkingDirectories; defaultCwd?: string
  directoryBusy?: boolean; directoryQueued?: boolean; readonly?: boolean
  initialDraftPermission?: NonNullable<Folder['draftPermissions']>[Harness]
  ownerNativeDefault?: string; sessionPermission?: string
  permissionOptions?: readonly string[]
  sessionReady: boolean
  continuationPermission?: Conversation['continuationPermission']
  changeSessionPermission?: (mode: string) => Promise<void>
}) {
  const turnStyle = useTurnStyle(draftKey, legacyTurnStyle)
  const permissionControl = usePermissionControl()
  const [text, setText] = useState(() => localDraft.read(draftKey, previousDraftKey))
  const [files, setFiles] = useState<File[]>(() => draftFiles ?? [])
  const [annotating, setAnnotating] = useState<File>()
  const [sketching, setSketching] = useState(false)
  const selectedFiles = useRef(files)
  // 图片标识要插到粘贴那一刻的光标处；异步复制剪贴板期间用户继续输入时以最新正文为准。
  const currentText = useRef(text)
  const clipboardReading = useRef(false)
  const [readingClipboard, setReadingClipboard] = useState(false)
  const [quotes, setQuotes] = useState(() => draftQuotes.read(draftKey, previousDraftKey))
  const [copyOffer, setCopyOffer] = useState<ChatMessage>()
  const [copying, setCopying] = useState(false)
  const [usedSuggestion, setUsedSuggestion] = useState<string>()
  const copyRequest = useRef<AbortController>(null)
  const draftVersion = useRef(0)
  const composing = useRef(false)
  // 输入法组字期间让原生输入框直接显示文字，避免和下面的结构块层叠成双份。
  useEffect(() => () => copyRequest.current?.abort(), [])
  const [height, setHeight] = useState<number>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // 输入区上方的失败提示同样自动收起，避免一直占着视线还得手动清理。
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 5000)
    return () => clearTimeout(timer)
  }, [error])
  // 底栏只保持一行：宽度不够时按优先级压缩、隐藏次要控件，别让文字被挤到只剩箭头。
  const bar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = bar.current
    if (!element) return
    return observeComposerShrink(element, composerShrinkParts)
  }, [])
  const [draftRuntime, setDraftRuntime] = useState<RuntimeChoice>()
  const [runtimePreferences, setRuntimePreferences] = useState<RuntimePreferences | undefined>(() => runtimePreferencesCache.get(ai)?.value)
  const [draftPermission, setDraftPermission] = useState<string | null>()
  const [savingPermission, setSavingPermission] = useState(false)
  const [draftCwd, setDraftCwd] = useState('')
  const [changingRuntime, setChangingRuntime] = useState(false)
  // 连续切换模型时按点击顺序写入偏好，避免先发的请求最后落地。
  const runtimeWrite = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    let active = true
    const cached = runtimePreferencesCache.get(ai)
    if (cached) setRuntimePreferences(cached.value)
    // 缓存较新时直接可用；只有缺失或过期才等待一次读取。
    if (cached && Date.now() - cached.at < runtimePreferencesFreshMs) return () => { active = false }
    void loadRuntimePreferences(ai).then(value => {
      if (active) setRuntimePreferences(value)
    }).catch(() => {
      if (active) setRuntimePreferences(current => current ?? emptyRuntimePreferences)
    })
    return () => { active = false }
  }, [ai])
  const catalogFor = (supplier: string | null | undefined) =>
    supplier ? suppliers.find(item => item.id === supplier && !item.unavailable)?.catalog : defaultCatalog
  const preferredSupplier = runtimePreferences?.supplier
  const restoredCatalog = preferredSupplier == null ? undefined : catalogFor(preferredSupplier)
  const restoredDraft = selection.draft && !hasDraftDefaults && !initialSupplierUnavailable && restoredCatalog
    ? preferredRuntimeChoice(runtimePreferences, preferredSupplier || null, restoredCatalog, null, true) : undefined
  const localRuntime = selection.draft || reopenArchived ? draftRuntime ?? restoredDraft : undefined
  const supplier = localRuntime ? localRuntime.supplier ?? undefined : initialSupplier
  const unresolvedDraftSupplier = !!initialSupplierUnavailable && !localRuntime
  const currentSupplier = suppliers.find(item => item.id === (supplier ?? null))
  const supplierUnavailable = unresolvedDraftSupplier || (supplier ? !currentSupplier || !!currentSupplier.unavailable : !!currentSupplier?.unavailable)
  const catalog = supplierUnavailable ? undefined : catalogFor(supplier)
  const model = localRuntime ? localRuntime.model : initialModel
  const modelUnavailable = supplier ? !catalog || !!model && !catalog.models.includes(model) : !!(catalog && model && !catalog.models.includes(model))
  const effort = localRuntime ? localRuntime.effort : initialEffort
  const availableEfforts = effortLevels(catalog, model)
  const effortUnavailable = !!effort && !availableEfforts.includes(effort)
  const runtimeBusy = saving || changingRuntime || !runtimePreferences
  // 参数选择只等运行偏好；发送仍需等会话记录就绪，避免带着未加载的会话状态提交。
  const sendBusy = runtimeBusy || !sessionReady
  const canChooseModel = !!catalog && (catalog.models.length > 0 || !!model)
  const canChooseSupplier = supplierUnavailable || suppliers.length > 0 || !!supplier
  const supplierLabel = supplierUnavailable ? '原供应不可用' : currentSupplier?.label ?? supplier ?? '默认供应'
  const canChooseNextSupplier = supplier === initialSupplier && !!saveCombinationSupplier && !!combinationSuppliers &&
    (combinationSuppliers.length > 1 || pendingCombinationSupplier !== undefined)
  const hasQuota = !!selection.session && supplier === initialSupplier && (supplierQuota || !!combinationQuota?.length)
  const useQuotaPicker = !!selection.session && (canChooseSupplier || canChooseNextSupplier) &&
    (hasQuota || suppliers.some(item => item.quotaAvailable))
  function supplierGroups(close: () => void): QuotaChoiceGroup[] {
    const listed = suppliers
    const saved = quotaRows(suppliers, supplier, combinationQuota)
    const next = canChooseNextSupplier ? [...combinationSuppliers] : []
    const pending = pendingCombinationSupplier
    if (pending !== undefined && !next.includes(pending)) next.push(pending)
    const combined = [...new Set([...saved.filter(() => !!combinationQuota?.length).map(row => row.supplier), ...next])]
    const groups: QuotaChoiceGroup[] = []
    if (canChooseSupplier) groups.push({ label: '会话供应', rows: listed.map(item => ({
      supplier: item.id, label: item.label + (item.unavailable ? '（不可用）' : ''), availability: item.availability,
      disabled: runtimeBusy || !!item.unavailable,
      selected: !unresolvedDraftSupplier && item.id === (supplier ?? null),
      quota: item.quotaAvailable || !!supplierQuota && item.id === (initialSupplier ?? null),
    })), choose: value => { void changeSupplier(value); close() } })
    if (supplier === initialSupplier && combined.length) groups.push({ label: '组合供应', rows: combined.map(id => {
      const row = saved.find(item => item.supplier === id)
      const item = listed.find(item => item.id === id)
      return { supplier: id, label: item?.label ?? row?.label ?? id ?? '运行器默认供应', state: row?.state,
        availability: item?.availability, selected: id === activeCombinationSupplier, pending: id === pending, quota: item?.quotaAvailable,
        disabled: runtimeBusy || !canChooseNextSupplier || !combinationSuppliers.includes(id) }
    }), choose: value => { void saveCombinationSupplier?.(value); close() } })
    return groups
  }
  const canRefreshModels = (native || legacyClaude) && !!catalog?.models.length
  const showsSupplierPicker = canChooseSupplier || canChooseNextSupplier || hasQuota || canRefreshModels
  const inheritedPermission = initialDraftPermission?.available === false ? null : initialDraftPermission?.mode
  const permissionMode = selection.draft ? draftPermission === undefined ? inheritedPermission : draftPermission : sessionPermission
  const effectivePermission = permissionMode ?? ownerNativeDefault ?? permissionOptions?.[0]
  const permissionUnavailable = !continuationPermission && !!effectivePermission && !!permissionOptions?.length &&
    !permissionOptions.includes(effectivePermission)
  const canChangePermission = !continuationPermission && !!permissionOptions?.length && !readonly &&
    (selection.draft || !!changeSessionPermission)
  // 配置（运行器开放的档位）没有提供权限时整项不显示；其余情况默认展示，只读会话保留可见但禁用。
  const showPermissionControl = permissionControl === 'show' && !continuationPermission &&
    !!permissionOptions?.length && (selection.draft || sessionReady)
  const input = useRef<HTMLTextAreaElement>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | undefined>(undefined)
  // 图片标识写入正文后，等 React 提交新值再把光标放到标识后面，避免受控输入把光标推回末尾。
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret === undefined || !input.current) return
    pendingCaret.current = undefined
    input.current.setSelectionRange(caret, caret)
  }, [text])
  // 正文、光标和选区都由 textarea 自己绘制；下面这层只按同样排版画 [Image #n] 的底色，
  // 文字保持透明。这样即使两层字体度量有细小差异，也不会出现“看到的位置”和“选中的位置”错开。
  useLayoutEffect(() => {
    const field = input.current
    const layer = mirror.current
    if (!field || !layer) return
    const sync = () => {
      const style = getComputedStyle(field)
      for (const name of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
        'wordSpacing', 'textTransform', 'textIndent', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        'boxSizing', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap', 'textAlign', 'fontVariant',
        'fontFeatureSettings', 'fontKerning', 'textRendering'] as const) {
        layer.style[name] = style[name]
      }
      // clientWidth 会舍入到整数；带缩放的页面按小数宽度排版，镜像层也要用同一小数宽度和滚动条宽度。
      const border = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
      const scrollbar = Math.max(0, field.offsetWidth - field.clientWidth - border)
      const width = parseFloat(style.width) || field.clientWidth
      const borderBox = style.boxSizing === 'border-box' ? width : width + padding + border
      layer.style.width = Math.max(0, borderBox - border - scrollbar) + 'px'
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(field)
    window.addEventListener('resize', sync)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [])
  // 到达 max-height 后浏览器不总把最后一行完整滚进可视区；光标在末尾时主动贴底，
  // 并同步镜像层，避免最后一行只显示一半。
  useLayoutEffect(() => {
    const field = input.current
    if (!field || field.selectionStart !== field.value.length || field.selectionEnd !== field.value.length) return
    field.scrollTop = field.scrollHeight
    if (mirror.current) mirror.current.scrollTop = field.scrollTop
  }, [text])
  const picker = useRef<HTMLInputElement>(null)
  const imagePicker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)
  const gesture = useRef<{ id: number; y: number; height: number } | null>(null)
  const hasInput = text.trim() !== '' || files.length > 0 || quotes.length > 0
  const suggestion = ai === 'claude-code' && !text && !hasInput && !saving && !copying && !copyOffer &&
    promptSuggestion && promptSuggestion.replyId !== usedSuggestion ? promptSuggestion : undefined
  const canSend = hasInput && !sendBusy && !readingClipboard && !copying && !copyOffer && !savingPermission && !permissionUnavailable &&
    (legacyClaude || (!supplierUnavailable && !modelUnavailable && !effortUnavailable))
  function changeRuntime(next: RuntimeChoice) {
    if (runtimeBusy) return
    const previous = supplierUnavailable ? undefined : { supplier: supplier ?? null, model: model ?? null, effort: effort ?? null }
    // 草稿立即显示新选择；偏好与分组默认值排队在后台写，界面不再等整个往返。
    if (!onSessionRuntimeChanged) setDraftRuntime(next)
    else setChangingRuntime(true)
    setError('')
    const write = runtimeWrite.current.then(async () => {
      try {
        const remembered = await api.rememberRuntimeChoice(ai, next, previous, onSessionRuntimeChanged ? selection.session?.id : undefined)
        runtimePreferencesCache.set(ai, { at: Date.now(), value: remembered })
        setRuntimePreferences(remembered)
        if (onSessionRuntimeChanged) await onSessionRuntimeChanged()
        else if (selection.draft) await saveDraftRuntime?.(next)
      } catch (error) { setError(problem(error)) }
      finally { if (onSessionRuntimeChanged) setChangingRuntime(false) }
    })
    runtimeWrite.current = write
  }
  function changeModel(value: string | null) {
    return changeRuntime(preferredRuntimeChoice(runtimePreferences, supplier ?? null, catalog, value))
  }
  function changeSupplier(value: string | null) {
    const nextCatalog = catalogFor(value)
    const compatible = model ? offeredModel(nextCatalog, model) : undefined
    return changeRuntime(preferredRuntimeChoice(runtimePreferences, value, nextCatalog, compatible ?? null, true))
  }
  function changeEffort(value: string) {
    return changeRuntime({ supplier: supplier ?? null, model: model ?? null, effort: value || null })
  }
  async function refreshSupplier() {
    await refreshCatalog(supplier ?? null)
  }
  async function changeDraftPermission(mode: string | null) {
    // 草稿里的选择只作用于本会话首次运行，分组默认权限仍由分组设置维护。
    setDraftPermission(mode)
  }
  async function changePermission(mode: string) {
    if (savingPermission) return
    if (selection.draft) { await changeDraftPermission(mode); return }
    if (!changeSessionPermission) return
    setSavingPermission(true); setError('')
    try { await changeSessionPermission(mode) }
    catch (error) { setError(problem(error)) }
    finally { setSavingPermission(false) }
  }
  function update(next: string) { draftVersion.current++; currentText.current = next; setText(next); localDraft.save(draftKey, next, previousDraftKey) }
  function updateFiles(next: File[]) {
    draftVersion.current++
    selectedFiles.current = next
    setFiles(next)
    onDraftFiles?.(next)
  }
  function updateQuotes(next: DraftQuote[]) {
    draftVersion.current++
    setQuotes(next)
    draftQuotes.save(draftKey, next, previousDraftKey)
  }
  function quote(item: ChatMessage, selection?: string) {
    if (saving) return
    const partial = !!selection?.trim()
    const chars = [...(partial ? selection! : item.text).replace(/\s+/g, ' ').trim()]
    const limit = partial ? 4000 : 160
    const prefix = chars.length > limit ? chars.slice(0, limit).join('') + '…' : chars.join('')
    const text = prefix || '（无文字内容）'
    if (!quotes.some(entry => entry.id === item.id && entry.text === text && !!entry.partial === partial))
      updateQuotes([...quotes, { id: item.id, role: item.role, text, ...(partial ? { partial: true } : {}),
        uid: crypto.randomUUID() }])
    input.current?.focus()
  }
  async function copyQuestion(item: ChatMessage) {
    if (saving || composing.current || copyRequest.current) return
    const controller = new AbortController()
    const version = draftVersion.current
    copyRequest.current = controller
    setCopyOffer(undefined); setCopying(true); setError('')
    try {
      const attachments = item.attachments ?? []
      // 图片同样取回草稿：原提问可能是纯截图，正文只有 [Image #n]。
      const copied = await Promise.all(attachments.map(async file => {
        const bytes = await api.attachmentBlob(file, controller.signal)
        if (bytes.size !== file.size) throw new Error('原附件内容不完整')
        return new globalThis.File([bytes], file.name, { type: file.type })
      }))
      if (controller.signal.aborted) return
      if (version !== draftVersion.current || composing.current) { setError('草稿已变化，请重新点击复制。'); return }
      if (!item.text.trim() && !copied.length) { setError('这条提问没有可复制的内容，可引用原消息。'); return }
      // 正文里的图片标识原样保留，附件按标识顺序重排；纯截图提问复制后也能直接发送。
      const aligned = alignImageMarkers(item.text, copied)
      update(aligned.text); updateFiles(aligned.files); updateQuotes([])
      input.current?.focus()
    } catch (error) { if (!controller.signal.aborted) setError(problem(error)) }
    finally {
      copyRequest.current = null
      if (!controller.signal.aborted) setCopying(false)
    }
  }
  useImperativeHandle(messageComposer, () => ({ workingDirectory: draftCwd || undefined, quote, duplicate(item) {
    if (saving || copying || composing.current) return
    if (hasInput) setCopyOffer(item)
    else void copyQuestion(item)
  } }))
  const sendBehavior = useSendBehavior()
  // 占位符与一代 composerPlaceholder 一致：手机/紧凑只留一句，运行中提示排队或引导。
  const narrowViewport = matchMedia('(max-width: 768px)').matches
  const shortPlaceholder = compact || narrowViewport
  const placeholder = running
    ? steerTurn && sendBehavior === 'steer' ? '运行中发送将引导当前一轮'
      : shortPlaceholder ? '运行中发的消息会排队'
      : steerTurn ? `运行中发的消息会排队；${shortcutModifier}+Enter 直接引导进这一轮`
      : '运行中发的消息会排队，这一轮结束后自动发出'
    : !shortPlaceholder && suggestion ? `${suggestion.text}（Tab 填入）`
    : reopenArchived ? '在原会话继续提问'
    : shortPlaceholder ? `给 ${harnessLabel[ai]} 发消息`
    : `给 ${harnessLabel[ai]} 发消息（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片、文件）`
  const sendTooltip = !navigator.onLine ? '先存到本机，联网后自动发送'
    : running ? steerTurn && sendBehavior === 'steer' ? '引导当前一轮' : '加入队列' : undefined
  const [dragging, setDragging] = useState(false)
  async function send(event?: FormEvent, steer = sendBehavior === 'steer' ? steerTurn : undefined) {
    event?.preventDefault()
    if (!canSend) return
    setSaving(true); setError('')
    try {
      if (native && files.length) {
        nativeAttachmentSizes(files)
        const contents = await Promise.all(files.map(async file => ({
          name: file.name, bytes: new Uint8Array(await file.arrayBuffer()),
        })))
        nativeAttachments(ai, contents)
      }
      const submitEffort = reopenArchived && localRuntime ? localRuntime.effort : undefined
      const prompt = [...quotes.map(item => item.partial
        ? `引用前文message_id=${item.id}的选中片段（重点标注；完整上下文仍在上文）：${item.text}`
        : `引用前文message_id=${item.id}：${item.text}`), text.trim()].filter(Boolean).join('\n\n')
      const activeSteer = steer
      const cwd = directories && !activeSteer && !directoryQueued ? draftCwd || (selection.draft ? defaultCwd : undefined) : undefined
      await submit({ id: crypto.randomUUID(), target: selection, reopenArchived, text: turnStyle.prompt(prompt), files, model, effort: submitEffort,
        continuationPermission, steerTurn: activeSteer, steerInterrupt: activeSteer ? steerInterrupt : undefined,
        supplier: localRuntime || suppliers.length || supplier ? supplier ?? null : undefined,
        draftEffort: selection.draft ? localRuntime?.effort : undefined,
        legacyClaudeChoice: legacyClaude && selection.draft ? localRuntime : undefined,
        draftPermission: selection.draft && permissionOptions?.length ? effectivePermission ?? null : undefined,
        cwd })
      turnStyle.markSaved()
      if (promptSuggestion) setUsedSuggestion(promptSuggestion.replyId)
      gesture.current = null
      setHeight(undefined); updateFiles([]); update('')
      if (selection.session && !directoryQueued) setDraftCwd('')
      updateQuotes([])
    } catch (error) { setError(problem(error)) }
    finally { setSaving(false) }
  }
  function start(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary || !input.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    gesture.current = { id: event.pointerId, y: event.clientY, height: input.current.getBoundingClientRect().height }
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const value = gesture.current
    if (value?.id === event.pointerId) setHeight(Math.max(38, value.height + value.y - event.clientY))
  }
  function release(event: PointerEvent<HTMLButtonElement>) {
    if (gesture.current?.id === event.pointerId) gesture.current = null
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
        !composing.current && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (suggestion) { acceptSuggestion(); return }
      // 编辑器语义：Tab 输入制表符，而不是把焦点移出输入框。
      const start = event.currentTarget.selectionStart ?? currentText.current.length
      const end = event.currentTarget.selectionEnd ?? start
      update(currentText.current.slice(0, start) + '\t' + currentText.current.slice(end))
      pendingCaret.current = start + 1
      return
    }
    if (event.key !== 'Enter' || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if ((event.ctrlKey || event.metaKey) && steerTurn) {
      event.preventDefault()
      if (!event.repeat) void send(undefined, steerTurn)
      return
    }
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || matchMedia('(max-width: 768px)').matches) return
    event.preventDefault()
    if (!event.repeat) void send()
  }
  function acceptSuggestion() {
    if (!suggestion || composing.current) return
    setUsedSuggestion(suggestion.replyId)
    update(suggestion.text)
    input.current?.focus()
  }
  function addFiles(picked: File[], range?: { start: number; end: number }) {
    if (!picked.length || saving) return
    const next = [...selectedFiles.current, ...picked]
    // 对齐 Claude Code：图片在光标处留下 [Image #n]；非图片仍只作为附件随消息发送。
    const labels = imageAttachmentLabels(next)
    const markers = picked.flatMap(file => {
      const label = labels.get(file)
      return label ? [label] : []
    })
    if (!markers.length) {
      updateFiles(next)
      setError('')
      return
    }
    const value = currentText.current
    const field = input.current
    const start = Math.max(0, Math.min(range?.start ?? field?.selectionStart ?? value.length, value.length))
    const end = Math.max(start, Math.min(range?.end ?? field?.selectionEnd ?? start, value.length))
    const aligned = alignImageMarkers(insertImageMarkers(value, start, end, markers), next)
    updateFiles(aligned.files)
    update(aligned.text)
    // 标识插在光标后；先把光标前已有的标识数出来，重排和补编号后仍能落回同一个插入点。
    const before = (aligned.text.slice(0, start).match(/\[Image #\d+\]/g) ?? []).length
    let seen = 0
    let caret = start
    for (const match of aligned.text.matchAll(/\[Image #\d+\]/g)) {
      if (++seen > before + markers.length) break
      caret = (match.index ?? 0) + match[0].length
    }
    // 正文一旦被用户改过就不再抢光标；正常粘贴时由提交后的 layout effect 落点。
    if (currentText.current === aligned.text) pendingCaret.current = caret
    setError('')
  }
  async function pasteAttachments(event: ClipboardEvent<HTMLFormElement>) {
    if (saving || event.defaultPrevented) return
    const clipboard = event.clipboardData
    const pasted = clipboardFiles(clipboard)
    const expectsFile = clipboard.files.length > 0 || clipboard.types.some(type => type === 'Files' || type.startsWith('image/')) ||
      Array.from(clipboard.items).some(item => item.kind === 'file')
    if (!pasted.length && !expectsFile) return
    if (!clipboard.getData('text/plain')) event.preventDefault()
    const field = input.current
    const atPaste = {
      text: currentText.current,
      start: field?.selectionStart ?? currentText.current.length,
      end: field?.selectionEnd ?? currentText.current.length,
    }
    if (pasted.length) {
      const files = await snapshotFiles(pasted)
      if (input.current) addFiles(files, currentText.current === atPaste.text ? atPaste : undefined)
      return
    }
    if (clipboardReading.current) return
    const emptyMessage = '剪贴板没有可读取的图片，请重新截图或选择文件。'
    if (!event.isTrusted) { setError(emptyMessage); return }

    clipboardReading.current = true
    setReadingClipboard(true)
    try {
      const images = await snapshotFiles(await readClipboardImages(navigator.clipboard))
      if (!input.current) return
      if (images.length) addFiles(images, currentText.current === atPaste.text ? atPaste : undefined)
      else setError(emptyMessage)
    } catch {
      if (input.current) setError(emptyMessage)
    } finally {
      clipboardReading.current = false
      if (input.current) setReadingClipboard(false)
    }
  }
  function selectFiles(event: FormEvent<HTMLInputElement>) {
    addFiles(Array.from(event.currentTarget.files ?? []))
    event.currentTarget.value = ''
  }
  // 提示是旁路信息层：浮在输入区上方，绝不参与表单尺寸计算，避免出现/消失时推移工具栏与会话区。
  const notices: { key: string; text: string; alert?: boolean }[] = []
  if (error) notices.push({ key: 'submit', text: error, alert: true })
  if (copying) notices.push({ key: 'copying', text: '正在复制提问…' })
  if (readingClipboard) notices.push({ key: 'clipboard', text: '正在读取剪贴板图片…' })
  if (continuationPermission) notices.push({ key: 'continuation', alert: true,
    text: `原运行权限不可用，${continuationPermission === 'read-only' ? '本会话使用只读权限' : '本会话使用运行器默认权限'}。` })
  if (supplierUnavailable) notices.push({ key: 'supplier',
    text: selection.draft ? '分组原供应不可用，请选择供应。' : '会话原供应不可用，请选择供应。' })
  if (permissionUnavailable) notices.push({ key: 'permission', text: '当前运行权限不可用，请重新选择。' })
  // 会话详情还没加载完时先不下“不可用”结论：切换瞬间的旧目录会误报，随后又被新数据推翻。
  if (sessionReady && !supplierUnavailable && modelUnavailable) notices.push({ key: 'model', text: '所选模型不可用，请选择其他模型。' })
  if (sessionReady && !supplierUnavailable && effortUnavailable) notices.push({ key: 'effort', text: '所选思考强度不可用，请调整设置。' })
  return <><form className="composer-area" data-dragging={dragging || undefined} onSubmit={send} onPaste={pasteAttachments}
    onDragOver={event => { event.preventDefault(); if (event.dataTransfer.types.includes('Files')) setDragging(true) }}
    onDragLeave={event => {
      const rect = event.currentTarget.getBoundingClientRect()
      if (event.relatedTarget || event.clientX <= rect.left || event.clientX >= rect.right || event.clientY <= rect.top || event.clientY >= rect.bottom) setDragging(false)
    }} onDrop={event => {
      event.preventDefault()
      setDragging(false)
      addFiles(Array.from(event.dataTransfer.files))
    }}>
    <div className="composer-panel" data-resized={height !== undefined || undefined}>
      <button type="button" className="resize" role="separator" aria-orientation="horizontal" aria-label="调整输入框高度"
        onPointerDown={start} onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
        onKeyDown={event => {
          if (event.key === 'Escape') setHeight(undefined)
          if (input.current && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault()
            setHeight(Math.max(38, input.current.clientHeight + (event.key === 'ArrowUp' ? 24 : -24)))
          }
        }} />
      <DraftAttachments files={files} numbered disabled={saving} annotate={index => setAnnotating(files[index])}
        referenced={[...text.matchAll(/\[Image #(\d+)\]/g)].map(match => Number(match[1]))} remove={index => {
          const file = files[index]
          updateFiles(files.filter((_, i) => i !== index))
          // 删图同时删掉正文里的标识，剩下的标识按图片顺序重新编号。
          if (file) {
            const label = imageAttachmentLabels(files).get(file)
            if (label) update(removeImageMarker(currentText.current, label))
          }
          setError('')
        }} />
      {!!quotes.length && <ul className="composer-quotes" aria-label="消息引用">{quotes.map((item, index) => <li key={item.uid ?? `${item.id}:${index}`}>
        <span title={item.text}>{item.role === 'assistant' ? 'AI 回复' : '用户消息'}{item.partial ? ' · 局部引用' : ''} · {item.text}</span>
        <button className="icon" type="button" aria-label="移除引用" disabled={saving} onClick={() =>
          updateQuotes(quotes.filter((entry, at) => item.uid ? entry.uid !== item.uid : at !== index))}><X size={13} /></button>
      </li>)}</ul>}
      {copyOffer && <div className="composer-draft-conflict" role="group" aria-label="复制并修改提问">
        <span>输入框已有草稿，替换为这条提问？</span>
        <button className="plain" type="button" onClick={() => void copyQuestion(copyOffer)}>替换草稿</button>
        <button className="plain" type="button" onClick={() => { setCopyOffer(undefined); input.current?.focus() }}>取消</button>
      </div>}
      {compact && suggestion && <button type="button" className="composer-suggestion"
        aria-label="填入下一句建议" onClick={acceptSuggestion}>{suggestion.text}</button>}
      <div className="composer-input">
        <div ref={mirror} className="composer-mirror" aria-hidden="true">
          {text.split(/(\[Image #\d+\])/).map((part, index) => /^\[Image #\d+\]$/.test(part)
            ? <span key={index} className="composer-image-block">{part}</span> : part)}
        </div>
        <textarea ref={input} aria-label="消息" placeholder={placeholder} rows={1} value={text} spellCheck={false}
          style={height === undefined ? undefined : { height }} onKeyDown={key} onChange={event => update(event.target.value)}
          readOnly={saving} onScroll={event => {
            if (!mirror.current) return
            mirror.current.scrollTop = event.currentTarget.scrollTop
            mirror.current.scrollLeft = event.currentTarget.scrollLeft
          }}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={() => { composing.current = false }} />
      </div>
      <div className="composer-bar" ref={bar}>
        <input ref={imagePicker} aria-label="图片" type="file" accept="image/*" multiple hidden onChange={selectFiles} />
        <input ref={picker} aria-label="文件" type="file" multiple hidden onChange={selectFiles} />
        <input ref={element => { folderPicker.current = element; element?.setAttribute('webkitdirectory', '') }}
          aria-label="文件夹" type="file" multiple hidden onChange={selectFiles} />
        <ComposerPopover icon label="添加" trigger={<Plus size={20} />}>
          {close => <div className="composer-actions">
            <p className="queue-menu-heading" role="presentation">添加</p>
            <button type="button" disabled={saving} onClick={() => { close(); imagePicker.current?.click() }}>
              <ImageIcon size={16} />图片</button>
            <button type="button" disabled={saving} onClick={() => { close(); picker.current?.click() }}>
              <Paperclip size={16} />文件</button>
            <button type="button" disabled={saving} onClick={() => { close(); folderPicker.current?.click() }}>
              <FolderIcon size={16} />文件夹</button>
            <button type="button" disabled={saving} onClick={() => { close(); setSketching(true) }}>
              <PenLine size={16} />绘制草图</button>
            {(appendPause || appendModel) && <p className="queue-menu-heading" role="presentation">队列项</p>}
            {appendPause && <button type="button" disabled={saving} onClick={() => { close(); appendPause() }}>
              <Pause size={16} />暂停器</button>}
            {appendModel && <button type="button" disabled={saving} onClick={() => { close(); appendModel() }}>
              <Settings2 size={16} />模型切换</button>}
          </div>}
        </ComposerPopover>
        {showPermissionControl && permissionOptions && <SessionPermissionSelect value={effectivePermission} options={permissionOptions}
          disabled={saving || savingPermission || !canChangePermission} change={mode => void changePermission(mode)} />}
        {directories && (selection.draft || sessionReady) && <DirectoryPicker config={directories} label="会话工作目录" compact fallback={defaultCwd}
          disabled={saving || directoryBusy || readonly} value={draftCwd} change={setDraftCwd}
          note={directoryQueued && draftCwd ? '使用「模型切换」让选中的目录按队列顺序生效' : undefined} />}
        {turnStyle.preference && <TurnStyleControl preference={turnStyle.preference} change={turnStyle.change} disabled={saving} />}
        <div className="composer-runtime">
          {contextUsage && <ContextMeter usage={contextUsage} />}
          {showsSupplierPicker && <ComposerPopover end className="composer-supplier" label={`供应与额度：${supplierLabel}`}
            onOpen={() => { if (canRefreshModels) void refreshSupplier() }}
            trigger={<span>{supplierLabel}</span>}>
            {close => <>
              {useQuotaPicker && selection.session && <SupplierQuotaPicker session={selection.session}
                groups={supplierGroups(close)} refresh={refreshCombinationQuota} />}
              {!useQuotaPicker && canChooseSupplier && <SupplierList suppliers={suppliers} supplier={supplier}
                unavailable={unresolvedDraftSupplier} label="会话供应" close={close}
                disabled={runtimeBusy} change={value => void changeSupplier(value)} />}
              {supplier === initialSupplier && activeCombinationSupplier !== undefined && <span>
                上次实际供应 {suppliers.find(item => item.id === activeCombinationSupplier)?.label ?? activeCombinationSupplier}
              </span>}
              {!useQuotaPicker && canChooseNextSupplier && <label className="composer-setting">下次供应 <select aria-label="下次供应" disabled={runtimeBusy}
                value={pendingCombinationSupplier === null ? '@default' : pendingCombinationSupplier ?? ''}
                onChange={event => void saveCombinationSupplier(event.target.value === '@default' ? null : event.target.value)}>
                <option value="" disabled>未指定</option>
                {pendingCombinationSupplier !== undefined && !combinationSuppliers.includes(pendingCombinationSupplier) &&
                  <option value={pendingCombinationSupplier ?? '@default'} disabled>待切换供应暂不可用</option>}
                {combinationSuppliers.map(id => <option key={id ?? '@default'} value={id ?? '@default'}>
                  {suppliers.find(item => item.id === id)?.label ?? id ?? '默认供应'}
                </option>)}
              </select></label>}
              {!useQuotaPicker && hasQuota && selection.session && <SupplierQuota session={selection.session} direct={!!supplierQuota} refresh={refreshCombinationQuota}
                rows={quotaRows(suppliers, supplier, combinationQuota)} inline />}
            </>}
          </ComposerPopover>}
          {/* 对齐一代 ChannelPicker：供应与模型之间用「/」分隔，归到同一组运行设置。 */}
          {showsSupplierPicker && canChooseModel && catalog && <span className="composer-sep" aria-hidden="true">/</span>}
          {canChooseModel && catalog && <ModelSelect compact catalog={catalog} model={model} label="会话模型"
            disabled={runtimeBusy} change={value => void changeModel(value)} />}
          {(!!availableEfforts.length || !!effort) && <EffortSelect choices={availableEfforts} value={effort ?? ''}
            label="思考强度" base="默认" disabled={runtimeBusy} change={value => void changeEffort(value)} />}
          <button type="submit" className="send" aria-label="发送" title={sendTooltip} disabled={!canSend}><ArrowUp size={20} /></button>
        </div>
      </div>
    </div>
    {notices.length > 0 && <div className="composer-notices">
      {notices.map(notice => <p key={notice.key} className="composer-notice"
        role={notice.alert ? 'alert' : 'status'}>{notice.text}</p>)}
    </div>}
  </form>
  {(annotating || sketching) && <ImageAnnotator file={annotating}
    close={() => { setAnnotating(undefined); setSketching(false) }}
    save={next => {
      if (annotating) updateFiles(selectedFiles.current.map(file => file === annotating ? next : file))
      else addFiles([next])
      setAnnotating(undefined); setSketching(false)
    }} />}
</>}

