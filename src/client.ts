import type { ArchivePage, ArchiveQuery, Attachment, CollectionPage, CollectionQuery, CommentPage, Conversation, DeliveryDecision, Excerpt, FeedbackCategory, FeedbackDetails, FeedbackSnapshot, FeedbackTaxonomy, Folder, FolderGrants, FolderSort, Harness, HistoryPage, LegacyContinuation, Memo, Overview, QueueControl, Selection, Session, SessionComment, SessionPlacement, SessionRef, SessionRenewal } from './domain.ts'
import type { FolderUpdateOptions, HistoryCursor, TerminalDeliveryState, TerminalModelControl, TerminalQueuePlacement, TerminalQueueView, TerminalRecoveryView, TurnQuestionAnswers } from './domain.ts'
import { isHostPath } from './host-path.ts'
import type { WorkspaceEvent } from './domain.ts'
export type { WorkspaceEvent } from './domain.ts'
import type { DirectoryPeer, PeerDirectoryView, PeerPairing, PeerTaskConversation, PeerTaskInput,
  PeerTaskSession, PeerTaskTurn, PeerTrashItem } from './peer-directory.ts'
import type { PeerConversation, PeerHistoryPage, PeerSpeedTest } from './peer-messages.ts'
import type { PeerDeviceConfig, PeerDeviceView } from './peer-device.ts'
import type { ActivityKind, NewQueueControl, QueuePlanView, SidebarActivity, SidebarOutput } from './domain.ts'
import type { QuotaDetails, QuotaSummary } from './quota.ts'
import type { GoalAction, GoalView } from './goal.ts'
import type { SessionTrigger, TriggerSettings } from './session-trigger.ts'
import type { CombinationPolicy, CombinationSettings } from './combination-settings.ts'
import type { LocalSupplier, LocalSupplierView, SupplierDocument, SupplierSettings } from './supplier-settings.ts'
import type { RuntimeChoice, RuntimePreferences } from './runtime-preferences.ts'
import type { ChatRetryChanges, ChatRetrySettings } from './chat-retry.ts'
import type { TerminalScreenView } from './terminal-choice.ts'
import type { CodexSandbox, ContinuationPermission, DirectoryPage, DocumentDirectoryPage, SessionBoardSave, SessionBoardState,
  SessionDocument, SessionDocumentKind } from './domain.ts'

export class RequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

export interface Submission {
  id: string
  target: Selection
  reopenArchived?: true
  text: string
  files: File[]
  owner?: string
  model?: string | null
  supplier?: string | null
  effort?: string | null
  sandbox?: CodexSandbox
  continuationPermission?: ContinuationPermission
  codexPlan?: boolean
  hostToolApproval?: boolean | 'shared'
  steerTurn?: string
  steerInterrupt?: boolean
  draftEffort?: string | null
  draftTitle?: import('./domain.ts').DraftTitle
  draftPermission?: string | null
  legacyClaudeChoice?: RuntimeChoice
  cwd?: string
  notBefore?: number
}
export interface QueueEditLease { token: string; expiresAt: number; text: string; attachments: Attachment[]; notBefore: number | null; control?: QueueControl; revision?: string }
export interface QueueEditPayload { token: string; text: string; retain: string[]; files: File[]; notBefore: number | null; revision?: string }

interface FolderPermissions { id: string; owner: string; permissions: FolderGrants }

const pathOf = (session: SessionRef) => `/sessions/${session.ai}/${encodeURIComponent(session.id)}`
const commentsOf = (session: SessionRef, item: string) => `${pathOf(session)}/comments/${encodeURIComponent(item)}`
const collectionParams = (query: CollectionQuery, offset?: number) => {
  const params = new URLSearchParams()
  if (offset !== undefined) params.set('offset', String(offset))
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
  return params
}

const viewAsKey = 'lingnet.view-as'
const storedViewAs = () => {
  try { return typeof localStorage === 'undefined' ? '' : localStorage.getItem(viewAsKey) ?? '' } catch { return '' }
}
let viewAs = storedViewAs()
/** 切换身份只改读取视角；写操作仍由真实登录者执行。 */
export function setViewAs(id?: string) {
  viewAs = id ?? ''
  try {
    if (viewAs) localStorage.setItem(viewAsKey, viewAs)
    else localStorage.removeItem(viewAsKey)
  } catch { /* 隐私模式不持久化，本次会话仍然生效 */ }
}
export const viewingAs = () => viewAs

export function createClient(root = '/api') {
  const snapshotTags = new WeakMap<Conversation, string>()
  const embedded = () => typeof window !== 'undefined' && window.parent !== window
  const hostedFrame = () => embedded() && isHostPath(root)
  let renewal: Promise<boolean> | undefined
  let generation = 0
  let nextRenewal = 0

  function renewHostSession(): Promise<boolean> {
    if (renewal) return renewal
    if (Date.now() < nextRenewal) return Promise.resolve(false)
    const parent = window.parent
    const origin = window.location.origin
    renewal = new Promise<boolean>(resolve => {
      function finish(acknowledged: boolean) {
        clearTimeout(timeout)
        window.removeEventListener('message', onMessage)
        if (acknowledged) generation++
        resolve(acknowledged)
      }
      function onMessage(event: MessageEvent) {
        if (event.source === parent && event.origin === origin && event.data?.type === 'lingnet:reconnect') finish(true)
      }
      const timeout = setTimeout(() => finish(false), 5000)
      window.addEventListener('message', onMessage)
      parent.postMessage({ type: 'lingnet:reconnect-request' }, origin)
    }).finally(() => {
      renewal = undefined
      nextRenewal = Date.now() + 2000
    })
    return renewal
  }

  async function waitWithSignal<T>(pending: Promise<T>, signal?: AbortSignal | null) {
    if (!signal) return pending
    signal.throwIfAborted()
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([pending, cancelled]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  async function responseOf(path: string, options?: RequestInit) {
    const headers = new Headers(options?.headers)
    const viewer = viewAs
    if (viewer) headers.set('x-lingnet-view-as', viewer)
    const started = generation
    const send = () => fetch(root + path, { ...options, headers })
    let response = await send()
    const method = (options?.method ?? 'GET').toUpperCase()
    // A native reload is usually brief; replacing the Python host can take over ten seconds.
    if (method === 'GET' && !options?.body && isHostPath(root) &&
        (path === '/overview' || path === '/sidebar-output' || /^\/sessions\/[^/]+\/[^/?]+$/.test(path) ||
          /^\/runtime-preferences\/[^/?]+$/.test(path))) {
      for (const delay of [1000, 4000, 8000]) {
        if (![502, 503, 504].includes(response.status) || response.headers.has('Retry-After')) break
        options?.signal?.throwIfAborted()
        await waitWithSignal(new Promise<void>(resolve => setTimeout(resolve, delay)), options?.signal)
        if (viewer !== viewAs) break
        options?.signal?.throwIfAborted()
        await response.body?.cancel()
        response = await send()
      }
    }
    if (response.status === 401 && hostedFrame() && !headers.has('Authorization')) {
      options?.signal?.throwIfAborted()
      const pending = started === generation ? renewHostSession() : Promise.resolve(true)
      // Multiple reads can arrive with the old cookie while the host renews it. Writes must stay single-shot.
      if ((method === 'GET' || method === 'HEAD') && !options?.body &&
          await waitWithSignal(pending, options?.signal) && viewer === viewAs) {
        options?.signal?.throwIfAborted()
        response = await send()
      }
    }
    if (!response.ok && !(response.status === 304 && headers.has('If-None-Match'))) {
      const detail = await response.json().catch(() => null)
      // 宿主页面负责登录：接口 401 只表示登录衔接尚未恢复，不能让用户去“登录宿主账号”。
      const message = response.status === 401 && embedded() ? '正在重新连接，请稍候…'
        : detail?.detail ?? `请求失败（${response.status}）`
      throw new RequestError(response.status, message)
    }
    return response
  }
  async function request<T>(path: string, options?: RequestInit): Promise<T> {
    return (await responseOf(path, options)).json() as Promise<T>
  }
  function json<T>(path: string, method: string, body?: unknown) {
    return request<T>(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  function terminalPost(path: string, payload: object, files: readonly File[]) {
    if (!files.length) return json<{ ok: true }>(path, 'POST', payload)
    const form = new FormData()
    form.set('payload', JSON.stringify(payload))
    files.forEach(file => form.append('files', file))
    return request<{ ok: true }>(path, { method: 'POST', body: form })
  }
  return {
    combinationSettings(ai: Harness, signal?: AbortSignal) {
      return request<CombinationSettings>('/combination-settings/' + ai, { signal })
    },
    saveCombinationSettings(ai: Harness, revision: string, policy: CombinationPolicy) {
      return json<CombinationSettings>('/combination-settings/' + ai, 'PUT', { revision, policy })
    },
    importCombinations(document: unknown) {
      return json<{ imported: Harness[]; skipped: { ai: Harness; reason: string }[] }>('/combinations/import', 'POST', { document })
    },
    exportCombinations: async () => (await responseOf('/combinations/export')).blob(),
    suppliers: (signal?: AbortSignal) => request<SupplierSettings>('/suppliers', { signal }),
    saveSupplier: (supplier: LocalSupplier) => json<LocalSupplierView>('/suppliers', 'POST', supplier),
    removeSupplier: (id: string) => json<{ ok: true }>('/suppliers/' + encodeURIComponent(id), 'DELETE'),
    importSuppliers: (document: SupplierDocument, replace: boolean) =>
      json<SupplierSettings>('/suppliers/import', 'POST', { document, replace }),
    exportSuppliers: async () => (await responseOf('/suppliers/export')).blob(),
    peerMessages(token = '') {
      const headers = token ? { Authorization: 'Bearer ' + token } : undefined
      const thread = (key: string) => '/peer-messages/' + encodeURIComponent(key)
      const file = (id: string) => '/peer-messages/files/' + encodeURIComponent(id)
      return {
        list: (signal?: AbortSignal) => request<PeerConversation[]>('/peer-messages', { headers, signal }),
        page: (key: string, before?: string, signal?: AbortSignal) =>
          request<PeerHistoryPage>(thread(key) + (before ? '?before=' + encodeURIComponent(before) : ''), { headers, signal }),
        read: (key: string) => request<{ ok: true }>(thread(key) + '/read', { method: 'POST', headers }),
        file: async (id: string) => (await responseOf(file(id), { headers })).blob(),
        fileUrl: (id: string) => root + file(id),
        reveal: (id: string) => request<{ ok: true }>(file(id) + '/reveal', { method: 'POST', headers }),
      }
    },
    peerDirectory(token = '') {
      const root = '/peer-directory'
      const peer = (id: string) => root + '/' + encodeURIComponent(id)
      const files = (id: string, transfer?: string) => peer(id) + '/files' + (transfer ? '/' + encodeURIComponent(transfer) : '')
      function call<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal) {
        const headers: Record<string, string> = {}
        if (token) headers.Authorization = 'Bearer ' + token
        if (data !== undefined) headers['Content-Type'] = 'application/json'
        return request<T>(path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data), signal })
      }
      return {
        list: (signal?: AbortSignal) => call<PeerDirectoryView>(root, 'GET', undefined, signal),
        add: (data: object) => call<DirectoryPeer>(root, 'POST', data),
        import: (config: string) => call<DirectoryPeer>(root + '/import', 'POST', { config }),
        update: (id: string, data: object) => call<DirectoryPeer>(peer(id), 'PUT', data),
        check: (id: string) => call<DirectoryPeer>(peer(id) + '/check', 'POST'),
        delete: (id: string) => call<{ ok: true }>(peer(id), 'DELETE'),
        pairing: (signal?: AbortSignal) => call<PeerPairing>(root + '/pairing', 'GET', undefined, signal),
        device: (signal?: AbortSignal) => call<PeerDeviceView>(root + '/device', 'GET', undefined, signal),
        restartDevice: (expectedPid: number) => call<PeerDeviceView>(root + '/device/restart', 'POST', { expectedPid }),
        saveDevice: (expectedRevision: number, changes: Partial<PeerDeviceConfig>) =>
          call<PeerDeviceView>(root + '/device', 'PUT', { expectedRevision, changes }),
        deviceToken: () => call<{ token: string }>(root + '/device/token'),
        rotateToken: (expectedRevision: number) => call<PeerDeviceView>(root + '/device/token', 'POST', { expectedRevision }),
        send: (id: string, messageId: string, message: string) =>
          call<{ status: 'received' }>(peer(id) + '/messages', 'POST', { messageId, message }),
        speedTest: (id: string, signal?: AbortSignal) => call<PeerSpeedTest>(peer(id) + '/speedtest', 'POST', undefined, signal),
        offerFile: (id: string, data: { id: string; name: string; size: number }, signal?: AbortSignal) =>
          call<{ id: string }>(files(id), 'POST', data, signal),
        uploadFileChunk: (id: string, transfer: string, offset: number, chunk: Blob, signal?: AbortSignal) =>
          request<{ ok: true }>(files(id, transfer) + '/chunks/' + offset, {
            method: 'PUT', body: chunk, signal, headers: {
              'Content-Type': 'application/octet-stream', ...(token ? { Authorization: 'Bearer ' + token } : {}),
            },
          }),
        sendFile: (id: string, transfer: string) => call<{ status: 'received' }>(files(id, transfer) + '/complete', 'POST'),
        cancelFile: (id: string, transfer: string) => call<{ ok: true }>(files(id, transfer), 'DELETE'),
        fetchFile: (id: string, transfer: string, path: string) =>
          call<{ status: 'received' }>(files(id, transfer) + '/fetch', 'POST', { path }),
        sendPath: (id: string, transfer: string, path: string) =>
          call<{ status: 'received' }>(files(id, transfer) + '/local', 'POST', { path }),
        cancelFetch: (id: string, transfer: string, path: string) =>
          call<{ ok: true }>(files(id, transfer) + '/fetch', 'DELETE', { path }),
        tasks: (id: string, signal?: AbortSignal) => call<PeerTaskSession[]>(peer(id) + '/tasks', 'GET', undefined, signal),
        taskSession: (id: string, sessionId: string, signal?: AbortSignal) =>
          call<PeerTaskConversation>(peer(id) + '/tasks/sessions/' + encodeURIComponent(sessionId), 'GET', undefined, signal),
        archivedTasks: (signal?: AbortSignal) => call<PeerTaskSession[]>(root + '/task-archive', 'GET', undefined, signal),
        archivedTask: (sessionId: string, signal?: AbortSignal) =>
          call<PeerTaskConversation>(root + '/task-archive/' + encodeURIComponent(sessionId), 'GET', undefined, signal),
        submitTask: (id: string, requestId: string, task: PeerTaskInput, sessionId?: string) =>
          call<PeerTaskTurn>(peer(id) + '/tasks', 'POST', { requestId, task, sessionId }),
        cancelTask: (id: string, turnId: string) =>
          call<PeerTaskTurn>(peer(id) + '/tasks/turns/' + encodeURIComponent(turnId) + '/cancel', 'POST'),
        trash: (id: string) => call<PeerTrashItem[]>(peer(id) + '/trash'),
        trashFile: (id: string, path: string) => call<PeerTrashItem[]>(peer(id) + '/trash', 'POST', { path }),
        restoreFile: (id: string, record: string) =>
          call<PeerTrashItem[]>(peer(id) + '/trash/' + encodeURIComponent(record) + '/restore', 'POST'),
      }
    },
    identityAccounts: (signal?: AbortSignal) =>
      request<{ accounts: { id: string; name: string; superuser: boolean }[] }>('/identity/accounts', { signal }),
    overview: (signal?: AbortSignal, token?: string) => request<Overview>('/overview', {
      signal, headers: token ? { Authorization: 'Bearer ' + token } : undefined,
    }),
    webRelease: (signal?: AbortSignal) => request<{ asset: string }>('/web-release', { signal, cache: 'no-store' }),
    directories: (path: string, query: string, signal?: AbortSignal) =>
      request<DirectoryPage>(`/directories?${new URLSearchParams({ path, query })}`, { signal }),
    documentDirectories: (path: string, query: string, signal?: AbortSignal) =>
      request<DocumentDirectoryPage>(`/directories?${new URLSearchParams({ path, query, include_files: 'true' })}`, { signal }),
    projectDirectories: (signal?: AbortSignal) => request<{ paths: string[] }>('/directories/projects', { signal }),
    refreshModels: (ai: Harness, supplier: string | null) =>
      json(`/runtime-models/${ai}/refresh`, 'POST', { supplier }),
    archivePage(offset: number, query: ArchiveQuery = {}, signal?: AbortSignal) {
      const params = new URLSearchParams({ offset: String(offset) })
      if (query.q?.trim()) params.set('q', query.q.trim())
      if (query.ais?.length) params.set('ai', query.ais.join(','))
      return request<ArchivePage>(`/archive?${params}`, { signal })
    },
    sidebarActivity: (kind: ActivityKind, signal?: AbortSignal) => request<SidebarActivity>(`/sidebar-activity?kind=${kind}`, { signal }),
    sidebarOutput: (signal?: AbortSignal) => request<SidebarOutput>('/sidebar-output', { signal }),
    folderOwners: (signal?: AbortSignal) => request<Record<string, string>>('/folder-owners', { signal }),
    chatRetrySettings: (signal?: AbortSignal) => request<ChatRetrySettings>('/runtime/chat-retry', { signal }),
    saveChatRetrySettings: (expectedRevision: number, changes: ChatRetryChanges, signal?: AbortSignal) =>
      request<ChatRetrySettings>('/runtime/chat-retry', { method: 'PUT', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision, changes }) }),
    async conversation(session: SessionRef, signal?: AbortSignal, token?: string, previous?: Conversation) {
      const headers = new Headers()
      if (token) headers.set('Authorization', 'Bearer ' + token)
      const tag = previous && previous.session.id === session.id && previous.session.ai === session.ai
        ? snapshotTags.get(previous) : undefined
      if (tag) headers.set('If-None-Match', tag)
      const response = await responseOf(pathOf(session), { signal, headers, cache: 'no-store' })
      if (response.status === 304 && previous) return previous
      const data: Conversation = await response.json()
      const next = response.headers.get('ETag')
      if (next && !data.turn) snapshotTags.set(data, next)
      return data
    },
    markSessionRead: (session: SessionRef, message: string) =>
      json<{ ok: true }>(pathOf(session) + '/read', 'POST', { message }),
    async askSide(session: SessionRef, input: { question: string; images: string[]; sideId?: string }, signal: AbortSignal) {
      const result = await request<{ answer: string; durationMs: number; sideId?: string } | { status: number; detail: string }>(
        pathOf(session) + '/side-questions', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/vnd.lingnet.side+json' },
          body: JSON.stringify(input), signal,
        })
      if ('status' in result) throw new RequestError(result.status, result.detail)
      return result
    },
    closeSide: (session: SessionRef, id: string, signal: AbortSignal) =>
      request<{ ok: true }>(pathOf(session) + '/side-questions/' + encodeURIComponent(id), { method: 'DELETE', signal }),
    triggerTemplates: (signal?: AbortSignal) => request<SessionTrigger[]>('/session-triggers', { signal }),
    saveTrigger: (session: SessionRef, name: string, data: TriggerSettings) =>
      json<SessionTrigger>(pathOf(session) + '/triggers/' + encodeURIComponent(name), 'PUT', data),
    removeTrigger: (session: SessionRef, name: string) =>
      json<{ ok: true }>(pathOf(session) + '/triggers/' + encodeURIComponent(name), 'DELETE'),
    goal: (session: SessionRef, signal?: AbortSignal) => request<GoalView>(pathOf(session) + '/goal', { signal }),
    controlGoal: (session: SessionRef, action: GoalAction) =>
      json<GoalView>(pathOf(session) + '/goal/' + action, 'POST', {}),
    terminalScreen: (session: SessionRef, signal?: AbortSignal) =>
      request<TerminalScreenView>(pathOf(session) + '/terminal-screen', { signal }),
    terminalDelivery: (session: SessionRef, signal?: AbortSignal) =>
      request<TerminalDeliveryState | null>(pathOf(session) + '/terminal-delivery', { signal }),
    terminalInput: (session: SessionRef, request_id: string, input: { text: string; submit: boolean } | { key: string; choice?: string }, files: File[] = []) =>
      terminalPost(pathOf(session) + ('key' in input ? '/terminal-key' : '/terminal-input'), { request_id, ...input }, files),
    terminalReview: (session: SessionRef, request_id: string, delivered: boolean) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-review', 'POST', { request_id, delivered }),
    terminalQueue: (session: SessionRef, signal?: AbortSignal) =>
      request<TerminalQueueView>(pathOf(session) + '/terminal-queue', { signal }),
    terminalQueueImageUrl: (session: SessionRef, item: string, slot: number, digest: string) =>
      `${root}${pathOf(session)}/terminal-queue-image/${encodeURIComponent(item)}/${slot}?${new URLSearchParams({ digest })}`,
    terminalQueuePlan: (session: SessionRef, action: { action: 'start' | 'dismiss' } | { action: 'configure'; enabled: boolean }) =>
      json(pathOf(session) + '/terminal-queue-plan', 'POST', action),
    terminalRecovery: (session: SessionRef, signal?: AbortSignal) =>
      request<TerminalRecoveryView | null>(pathOf(session) + '/terminal-recovery', { signal }),
    renewTerminal: (session: SessionRef, request_id: string, signal?: AbortSignal) =>
      request<TerminalRecoveryView>(pathOf(session) + '/terminal-renew', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request_id }), signal,
      }),
    cancelTerminalRenewal: (session: SessionRef, request_id: string) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-renew-cancel', 'POST', { request_id }),
    reviewTerminalRecovery: (session: SessionRef, request_id: string, delivered: boolean) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-recovery-review', 'POST', { request_id, delivered }),
    enqueueTerminal: (session: SessionRef, request_id: string, text: string, files: File[] = [], guide = false) =>
      terminalPost(pathOf(session) + '/terminal-queue', { request_id, text, ...(guide ? { guide } : {}) }, files),
    guideTerminalQueue: (session: SessionRef, request_id: string) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-guide', 'POST', { request_id }),
    editTerminalQueue: (session: SessionRef, request_id: string, edit_token: string,
      edit: { action: 'start' | 'cancel' } | { action: 'save'; text: string; retain: number[]; imageNumbering?: 'final';
        operation?: string; revision?: string }, files: File[] = []) =>
      terminalPost(pathOf(session) + '/terminal-queue-edit', { request_id, edit_token, ...edit }, files),
    setTerminalPauseControl: (session: SessionRef, request_id: string, resumeAt: number | null, edit: boolean, placement?: TerminalQueuePlacement) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-barrier', 'POST', { request_id, resumeAt, edit, placement }),
    setTerminalModelControl: (session: SessionRef, request_id: string, settings: TerminalModelControl, edit: boolean, placement?: TerminalQueuePlacement) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-model', 'POST', { request_id, settings, edit, placement }),
    moveTerminalQueue: (session: SessionRef, request_id: string, placement: TerminalQueuePlacement) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-move', 'POST', { request_id, placement }),
    reviewTerminalQueue: (session: SessionRef, request_id: string, delivered: boolean) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-review', 'POST', { request_id, delivered }),
    pauseTerminalQueue: (session: SessionRef, paused: boolean) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-pause', 'POST', { paused }),
    removeTerminalQueue: (session: SessionRef, request_id: string) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-remove', 'POST', { request_id }),
    changeTerminalQueueComment: (session: SessionRef, request_id: string, comment_id: string,
      change: { action: 'create' | 'edit'; remark: string; tag: string } | { action: 'remove' }) =>
      json<{ ok: true }>(pathOf(session) + '/terminal-queue-comment', 'POST', { request_id, comment_id, ...change }),
    sessionDocuments: (session: SessionRef, signal?: AbortSignal) =>
      request<SessionDocument[]>(pathOf(session) + '/documents', { signal }),
    addSessionDocument: (session: SessionRef, path: string, kind: SessionDocumentKind) =>
      json<SessionDocument>(pathOf(session) + '/documents', 'POST', { path, kind }),
    removeSessionDocument: (session: SessionRef, path: string) =>
      json<{ ok: true }>(pathOf(session) + '/documents?' + new URLSearchParams({ path }), 'DELETE'),
    sessionDocumentUrl: (session: SessionRef, path: string) =>
      root + pathOf(session) + '/documents/download?' + new URLSearchParams({ path }),
    sessionBoard: (session: SessionRef, signal?: AbortSignal) =>
      request<SessionBoardState>(pathOf(session) + '/board', { signal }),
    configureSessionBoard: (session: SessionRef, enabled: boolean) =>
      json<SessionBoardState>(pathOf(session) + '/board', 'PUT', { enabled }),
    saveSessionBoard: (session: SessionRef, content: string, baseRevision: string, force = false) =>
      json<SessionBoardSave>(pathOf(session) + '/board', 'PUT', { content, baseRevision, force }),
    replyFileUrl: (session: SessionRef) => root + pathOf(session) + '/reply-files',
    legacyCheckpoint: (session: SessionRef, signal?: AbortSignal) =>
      request<LegacyContinuation>(pathOf(session) + '/legacy-checkpoint', { signal }),
    history: (session: SessionRef, before: HistoryCursor, signal?: AbortSignal) => request<HistoryPage<HistoryCursor>>(
      `${pathOf(session)}/history?` + new URLSearchParams({ before: String(before) }), { signal }),
    comments: (session: SessionRef, item: string, offset = 0, signal?: AbortSignal) =>
      request<CommentPage>(`${commentsOf(session, item)}?offset=${offset}`, { signal }),
    feedbackSnapshot: (session: SessionRef, item: string, comment: string, signal?: AbortSignal) =>
      request<FeedbackSnapshot>(`${commentsOf(session, item)}/${encodeURIComponent(comment)}`, { signal }),
    collection: (query: CollectionQuery, offset = 0, signal?: AbortSignal) =>
      request<CollectionPage>('/collection?' + collectionParams(query, offset), { signal }),
    feedbackTaxonomy: (signal?: AbortSignal) => request<FeedbackTaxonomy>('/collection/taxonomy', { signal }),
    saveFeedbackCategory: (data: Partial<Pick<FeedbackCategory, 'label' | 'description' | 'archived'>>, key?: string) =>
      json<FeedbackCategory>('/collection/categories' + (key ? '/' + encodeURIComponent(key) : ''), key ? 'PATCH' : 'POST', data),
    renameFeedbackTag: (old: string, value: string) => json<{ changed: number }>('/collection/tags/rename', 'POST', { old, new: value }),
    exportFeedback: async (query: CollectionQuery, signal?: AbortSignal) =>
      (await responseOf('/collection/export?' + collectionParams(query), { signal })).blob(),
    setFavorite: (session: SessionRef, item: string, favorite: boolean) =>
      json<{ favorite: boolean }>(`${pathOf(session)}/favorites/${encodeURIComponent(item)}`, favorite ? 'PUT' : 'DELETE'),
    setWatched: (session: SessionRef, item: string, watched: boolean) =>
      json<{ watched: boolean }>(`${pathOf(session)}/watches/${encodeURIComponent(item)}`, watched ? 'PUT' : 'DELETE'),
    addComment: (session: SessionRef, item: string, remark: string, tag: string, feedback?: FeedbackDetails) =>
      json<SessionComment>(commentsOf(session, item), 'POST', { remark, tag, feedback }),
    editComment: (session: SessionRef, item: string, id: string, remark: string, tag: string, feedback?: FeedbackDetails) =>
      json(`${commentsOf(session, item)}/${encodeURIComponent(id)}`, 'PUT', { remark, tag, feedback }),
    removeComment: (session: SessionRef, item: string, id: string) =>
      json(`${commentsOf(session, item)}/${encodeURIComponent(id)}`, 'DELETE'),
    archive: (session: SessionRef) => json<Session>(pathOf(session) + '/archive', 'POST'),
    renew: (session: SessionRef, signal?: AbortSignal) => request<SessionRenewal>(pathOf(session) + '/renew', { method: 'POST', signal }),
    renewal: (session: SessionRef, id: string, signal?: AbortSignal) =>
      request<SessionRenewal | null>(pathOf(session) + '/renew?id=' + encodeURIComponent(id), { signal }),
    rename: (session: SessionRef, name: string) => json<Session>(pathOf(session), 'PATCH', { name }),
    setSessionPinned: (session: SessionRef, pinned: boolean) => json<Session>(pathOf(session) + '/pinned', 'PUT', { pinned }),
    orderPinned: (target: SessionRef, relative: SessionRef | null, after: boolean) =>
      json<{ ok: true }>('/pinned-order', 'PUT', { target, relative, after }),
    createFolder: (name: string, harness: Harness, model?: string | null, cwd?: string | null, effort?: string | null,
      supplier?: string | null, permissionMode?: string | null) =>
      json<Folder>('/folders', 'POST', { name, harness, model, cwd, effort, supplier, permissionMode }),
    updateFolder: (id: string, name?: string, sort?: FolderSort, model?: string | null, cwd?: string | null, effort?: string | null,
      options?: FolderUpdateOptions) =>
      json(`/folders/${encodeURIComponent(id)}`, 'PATCH', { name, sort, model, cwd, effort, ...options }),
    runtimePreferences: (ai: Harness, signal?: AbortSignal) =>
      request<RuntimePreferences>(`/runtime-preferences/${ai}`, { signal, cache: 'no-store' }),
    rememberRuntimeChoice: (ai: Harness, choice: RuntimeChoice, previous?: RuntimeChoice, session?: string) =>
      json<RuntimePreferences>(`/runtime-preferences/${ai}`, 'PUT', { choice, previous, session }),
    setSessionModel: (session: SessionRef, model: string | null) => json<Session>(pathOf(session) + '/model', 'PUT', { model }),
    setSessionSupplier: (session: SessionRef, supplier: string | null) =>
      json<Session>(pathOf(session) + '/model', 'PUT', { supplier }),
    setCombinationSupplier: (session: SessionRef, supplier: string | null) =>
      json<{ supplier: string | null }>(pathOf(session) + '/combination-supplier', 'PUT', { supplier }),
    setSessionPermission: (session: SessionRef, mode: string) =>
      json<{ mode: string }>(pathOf(session) + '/permission', 'PUT', { mode }),
    supplierQuota: (session: SessionRef, supplier: string | null, signal: AbortSignal) =>
      request<QuotaDetails | null>(pathOf(session) + '/quota?' + new URLSearchParams({ supplier: supplier ?? '' }), { signal }),
    supplierQuotaSummaries: (session: SessionRef, signal: AbortSignal) =>
      request<{ supplier: string | null; summary?: QuotaSummary }[]>(pathOf(session) + '/quota?view=summary', { signal }),
    setSessionEffort: (session: SessionRef, effort: string | null) => json<Session>(pathOf(session) + '/model', 'PUT', { effort }),
    changeQueuedModel: (session: SessionRef, id: string, model: string | null) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/model`, 'PUT', { model }),
    changeQueuedSupplier: (session: SessionRef, id: string, supplier: string | null) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/model`, 'PUT', { supplier }),
    resetQueuedEffort: (session: SessionRef, id: string) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/model`, 'PUT', { effort: null }),
    removeFolder: (id: string) => json(`/folders/${encodeURIComponent(id)}`, 'DELETE'),
    sortFolder: (id: string, sort: FolderSort) => json(`/folders/${encodeURIComponent(id)}/sort`, 'PUT', { sort }),
    orderFolders: (ids: string[]) => json('/folders/order', 'PUT', { ids }),
    folderPermissions: (id: string, signal?: AbortSignal) => request<FolderPermissions>(`/folders/${encodeURIComponent(id)}/permissions`, { signal }),
    replaceFolderPermissions: (id: string, grants: FolderGrants) => json<FolderPermissions>(`/folders/${encodeURIComponent(id)}/permissions`, 'PUT', grants),
    placeSession: (session: SessionRef, placement: SessionPlacement) => json<Session>(pathOf(session) + '/placement', 'PUT', placement),
    send(submission: Submission) {
      const form = new FormData()
      const { files, steerTurn: _steerTurn, steerInterrupt: _steerInterrupt, ...payload } = submission
      form.set('payload', JSON.stringify(payload))
      for (const file of submission.files) form.append('files', file, file.name)
      return request<{ session: Session; queued: boolean }>('/submissions', { method: 'POST', body: form })
    },
    stop: (session: SessionRef) => json(pathOf(session) + '/stop', 'POST'),
    decideTool: (session: SessionRef, turnId: string, id: string, allow: boolean) =>
      json(pathOf(session) + '/tool-approval/' + encodeURIComponent(id), 'POST', { turnId, allow }),
    answerTool: (session: SessionRef, turnId: string, id: string, answers: TurnQuestionAnswers | null) =>
      json(pathOf(session) + '/tool-question/' + encodeURIComponent(id), 'POST', { turnId, answers }),
    planQueue: (session: SessionRef, mode: 'preview' | 'immediate' = 'preview') =>
      json<QueuePlanView>(pathOf(session) + '/queue/plan', 'POST', { mode }),
    setAutoQueuePlan: (session: SessionRef, enabled: boolean) => json(pathOf(session) + '/queue/autoplan', 'PUT', { enabled }),
    applyQueuePlan: (session: SessionRef, id: string) => json<QueuePlanView>(pathOf(session) + '/queue/plan', 'PUT', { id }),
    dismissQueuePlan: (session: SessionRef, id: string) => json(pathOf(session) + '/queue/plan', 'DELETE', { id }),
    pauseQueue: (session: SessionRef, paused: boolean) => json(pathOf(session) + '/queue/paused', 'PUT', { paused }),
    orderQueue: (session: SessionRef, ids: string[]) => json(pathOf(session) + '/queue/order', 'PUT', { ids }),
    setQueuedWeight: (session: SessionRef, id: string, weight: number) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/weight`, 'PUT', { weight }),
    addQueueControl: (session: SessionRef, id: string, control: NewQueueControl, placement?: { anchor: string; side: 'before' | 'after' }) =>
      json<{ id: string }>(pathOf(session) + '/queue/controls', 'POST', { id, control, placement }),
    saveQueueControl: (session: SessionRef, id: string, token: string, control: QueueControl, supplier?: string | null) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/control`, 'PUT', { token, control, supplier }),
    beginQueueEdit: (session: SessionRef, id: string, token?: string) =>
      json<QueueEditLease>(pathOf(session) + `/queue/${encodeURIComponent(id)}/edit`, 'POST', token ? { token } : undefined),
    renewQueueEdit: (session: SessionRef, id: string, token: string) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/edit/lease`, 'PUT', { token }),
    cancelQueueEdit: (session: SessionRef, id: string, token: string) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/edit`, 'DELETE', { token }),
    saveQueueEdit(session: SessionRef, id: string, { files, ...payload }: QueueEditPayload) {
      const form = new FormData()
      form.set('payload', JSON.stringify(payload))
      for (const file of files) form.append('files', file, file.name)
      return request(pathOf(session) + `/queue/${encodeURIComponent(id)}/edit`, { method: 'PUT', body: form })
    },
    retry: (session: SessionRef, id: string) => json(pathOf(session) + `/queue/${encodeURIComponent(id)}/retry`, 'POST'),
    reconcileDelivery: (session: SessionRef, id: string, decision: DeliveryDecision, revision: number, note: string) =>
      json(pathOf(session) + `/queue/${encodeURIComponent(id)}/reconcile`, 'POST', { decision, revision, note, confirmed: true }),
    removeQueued: (session: SessionRef, id: string) => json(pathOf(session) + `/queue/${encodeURIComponent(id)}`, 'DELETE'),
    steerQueued: (session: SessionRef, id: string, turnId: string, interrupt?: boolean) =>
      json<{ result: 'accepted' | 'rejected' | 'unknown' | 'interrupting' }>(
        pathOf(session) + `/queue/${encodeURIComponent(id)}/steer`, 'POST', { turnId, interrupt }),
    guideInterruptedTurn: (session: SessionRef, id: string) =>
      json<{ result: 'accepted' }>(pathOf(session) + `/queue/${encodeURIComponent(id)}/steer`, 'POST', { interrupted: true }),
    saveMemo: (session: SessionRef, text: string, id?: string) => json<Memo>(
      pathOf(session) + '/memos' + (id ? '/' + encodeURIComponent(id) : ''), id ? 'PUT' : 'POST', { text }),
    removeMemo: (session: SessionRef, id: string) => json(pathOf(session) + `/memos/${encodeURIComponent(id)}`, 'DELETE'),
    readExcerpt: (session: SessionRef, id: string, signal?: AbortSignal) =>
      request<Excerpt>(pathOf(session) + `/excerpts/${encodeURIComponent(id)}`, { signal }),
    saveExcerpt: (session: SessionRef, messageId: string, text: string) => json<Excerpt>(
      pathOf(session) + `/excerpts/${encodeURIComponent(messageId)}`, 'PUT', { text }),
    removeExcerpt: (session: SessionRef, messageId: string) => json(pathOf(session) + `/excerpts/${encodeURIComponent(messageId)}`, 'DELETE'),
    attachmentBlob: async (attachment: Attachment, signal: AbortSignal) =>
      (await responseOf(`/attachments/${encodeURIComponent(attachment.id)}`, { signal })).blob(),
    attachmentUrl: (attachment: Attachment, image = false) =>
      `${root}/attachments/${encodeURIComponent(attachment.id)}${image ? '?view=image' : ''}`,
    async readToolOutput(attachment: Attachment, signal: AbortSignal) {
      const response = await responseOf(`/attachments/${encodeURIComponent(attachment.id)}`, { signal })
      if (!response.body) throw new RequestError(502, '工具结果为空')
      return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text()
    },
    subscribe(update: (event: WorkspaceEvent) => void, connected: (online: boolean) => void) {
      const controller = new AbortController()
      let stream: EventSource
      let retry: ReturnType<typeof setTimeout> | undefined
      let probe: AbortController | undefined
      function open() {
        if (controller.signal.aborted) return
        const current = stream = new EventSource(root + '/events')
        current.onopen = () => {
          if (current !== stream || controller.signal.aborted) return
          probe?.abort()
          connected(true)
        }
        current.onerror = () => {
          if (current !== stream || controller.signal.aborted) return
          connected(false)
          if (!hostedFrame() || current.readyState !== EventSource.CLOSED || retry !== undefined) return
          // The cookie probe can outlive several stream attempts. A slow overview must not delay event delivery.
          if (!probe || probe.signal.aborted) {
            const pending = probe = new AbortController()
            void responseOf('/overview', { signal: pending.signal }).then(response => response.body?.cancel())
              .catch(() => {}).finally(() => { if (probe === pending) probe = undefined })
          }
          retry = setTimeout(() => { retry = undefined; open() }, 1500)
        }
        current.onmessage = event => update(JSON.parse(event.data) as WorkspaceEvent)
      }
      open()
      return () => { controller.abort(); probe?.abort(); clearTimeout(retry); stream.close() }
    },
  }
}

export const api = createClient(typeof document === 'undefined' ? '/api' : new URL('./api', document.baseURI).pathname)
