import { folderRoles, harnesses, keyOf, type ArchivePage, type ArchiveQuery, type ChatMessage, type Conversation, type Excerpt, type Folder, type FolderGrants, type FolderSort, type Harness, type HistoryPage,
  type ActivityKind, type ActivitySpan, type Memo, type Overview, type QueueItem, type Session, type SessionRef, type SidebarActivity, type ToolActivity } from '../src/domain.ts'
import { ServiceError } from './repository.ts'
import { AgentLedger, type AgentEvent } from '../src/agents.ts'
import { LegacyAgentEvidence } from './legacy-agent-evidence.ts'
import { LegacyActivity } from './legacy-activity.ts'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { defaultFeedbackTag, feedbackDetails } from './feedback-details.ts'
import { hasFeedback, validFolderDisplayLimit, type FeedbackCategory, type FeedbackDetails, type FeedbackSnapshot, type FolderRuntimeDefaultsByHarness, type LegacyCheckpoint, type LegacyOutboxState } from '../src/domain.ts'
import { parseFeedbackSnapshot } from './feedback-snapshot.ts'
import { readLegacyOutbox, readLegacyReceipt, verifyLiveDelivery } from './legacy-outbox.ts'
import type { LegacyDeliveryRow } from './legacy-delivery-source.ts'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { folderRuntimeDefaults, type DirectoryEntry, type DirectoryPage, type RuntimeModels, type RuntimeSupplier,
  type Selection } from '../src/domain.ts'
import { emptyRuntimePreferences, type RuntimeChoice } from '../src/runtime-preferences.ts'
import { legacyRuntimePreferences } from './legacy-runtime-preferences.ts'

interface LegacySession {
  ai: string; id: string; name: string; folder?: string; cwd?: string; updated_at: number; status: string
  memo_count?: number; queue_count?: number; parent?: SessionRef | null
  unread?: number; unseen?: boolean; failed?: boolean; agents?: number; tokens_per_sec?: number
  spans?: ActivitySpan[]
  created_at?: number; run_id?: string | null; replaces?: unknown[]
}
interface LegacyOverview {
  folders?: { id: string; name: string; owner?: string; permission?: Folder['permission']; default_cwd?: string; settings?: { harness?: string; limit?: number;
    configs?: Partial<Record<Harness, { model?: string; effort?: string; resource?: string; permission_mode?: string }>> } }[]
  folder_sorts?: Record<string, string>
  web: LegacySession[]; auto: LegacySession[]; terminal: LegacySession[]; terminal_label?: string
  history_counts?: Partial<Record<Harness, number>>
  viewer?: { id?: unknown; name?: unknown; superuser?: unknown } | null
  users?: { id: string; name: string }[]
}
interface LegacyItem extends AgentEvent { mid?: string; ts?: number; text?: string; model?: string; src?: string
  source_session_id?: string; truncated?: number; index?: number
  tokens?: { input?: number; output?: number; cached_input?: number; cache_write_input?: number;
    cache_write_long_input?: number; incomplete?: boolean; scope?: 'main-loop' }
  cost?: (import('../src/domain.ts').MessageCost & { basis?: string }) | null
}
interface LegacyPermission { request_id: string; tool_name: string; input: Record<string, unknown> }
interface LegacyRun { run_id: string; done?: boolean; session_id?: string; delivered?: boolean; unavailable?: boolean;
  prompt?: string; started_at?: number;
  pending_permissions?: LegacyPermission[] }
interface LegacyPage { items: LegacyItem[]; start: number; total?: number; active_run?: LegacyRun | null }
interface LegacyClaudeModels {
  default_model?: string
  models: { id: string; efforts?: string[]; default_effort?: string }[]
  channels: { resource: string; label: string; families: { models: string[] }[] }[]
}

function toolText(text: string, sourceLength?: number) {
  // LingNet1's recorded truncation length is measured in Unicode code points.
  let count = 0
  let end = 0
  for (const character of text) {
    if (count < 12_000) end += character.length
    count++
  }
  const length = sourceLength !== undefined && Number.isSafeInteger(sourceLength) ? Math.max(count, sourceLength) : count
  return { text: text.slice(0, end), length }
}

type LegacyToolBody = { preview: ReturnType<typeof toolText>; gzip: Uint8Array; sha256: string }
function toolBody(content: string): LegacyToolBody {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.length > 24 * 1024 * 1024) throw new ServiceError(413, '旧版单条工具结果超出容量上限')
  return { preview: toolText(content), gzip: gzipSync(bytes, { level: 1 }),
    sha256: createHash('sha256').update(bytes).digest('hex') }
}

type LegacyToolReceipt = { details: Pick<ToolActivity, 'status' | 'output'>; body?: LegacyToolBody }

/** Link a legacy call and receipt by native thread and ID, including across migration pages. */
class LegacyToolLedger {
  private calls = new Map<string, ToolActivity>()
  private results = new Map<string, LegacyToolReceipt>()
  readonly fullOutputs = new Map<ToolActivity, Uint8Array>()
  bytes = 0

  private apply(call: ToolActivity, receipt: LegacyToolReceipt) {
    Object.assign(call, receipt.details)
    if (receipt.body) this.fullOutputs.set(call, receipt.body.gzip)
  }

  ingest(item: LegacyItem, band: number, owner: ChatMessage | undefined, body?: LegacyToolBody) {
    const result = item.kind === 'tool_result'
    if (!result && item.kind !== 'tool' && item.kind !== 'tool_use') return
    const id = result ? item.tool_use_id ?? item.id : item.id
    if (typeof id !== 'string' || !id || id.length > 256) return
    const source = typeof item.source_session_id === 'string' ? item.source_session_id : band
    const key = JSON.stringify([source, id])
    if (result) {
      if (this.results.has(key)) return
      const output = typeof item.content === 'string' ? toolText(item.content, item.truncated) : undefined
      const details = { status: item.is_error ? 'failed' as const : 'completed' as const, output }
      const receipt = { details, body }
      this.results.set(key, receipt)
      this.bytes += Buffer.byteLength(JSON.stringify(details)) + (body?.gzip.byteLength ?? 0)
      const call = this.calls.get(key)
      if (call) this.apply(call, receipt)
    } else if (owner && typeof item.name === 'string' && item.name.trim() && !this.calls.has(key)) {
      const input = item.input === undefined ? undefined : toolText(JSON.stringify(item.input, null, 2))
      const call: ToolActivity = { id: key, name: item.name.slice(0, 256), status: 'unknown', input }
      this.bytes += Buffer.byteLength(JSON.stringify(call))
      const receipt = this.results.get(key)
      if (receipt) this.apply(call, receipt)
      this.calls.set(key, call)
      owner.activity ??= []
      owner.activity.push(call)
    }
  }
}
interface LegacyArchive { items: LegacySession[]; has_more: boolean }
export interface LegacyQueue {
  manual_paused?: boolean
  operator_paused?: boolean
  auto_recovery?: unknown
  failed_turn?: boolean
  turn_status?: string | null
  migration?: number
  checkpoint?: unknown
  settings?: unknown
  plan?: unknown
  holding?: boolean
  autoplan?: boolean
  autoplan_settings?: unknown
  items: LegacyQueueRow[]
}
interface LegacyQueueRow {
  id: string; text: string; state: string; error?: string; created_at: number; not_before?: number; updated_at?: number; sent_at?: number
  ai?: string; session_id?: string; channel?: string; kind?: string; attachments?: unknown; comments?: unknown
  control?: unknown; options?: unknown; request_id?: string; steer?: boolean; editing?: boolean
}
export interface QueuedUpload { path: string; name: string; size?: number; mediaType?: string }
export interface LegacyQueuedItem {
  metadata: NonNullable<QueueItem['legacy']>
  text: string; createdAt: number; notBefore?: number; error?: string; files: QueuedUpload[]
  comments: { id: string; remark: string; tag: string; createdAt: number; author?: string }[]
}
export interface LegacyOutbox {
  state: LegacyOutboxState
  rows: LegacyQueuedItem[]
  checkpoint?: { evidence: LegacyCheckpoint; files: QueuedUpload[]; nativeDocumentText?: string;
    nativeImageInputs?: LegacyCheckpointImage[] }
}
export type LegacyCheckpointImage = { index: number; path: string; mime: string }
export interface LegacyReceipt {
  source: 'outbox' | 'chat'
  id: string
  requestId: string | null
  delivered: boolean | null
}
interface LegacyMemo { id: string; text: string; updated_at: number }
interface LegacyExcerpt { message_id: string; text?: string; content?: string; updated_at?: number; role?: string; ts?: number | null }
export interface LegacyFolderAcl { owner: string; grants: FolderGrants; configured?: boolean; defaultAudience?: 'codeyun' }
export interface LegacyComment {
  id: string; message: string; role: ChatMessage['role']; remark: string; tag: string; createdAt: number; updatedAt?: number
  author?: string
  feedback?: FeedbackDetails
  snapshot?: FeedbackSnapshot
}
export interface LegacyFavorite { message: string; role?: ChatMessage['role']; createdAt: number | null }
interface LegacyFavoritePage {
  ai: string; session_id: string; items: { message_id: string; role: ChatMessage['role']; created_at: number }[];
  next_offset: number | null
}
const colors = ['#4e78cf', '#7377b5', '#ad6f86', '#438676', '#8f7544']
const knownHarness = (ai: string | undefined): ai is Harness => harnesses.includes(ai as Harness)
const millis = (value: number) => value >= 1e11 ? value : value * 1000
function legacyExcerpt(item: LegacyExcerpt): Excerpt {
  const createdAt = typeof item.ts === 'number' && Number.isFinite(item.ts) ? millis(item.ts) : undefined
  const role = item.role === 'user' || item.role === 'assistant' ? item.role : undefined
  return { messageId: item.message_id, text: item.text ?? item.content ?? '',
    updatedAt: typeof item.updated_at === 'number' ? millis(item.updated_at) : createdAt ?? 0,
    ...(role ? { source: { role, createdAt } } : {}) }
}
const archiveFolder = { id: 'history', name: '旧版归档', writable: false, color: '#6e8099', harness: 'codex', source: 'archive' } as const
const archiveLimit = 60
const migrationArchiveLimit = 200

export class LegacyArchivePaginationMoved extends ServiceError {
  constructor() { super(409, '旧版归档目录分页期间出现重复会话') }
}
const legacySort = (order?: string): FolderSort =>
  order === 'updated' ? 'updated-desc' : order === 'created-desc' || order === 'updated-desc' || order === 'updated-asc' ? order : 'created-asc'

function readPermissionMode(value: unknown) {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || value.length > 100 || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ServiceError(409, '旧版会话权限格式无效')
  }
  return value
}

export async function boundedLegacyBody(stream: ReadableStream<Uint8Array>, maximum: number) {
  let size = 0
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, size)
      size += value.byteLength
      if (size > maximum) throw new ServiceError(413, '旧版迁移响应超出容量上限')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}

function sessionRow(item: LegacySession, folder: string, archived: boolean): Session | undefined {
  if (!knownHarness(item.ai)) return undefined
  const sidebarState = { ...(item.status === 'waiting' ? { waiting: true as const } : {}),
    ...(item.status === 'closed' ? { closed: true as const } : {}),
    ...(Number.isSafeInteger(item.unread) && item.unread! > 0 ? { unread: item.unread } : {}),
    ...(item.unseen === true ? { unseen: true as const } : {}), ...(item.failed === true ? { failed: true as const } : {}),
    ...(Number.isSafeInteger(item.agents) && item.agents! > 0 ? { agents: item.agents } : {}),
    ...(Number.isFinite(item.tokens_per_sec) && item.tokens_per_sec! > 0 ? { outputRate: item.tokens_per_sec } : {}) }
  return { ai: item.ai, id: item.id, name: item.name || item.id, folder, parent: item.parent ?? null,
    cwd: item.cwd || undefined,
    updatedAt: millis(item.updated_at), status: ['busy', 'waiting', 'shell'].includes(item.status) ? 'busy' : 'idle',
    ...(Object.keys(sidebarState).length ? { sidebarState } : {}),
    archived, memoCount: item.memo_count ?? 0, queueCount: item.queue_count ?? 0 }
}

function unstartedRegistration(row: LegacySession | undefined) {
  return !!row && row.status === 'idle' && !row.cwd && !row.run_id && Array.isArray(row.replaces) && !row.replaces.length &&
    typeof row.created_at === 'number' && Number.isFinite(row.created_at) && !!row.created_at && row.created_at === row.updated_at
}


/** Old native records append the upload list to the user's prompt. */
function splitFileNote(text: string) {
  const heading = '\n\n附件（已保存在本机）：\n'
  const annotated = '\n\n' + text
  const start = annotated.lastIndexOf(heading)
  if (start < 0) return { text, files: [] }
  const files = []
  for (const line of annotated.slice(start + heading.length).trimEnd().split('\n')) {
    const entry = /^- (.+?)（(.*)，(\d+) 字节）$/.exec(line)
    if (!entry) return { text, files: [] }
    const [, path, name, size] = entry
    if (!path || !name || !/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return { text, files: [] }
    files.push({ path, name, size: Number(size) })
  }
  return { text: annotated.slice(0, start).trim(), files }
}

export const legacyHistoryPageLimit = 500
export const wideLegacyHistoryPageLimit = 2_000
export type LegacyHistoryPageLimit = typeof legacyHistoryPageLimit | typeof wideLegacyHistoryPageLimit
const historyPageBytes = 20 * 1024 * 1024

/** The local comparison and Claude Code compatibility views use the same LingNet workspace. */
export class LegacyReader {
  private base: URL
  private token: string
  private historyPageLimit: LegacyHistoryPageLimit
  private catalog?: Overview
  private pending?: Promise<Overview>
  private registrations = new WeakMap<Overview, ReadonlySet<string>>()
  private activities = new Map<string, LegacyActivity>()
  private timer?: ReturnType<typeof setInterval>
  private readonly writableClaude: boolean
  constructor(origin: string, token: string, historyPageLimit: LegacyHistoryPageLimit = legacyHistoryPageLimit,
    writableClaude = false) {
    const url = new URL(origin)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('旧版兼容入口必须是本机 HTTP 服务')
    }
    this.base = url
    this.token = token
    this.historyPageLimit = historyPageLimit
    this.writableClaude = writableClaude
  }
  private async request(path: string, signal = AbortSignal.timeout(25000), method = 'GET', body?: FormData | string) {
    try {
      return await fetch(new URL('/api/lingnet/admin' + path, this.base), {
        headers: { Authorization: 'Bearer ' + this.token,
          ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
        method, body, signal, redirect: 'error',
      })
    } catch (error) {
      throw new ServiceError(503, method === 'GET' ? '旧版灵网读取失败' : '旧版灵网连接失败', {
        cause: new Error(`${method} ${path.split('?')[0]} ${signal.aborted ? '请求中止' : '连接失败'}`, { cause: error }),
      })
    }
  }
  private async write<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, data?: object): Promise<T> {
    if (!this.token) throw new ServiceError(403, '需要旧版灵网本机凭据')
    const response = await this.request(path, undefined, method, data instanceof FormData ? data : data && JSON.stringify(data))
    const bytes = response.body && await boundedLegacyBody(response.body, 512 * 1024)
    let value
    try { value = bytes && JSON.parse(bytes.toString('utf8')) }
    catch { throw new ServiceError(502, '旧版灵网写入响应无法读取') }
    if (!response.ok) throw new ServiceError(response.status,
      typeof value?.detail === 'string' ? value.detail : '旧版灵网拒绝操作')
    return value as T
  }
  private claudeFolder(view: Overview, id: string) {
    const folder = view.folders.find(row => row.id === id && !row.source)
    if (!folder || folder.permission === 'read' ||
        (view.viewer && !view.viewer.superuser && folder.permission !== 'edit' && folder.permission !== 'manage')) {
      throw new ServiceError(403, '这个分组不可发送 Claude Code 消息')
    }
    return folder
  }
  private claudeSession(view: Overview, target: SessionRef) {
    const session = view.sessions.find(row => keyOf(row) === keyOf(target) && !row.archived && !row.liveTerminal)
    if (target.ai !== 'claude-code' || !session) throw new ServiceError(404, 'Claude Code 网页会话不存在')
    this.claudeFolder(view, session.folder)
    return session
  }
  async claudeCatalog(refresh = false) {
    const data = await this.get<LegacyClaudeModels>('/chat/claude-code/channels' + (refresh ? '?refresh=true' : ''))
    if (!data) throw new ServiceError(503, '旧版 Claude Code 模型目录暂不可用')
    const modelEfforts = Object.fromEntries(data.models.map(model => [model.id,
      { efforts: model.efforts ?? [], defaultEffort: model.default_effort || undefined }]))
    const catalog = (models: string[]): RuntimeModels => ({ models, modelEfforts,
      defaultModel: models.includes(data.default_model ?? '') ? data.default_model : undefined })
    const defaults = catalog([...new Set([...data.models.map(model => model.id),
      ...data.channels.flatMap(channel => channel.families.flatMap(family => family.models))])])
    const suppliers: RuntimeSupplier[] = [{ id: null, label: '自动选择供应', catalog: defaults },
      ...data.channels.map(channel => ({ id: channel.resource, label: channel.label,
        catalog: catalog([...new Set(channel.families.flatMap(family => family.models))]) }))]
    return { defaults, suppliers }
  }
  async claudeInfo() {
    const configs = await this.get<{ id: string; cwd: string; permission_modes: Record<string, string> }[]>('/chat')
    return configs?.find(config => config.id === 'claude-code')
  }
  async claudeDirectories(path: string, query: string) {
    return this.get<DirectoryPage & { roots: DirectoryEntry[] }>('/directories?' + new URLSearchParams({ path, query }))
  }
  async claudeProjects() { return this.get<{ paths: string[] }>('/directories/projects') }
  async claudePreferences(choice?: RuntimeChoice, sessionId?: string) {
    const path = '/chat/claude-code/model-preferences'
    let value: unknown
    if (choice) {
      const settings = { resource: choice.supplier ?? '', model: choice.model ?? '', effort: choice.effort ?? '' }
      if (sessionId) {
        this.claudeSession(await this.overview(), { ai: 'claude-code', id: sessionId })
        await this.write('PUT', '/chat/claude-code/sessions/' + encodeURIComponent(sessionId) + '/settings', settings)
      }
      value = await this.write('PUT', path, settings)
    } else value = await this.get(path)
    return legacyRuntimePreferences(value, resource => resource) ?? emptyRuntimePreferences
  }
  async claudeQueue(target: SessionRef, action: 'pause' | 'retry' | 'remove', value: boolean | string) {
    this.claudeSession(await this.overview(), target)
    const path = '/outbox/claude-code/' + encodeURIComponent(target.id)
    if (action === 'pause') return this.write('PUT', path + '/paused', { paused: value })
    const item = path + '/' + encodeURIComponent(String(value))
    return action === 'retry' ? this.write('POST', item + '/resend') : this.write('DELETE', item)
  }
  async submitClaude(target: Selection, id: string, text: string, files: File[], owner?: unknown,
    options: { cwd?: string; notBefore?: number; title?: string; choice?: RuntimeChoice; permission?: string } = {}) {
    const view = await this.overview()
    if (view.viewer && view.viewer.id !== owner) throw new ServiceError(401, '当前账号和待发消息所属账号不同')
    const draft = target.draft
    const session = target.session && this.claudeSession(view, target.session)
    if (!session && draft?.ai !== 'claude-code') throw new ServiceError(400, '兼容入口仅支持 Claude Code')
    if (draft?.parent) this.claudeSession(view, draft.parent)
    const folder = draft && this.claudeFolder(view, draft.folder)
    if (draft && options.notBefore) throw new ServiceError(422, '请先创建会话，再定时发送')
    let attachments: object[] = []
    if (files.length) {
      const form = new FormData()
      for (const file of files) form.append('files', file, file.name)
      attachments = await this.write<object[]>('POST', '/chat/uploads?receipt=' + encodeURIComponent(id), form)
    }
    if (session) {
      await this.write('POST', '/outbox/claude-code/' + encodeURIComponent(session.id), {
        id, channel: 'chat', text, attachments, not_before: (options.notBefore ?? 0) / 1000,
        options: options.cwd ? { cwd: options.cwd } : {},
      })
      return { session, queued: true }
    }
    const defaults = folderRuntimeDefaults(folder, 'claude-code')
    const supplier = folder?.supplierDefaults?.['claude-code']
    const request = { request_id: id, prompt: text, attachments, cwd: options.cwd ?? folder?.cwd ?? '',
      permission_mode: options.permission ?? folder?.permissionDefaults?.['claude-code'],
      model: options.choice ? options.choice.model ?? '' : defaults.model,
      effort: options.choice ? options.choice.effort ?? '' : defaults.effort,
      resource: options.choice ? options.choice.supplier ?? '' : supplier && 'legacyResource' in supplier ? supplier.legacyResource : undefined,
      combination_session: draft!.id, ...(draft!.parent
        ? { child: { folder: draft!.folder, parent: draft!.parent } } : { folder: draft!.folder }) }
    for (let attempt = 0; attempt < 5; attempt++) {
      const run = await this.write<LegacyRun>('POST', '/chat/claude-code/runs', request)
      if (run.session_id && run.delivered) {
        const opened = this.claudeSession(await this.overview(), { ai: 'claude-code', id: run.session_id })
        if (options.title && opened.name !== options.title) {
          await this.write('POST', '/sessions/claude-code/' + encodeURIComponent(opened.id) + '/rename', { name: options.title })
          opened.name = options.title
        }
        return { session: opened, queued: true }
      }
      if (run.done || run.unavailable) throw new ServiceError(409, 'Claude Code 结束时未确认收到消息，请检查原运行记录')
      await delay(500)
    }
    throw new ServiceError(503, '等待 Claude Code 确认已收到首条消息')
  }
  private async get<T>(path: string, optional = false, byteLimit?: number, missingDetail?: string, signal?: AbortSignal): Promise<T | undefined> {
    const response = await this.request(path, signal)
    if (!response.ok) {
      if (missingDetail && response.status === 404 && response.body) {
        const detail = await boundedLegacyBody(response.body, 1024)
        try { if (JSON.parse(detail.toString('utf8'))?.detail === missingDetail) return }
        catch { /* An unrelated 404 is a read failure. */ }
      } else await response.body?.cancel().catch(() => {})
      if (optional && (response.status === 403 || response.status === 404)) return
      throw new ServiceError(response.status, '旧版灵网读取失败', {
        cause: new Error(`GET ${path.split('?')[0]} 返回 HTTP ${response.status}`),
      })
    }
    try {
      if (byteLimit && response.body) {
        const payload = await boundedLegacyBody(response.body, byteLimit)
        return JSON.parse(payload.toString('utf8')) as T
      }
      return await response.json() as T
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError(error instanceof SyntaxError ? 502 : 503,
        error instanceof SyntaxError ? '旧版迁移响应不是有效 JSON' : '旧版灵网响应中断',
        { cause: new Error(`GET ${path.split('?')[0]} ${error instanceof Error ? error.name : '读取失败'}`, { cause: error }) })
    }
  }
  async peerThreads() { return this.get<unknown>('/messages', false, 16 * 1024 * 1024) }
  async peerTaskExport() {
    const response = await this.request('/task-export', AbortSignal.timeout(30 * 60_000))
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return }
    if (!response.ok || !response.body || response.headers.get('Content-Type')?.split(';')[0] !== 'application/x-ndjson') {
      await response.body?.cancel().catch(() => {})
      throw new ServiceError(response.ok ? 502 : response.status, '旧版节点任务快照读取失败')
    }
    return response.body
  }
  async peerTaskSessions(limit: number) {
    return this.get<unknown>('/targets/self/sessions?' + new URLSearchParams({ limit: String(limit) }), false, 4 * 1024 * 1024)
  }
  async peerTaskSession(id: string) {
    return this.get<unknown>('/targets/self/sessions/' + encodeURIComponent(id), false, 32 * 1024 * 1024)
  }
  async combinationProfile() { return this.get<unknown>('/combos/profile', false, 4 * 1024 * 1024) }
  async combinationCatalog(ai: Harness) { return this.get<unknown>(`/chat/${ai}/channels`, false, 4 * 1024 * 1024) }
  async combinationCandidates(ai: Harness, model: string, session?: string) {
    return this.get<unknown>(`/chat/${ai}/combination?` + new URLSearchParams({ model, ...(session ? { session } : {}) }), false, 512 * 1024)
  }
  async migrationViewer() {
    const result = await this.get<{ viewer?: unknown }>('/sessions', false, 16 * 1024 * 1024)
    return result?.viewer
  }
  async migrationDocumentReferences(target: SessionRef) {
    return this.get<unknown>(`/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}/documents`, false, 4 * 1024 * 1024)
  }
  async migrationPersonalCards(target: SessionRef, kind: 'memos' | 'excerpts', message?: string) {
    const suffix = message === undefined ? '' : '/' + encodeURIComponent(message)
    return this.get<unknown>(`/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}/${kind}${suffix}`, false, 4 * 1024 * 1024)
  }
  async peerHistory(key: string, before?: number) {
    const query = new URLSearchParams({ limit: '500', ...(before === undefined ? {} : { before: String(before) }) })
    return this.get<unknown>('/messages/' + encodeURIComponent(key) + '?' + query, false, 128 * 1024 * 1024)
  }
  async peerAttachment(id: string) {
    const response = await this.request('/transfers/' + encodeURIComponent(id) + '/download', AbortSignal.timeout(30 * 60_000))
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new ServiceError(response.status, '旧版节点文件读取失败')
    }
    return response
  }
  async sidebarActivity(kind: ActivityKind): Promise<SidebarActivity> {
    const view = await this.get<LegacyOverview>(`/sessions?spans=${kind}`)
    return Object.fromEntries([...(view?.web ?? []), ...(view?.auto ?? []), ...(view?.terminal ?? [])]
      .filter(row => knownHarness(row.ai) && row.spans?.length)
      .map(row => [row.ai + '/' + row.id, row.spans!.filter(span => Array.isArray(span) && span.length === 2 &&
        Number.isSafeInteger(span[0]) && Number.isSafeInteger(span[1]) && span[0] > 0 && span[0] <= span[1])]))
  }

  async overview(): Promise<Overview> {
    if (this.pending) return this.pending
    this.pending = this.readOverview()
    try {
      const data = await this.pending
      this.catalog = data
      return data
    } finally { this.pending = undefined }
  }
  private webFolders(raw: LegacyOverview): Folder[] {
    const names = new Map((Array.isArray(raw.users) ? raw.users : []).filter(user => typeof user?.id === 'string' && typeof user.name === 'string')
      .map(user => [user.id, user.name]))
    return (raw.folders ?? []).map((folder, index) => {
      const preferredHarness = knownHarness(folder.settings?.harness) ? folder.settings.harness : undefined
      const harness = preferredHarness ?? 'codex'
      const runtimeDefaults: FolderRuntimeDefaultsByHarness = {}
      const supplierDefaults: NonNullable<Folder['supplierDefaults']> = {}
      const permissionDefaults: NonNullable<Folder['permissionDefaults']> = {}
      for (const [ai, config] of Object.entries(folder.settings?.configs ?? {}).sort(([left],[right]) => left.localeCompare(right))) {
        if (!knownHarness(ai)) continue
        if (typeof config?.resource === 'string') supplierDefaults[ai] = { legacyResource: config.resource }
        if (typeof config?.permission_mode === 'string' && config.permission_mode) permissionDefaults[ai] = config.permission_mode
        if (ai === harness) continue
        const model = typeof config?.model === 'string' ? config.model || undefined : undefined
        const effort = typeof config?.effort === 'string' ? config.effort || undefined : undefined
        if (model || effort) runtimeDefaults[ai] = { model, effort }
      }
      return { id: folder.id, name: folder.name, harness, color: colors[index % colors.length], writable: false,
        ...(typeof folder.owner === 'string' ? { owner: folder.owner, ownerName: names.get(folder.owner) } : {}),
        ...(folder.permission && folderRoles.includes(folder.permission) ? { permission: folder.permission } : {}),
        sort: legacySort(raw.folder_sorts?.[folder.id]), cwd: folder.default_cwd || undefined,
        model: folder.settings?.configs?.[harness]?.model || undefined, effort: folder.settings?.configs?.[harness]?.effort || undefined,
        preferredHarness, displayLimit: validFolderDisplayLimit(folder.settings?.limit) ? folder.settings.limit : undefined,
        runtimeDefaults: Object.keys(runtimeDefaults).length ? runtimeDefaults : undefined,
        supplierDefaults: Object.keys(supplierDefaults).length ? supplierDefaults : undefined,
        permissionDefaults: Object.keys(permissionDefaults).length ? permissionDefaults : undefined }
    })
  }

  async migrationWebFolders(): Promise<Folder[]> {
    const raw = await this.get<LegacyOverview>('/sessions')
    if (!raw || !Array.isArray(raw.folders)) throw new ServiceError(409, '旧版分组目录无法核实')
    return this.webFolders(raw)
  }

  private async readOverview(requireArchive = false, firstArchive?: ArchivePage, requireFullAccess = false): Promise<Overview> {
    const [raw, history] = await Promise.all([
      this.get<LegacyOverview>('/sessions'),
      firstArchive ?? this.archivePage(0, {}, requireArchive),
    ])
    if (!raw) throw new ServiceError(503, '旧版会话列表暂不可用')
    if (requireFullAccess && raw.viewer !== null &&
      (typeof raw.viewer?.id !== 'string' || !raw.viewer.id.trim() || raw.viewer.superuser !== true)) {
      throw new ServiceError(403, '全量目录封存要求旧版超管身份')
    }
    if (requireArchive && [...raw.web, ...raw.terminal, ...raw.auto].some(item => !knownHarness(item.ai))) {
      throw new ServiceError(409, '旧版会话目录含未识别的运行器')
    }
    const folders = this.webFolders(raw)
    const web: [LegacySession, string][] = raw.web.map(item => [item, item.folder || folders[0]?.id || 'unassigned'])
    if (!folders.length && web.some(([, id]) => id === 'unassigned')) {
      folders.push({ id: 'unassigned', name: '会话', writable: false, color: '#6e8099', harness: 'codex' })
    }
    const occupied = new Set(folders.map(folder => folder.id))
    const terminalRows = (source: 'terminal' | 'automatic', name: string, items: LegacySession[]): [LegacySession, string][] => {
      if (!items.length) return []
      let id: string = source
      for (let suffix = 1; occupied.has(id); suffix++) id = `legacy-${source}-${suffix}`
      occupied.add(id)
      folders.push({ id, name, writable: false, color: '#6e8099', harness: 'claude-code', source })
      return items.map(item => [item, id])
    }
    const terminal = terminalRows('terminal', raw.terminal_label || '终端', raw.terminal)
    const automatic = terminalRows('automatic', '自动', raw.auto)
    const sessions = new Map<string, Session>()
    for (const [raw, folder] of [...terminal, ...web, ...automatic]) {
      const row = sessionRow(raw, folder, false)
      if (row && !sessions.has(keyOf(row))) sessions.set(keyOf(row), row)
    }
    folders.push(archiveFolder)
    for (const row of history.sessions) if (!sessions.has(keyOf(row))) sessions.set(keyOf(row), row)
    const archiveCounts = raw.history_counts && Object.fromEntries(harnesses.flatMap(ai => {
      const total = raw.history_counts?.[ai]
      return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? [[ai, total]] : []
    }))
    const viewer = raw.viewer && typeof raw.viewer.id === 'string' && typeof raw.viewer.name === 'string' &&
      typeof raw.viewer.superuser === 'boolean' ? { id: raw.viewer.id, name: raw.viewer.name, superuser: raw.viewer.superuser } : undefined
    const overview: Overview = { folders, sessions: [...sessions.values()], mode: 'compatibility', viewer,
      nextArchiveOffset: history.nextOffset, archiveCounts }
    const seen = new Set<string>()
    const registrations = new Set<string>()
    for (const row of raw.web) {
      if (!knownHarness(row.ai)) continue
      const key = keyOf({ ai: row.ai, id: row.id })
      if (!seen.has(key) && unstartedRegistration(row)) registrations.add(key)
      seen.add(key)
    }
    this.registrations.set(overview, registrations)
    return overview
  }
  async archivePage(offset: number, query: ArchiveQuery = {}, required = false, limit = archiveLimit): Promise<ArchivePage> {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
    if (query.q?.trim()) params.set('q', query.q.trim())
    if (query.ais?.length) params.set('ai', query.ais.join(','))
    const page = await this.get<LegacyArchive>(`/sessions/history?${params}`, !required)
    if (required && (!Array.isArray(page?.items) || typeof page.has_more !== 'boolean' ||
      (page.has_more && !page.items.length) || page.items.some(item => !knownHarness(item.ai)))) {
      throw new ServiceError(409, '旧版归档目录页不完整或含未识别的运行器')
    }
    const sessions = (page?.items ?? []).flatMap(item => sessionRow(item, archiveFolder.id, true) ?? [])
    return { sessions, nextOffset: page?.has_more && page.items.length ? offset + page.items.length : null }
  }

  async migrationDirectory(requireFullAccess = false): Promise<Overview> {
    const first = await this.archivePage(0, {}, true, migrationArchiveLimit)
    const overview = await this.readOverview(true, first, requireFullAccess)
    const seen = new Set(overview.sessions.map(keyOf))
    const archived = new Set(first.sessions.map(keyOf))
    if (archived.size !== first.sessions.length) throw new ServiceError(409, '旧版归档目录首页含重复会话')
    for (let offset = overview.nextArchiveOffset; offset != null;) {
      const page = await this.archivePage(offset, {}, true, migrationArchiveLimit)
      if (new Set(page.sessions.map(keyOf)).size !== page.sessions.length) {
        throw new ServiceError(409, '旧版归档目录单页含重复会话')
      }
      for (const row of page.sessions) {
        const key = keyOf(row)
        if (archived.has(key)) throw new LegacyArchivePaginationMoved()
        archived.add(key)
        if (!seen.has(key)) overview.sessions.push(row)
        seen.add(key)
      }
      offset = page.nextOffset
    }
    overview.nextArchiveOffset = null
    return overview
  }

  async migrationActivity() {
    const groups = await Promise.all(harnesses.map(async ai => {
      const rows = await this.get<unknown[]>(`/chat/${ai}/runs`, false, 16 * 1024 * 1024, `本机没有这个 AI：${ai}`)
      const sessions: SessionRef[] = []
      let unassigned = false
      if (rows === undefined) return { ai, sessions, unassigned }
      if (!Array.isArray(rows)) throw new ServiceError(409, '旧版活动会话列表无效')
      for (const value of rows) {
        const run = value as { ai?: unknown; session_id?: unknown; done?: unknown } | null
        if (run?.ai !== ai || run.done !== false ||
          (run.session_id !== null && (typeof run.session_id !== 'string' || !/^[\w-]{1,100}$/.test(run.session_id)))) {
          throw new ServiceError(409, '旧版活动会话地址无效')
        }
        if (run.session_id === null) unassigned = true
        else sessions.push({ ai, id: run.session_id })
      }
      return { ai, sessions, unassigned }
    }))
    return { sessions: groups.flatMap(group => group.sessions), unassignedRuntimes: groups.filter(group => group.unassigned).map(group => group.ai) }
  }

  async migrationOverview(targets: readonly SessionRef[]): Promise<Overview> {
    const overview = await this.overview()
    const missing = new Set(targets.map(keyOf))
    const sessions = [...overview.sessions]
    for (const row of sessions) missing.delete(keyOf(row))
    for (let offset = overview.nextArchiveOffset; missing.size && offset != null;) {
      const page = await this.archivePage(offset)
      for (const row of page.sessions) if (missing.delete(keyOf(row))) sessions.push(row)
      if (page.nextOffset != null && page.nextOffset <= offset) {
        throw new ServiceError(409, '旧版历史目录游标未前进')
      }
      offset = page.nextOffset
    }
    if (missing.size) throw new ServiceError(404, '部分旧版会话不可读取')
    const selection = { ...overview, sessions }
    const evidence = this.registrations.get(overview)
    if (evidence) this.registrations.set(selection, evidence)
    return selection
  }
  private async archivedSession(target: SessionRef) {
    const params = new URLSearchParams({ q: target.id, ai: target.ai, limit: '60' })
    const page = await this.get<LegacyArchive>(`/sessions/history?${params}`, true)
    const found = page?.items.find(item => item.ai === target.ai && item.id === target.id)
    return found ? sessionRow(found, archiveFolder.id, true) : undefined
  }
  private async visibleSession(target: SessionRef, catalog?: Overview) {
    const key = keyOf(target)
    const session = (catalog ?? this.catalog ?? await this.overview()).sessions.find(item => keyOf(item) === key)
      ?? await this.archivedSession(target)
    if (!session) throw new ServiceError(404, '旧版会话不可读取')
    return session
  }
  async conversation(target: SessionRef): Promise<Conversation<number>> {
    const session = await this.visibleSession(target)
    const path = `/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}`
    const nativeClaude = this.writableClaude && target.ai === 'claude-code'
    const [page, queued, memos, excerpts, configured] = await Promise.all([
      this.get<LegacyPage>(path + '/messages?limit=35'),
      this.get<LegacyQueue>(`/outbox/${target.ai}/${encodeURIComponent(target.id)}`, true),
      this.get<LegacyMemo[]>(path + '/memos', true),
      this.get<LegacyExcerpt[]>(path + '/excerpts', true),
      nativeClaude ? this.get<{ settings: Record<string, string> }>(path + '/settings', true) : undefined,
    ])
    if (!page) throw new ServiceError(404, '旧版会话正文暂不可用')
    const queue: QueueItem[] = (queued?.items ?? []).filter(item => item.state !== 'sent').map(item => ({
      id: item.id, text: item.text, createdAt: millis(item.created_at), error: item.error,
      notBefore: item.not_before ? millis(item.not_before) : undefined,
      state: item.state === 'sending' ? 'running' : item.state === 'failed' || item.state === 'uncertain' ? item.state : 'pending',
    }))
    const live = this.follow(target, page.active_run && !page.active_run.done ? page.active_run.run_id : undefined)
    const settings = configured?.settings
    const liveTurn = live ? { ...live.turn } : null
    if (liveTurn && nativeClaude) {
      const requests = page.active_run?.pending_permissions ?? []
      liveTurn.approvals = requests.map(request => ({ id: request.request_id, tool: request.tool_name,
        input: JSON.stringify(request.input, null, 2) }))
    }
    const historyAgents = new AgentLedger()
    for (const item of page.items) historyAgents.ingest(item, target.ai === 'claude-code')
    const currentAgents = live?.agents.read(true) ?? []
    const activeIds = new Set(currentAgents.map(agent => agent.id))
    const history = this.messagePage(target, page, session.updatedAt)
    if (nativeClaude && liveTurn && page.active_run?.prompt) {
      history.messages.push({ id: liveTurn.id + '-prompt', role: 'user', text: page.active_run.prompt,
        createdAt: millis(page.active_run.started_at ?? 0) || session.updatedAt })
    }
    return { session: settings ? { ...session, model: settings.model || undefined, supplier: settings.resource || undefined,
      effort: settings.effort || undefined, legacyPermissionMode: settings.permission_mode || undefined } : session,
      ...history, queue, queuePaused: queued?.manual_paused,
      turn: liveTurn,
      agents: [...currentAgents, ...historyAgents.read(false).filter(agent => !activeIds.has(agent.id))],
      memos: (memos ?? []).map((item): Memo => ({ id: item.id, text: item.text, updatedAt: millis(item.updated_at) })),
      excerpts: (excerpts ?? []).map(item => ({ ...legacyExcerpt(item), summaryOnly: true })),
    }
  }
  async controlClaude(target: SessionRef, decision?: { run: string; id: string; allow: boolean }) {
    this.claudeSession(await this.overview(), target)
    const run = (await this.get<LegacyRun[]>('/chat/claude-code/runs'))?.find(row => row.session_id === target.id && !row.done)
    if (!run || (decision && decision.run !== run.run_id)) throw new ServiceError(409, '这轮 Claude Code 已结束或切换')
    const path = '/chat/claude-code/runs/' + encodeURIComponent(run.run_id)
    return decision ? this.write('POST', path + '/permissions/' + encodeURIComponent(decision.id), { allow: decision.allow })
      : this.write('POST', path + '/interrupt')
  }
  async excerpt(target: SessionRef, message: string): Promise<Excerpt> {
    const path = `/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}/excerpts/${encodeURIComponent(message)}`
    const result = await this.get<LegacyExcerpt>(path, false, 512 * 1024)
    if (!result || result.message_id !== message) throw new ServiceError(502, '旧版摘录正文与请求不符')
    return legacyExcerpt(result)
  }
  close() {
    clearInterval(this.timer)
    for (const activity of this.activities.values()) activity.controller.abort()
    this.activities.clear()
  }
  private follow(target: SessionRef, runId: string | undefined) {
    const key = keyOf(target)
    let activity = this.activities.get(key)
    if (activity && activity.id !== runId) {
      activity.controller.abort()
      this.activities.delete(key)
      activity = undefined
    }
    if (!runId) return undefined
    if (!activity) {
      if (this.activities.size >= 8) {
        const [oldKey, old] = [...this.activities].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]!
        old.controller.abort()
        this.activities.delete(oldKey)
      }
      activity = new LegacyActivity(runId)
      this.activities.set(key, activity)
      this.timer ??= setInterval(() => {
        for (const [id, item] of this.activities) if (Date.now() - item.lastUsed > 60000) {
          item.controller.abort()
          this.activities.delete(id)
        }
      }, 15000).unref()
    }
    activity.lastUsed = Date.now()
    if (activity.reconnectAt <= Date.now()) {
      activity.reconnectAt = Infinity
      const url = new URL(`/api/lingnet/admin/chat/${target.ai}/runs/${encodeURIComponent(runId)}/events`, this.base)
      void activity.follow(target, url, { Authorization: 'Bearer ' + this.token })
    }
    return activity
  }
  async history(target: SessionRef, before: number): Promise<HistoryPage> {
    const id = encodeURIComponent(target.id)
    const page = await this.get<LegacyPage>(`/chat/${target.ai}/sessions/${id}/messages?limit=35&before=${before}`)
    if (!page) throw new ServiceError(404, '旧版会话正文暂不可用')
    return this.messagePage(target, page, 0, before)
  }
  async migrationFolderAcl(folder: string): Promise<LegacyFolderAcl> {
    const value = await this.get<{
      id: string; owner: string; permissions: FolderGrants; configured?: boolean; default_audience?: 'codeyun'
    }>(
      `/sessions/folders/${encodeURIComponent(folder)}/permissions`, false, 1024 * 1024)
    if (value?.id !== folder || typeof value.owner !== 'string' || value.owner.length > 160 ||
      (value.configured !== undefined && typeof value.configured !== 'boolean') ||
      (value.default_audience !== undefined && (value.configured !== false || value.default_audience !== 'codeyun'))) {
      throw new ServiceError(409, '旧版分组权限响应无效')
    }
    const seen = new Set<string>()
    const grants = { manage: [], edit: [], read: [] } as FolderGrants
    for (const role of folderRoles) {
      const accounts = value.permissions?.[role]
      if (!Array.isArray(accounts) || accounts.length > 1000) throw new ServiceError(409, '旧版分组权限响应无效')
      for (const id of accounts) {
        if (typeof id !== 'string' || !id.trim() || id.length > 160 || seen.has(id)) {
          throw new ServiceError(409, '旧版分组权限包含重复或无效账号')
        }
        seen.add(id)
      }
      grants[role] = [...accounts]
    }
    if (value.configured === false && folderRoles.some(role => grants[role].length)) {
      throw new ServiceError(409, '旧版默认权限分组的协作名单不应有成员')
    }
    return { owner: value.owner, grants, ...(value.configured !== undefined ? { configured: value.configured } : {}),
      ...(value.default_audience ? { defaultAudience: value.default_audience } : {}) }
  }
  async migrationFeedbackCategories(): Promise<FeedbackCategory[]> {
    const rows = await this.get<Record<string, unknown>[]>('/feedback/categories', false, 4 * 1024 * 1024)
    if (!Array.isArray(rows)) throw new ServiceError(409, '旧版反馈类别目录无效')
    const keys = new Set<string>(), labels = new Set<string>()
    return rows.map(row => {
      const { key, label, description, archived, sort, created_at, updated_at } = row ?? {}
      if (typeof key !== 'string' || !/^[\w-]{1,120}$/.test(key) || keys.has(key) ||
        typeof label !== 'string' || !label.trim() || [...label].length > 40 || labels.has(label) ||
        typeof description !== 'string' || typeof archived !== 'boolean' || typeof sort !== 'number' || !Number.isSafeInteger(sort) ||
        typeof created_at !== 'number' || typeof updated_at !== 'number' ||
        ![created_at, updated_at].every(value => Number.isFinite(value) && value >= 0 && millis(value) <= 8.64e15)) {
        throw new ServiceError(409, '旧版反馈类别目录含无效或重复记录')
      }
      keys.add(key)
      labels.add(label)
      return { key, label, description, archived, rank: sort, createdAt: Math.round(millis(created_at)), updatedAt: Math.round(millis(updated_at)) }
    })
  }
  async migrationComments(target: SessionRef) {
    const filters = new URLSearchParams({ ai: target.ai, session_id: target.id })
    const index = await this.get<{ total: number }>('/feedback?' + filters + '&limit=1', false, 2 * 1024 * 1024)
    if (typeof index?.total !== 'number' || !Number.isSafeInteger(index.total) || index.total < 0) {
      throw new ServiceError(409, '旧版评论索引的计数无效')
    }
    const response = await this.request('/feedback/export?' + filters)
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (!response.ok || !response.body || type !== 'application/x-ndjson') {
      await response.body?.cancel().catch(() => {})
      throw new ServiceError(response.ok ? 502 : response.status, '旧版评论导出读取失败')
    }
    const payload = await boundedLegacyBody(response.body, 16 * 1024 * 1024)
    let lines: string[]
    try { lines = new TextDecoder('utf-8', { fatal: true }).decode(payload).split('\n') }
    catch { throw new ServiceError(502, '旧版评论导出编码无效') }
    const checks = new Map<string, string>()
    const comments: LegacyComment[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) }
      catch { throw new ServiceError(502, '旧版评论导出不是有效 NDJSON') }
      const createdAt = Number.isFinite(row?.created_at) ? Math.round(row.created_at * 1000) : NaN
      const updatedAt = Number.isFinite(row?.updated_at) ? Math.round(row.updated_at * 1000) : NaN
      if (row?.ai !== target.ai || row.session_id !== target.id ||
        typeof row.id !== 'string' || !/^[a-f\d]{32}$/.test(row.id) || checks.has(row.id) ||
        typeof row.message_id !== 'string' || !row.message_id || row.message_id.length > 125 ||
        !['user', 'assistant'].includes(row.role) || typeof row.remark !== 'string' || [...row.remark].length > 10000 ||
        typeof row.tag !== 'string' || [...row.tag].length > 40 ||
        !Number.isSafeInteger(createdAt) || row.created_at < 0 || createdAt > 8.64e15 ||
        !Number.isSafeInteger(updatedAt) || row.updated_at < 0 || updatedAt > 8.64e15 ||
        !['', 'dislike', 'issue'].includes(row.comment_type) || !['', 'general', 'personal'].includes(row.feedback_scope)) {
        throw new ServiceError(409, '旧版评论导出包含越界、重复或无效记录')
      }
      checks.set(row.id, createHash('sha256').update(line).digest('hex'))
      const details = feedbackDetails({ rating: row.rating ?? '', kind: row.comment_type, scope: row.feedback_scope,
        categories: row.categories ?? [], comment: row.comment ?? '', expected: row.expected ?? '', derived: row.derived ?? [] })
      if (!details || (details.kind && row.role !== (details.kind === 'dislike' ? 'assistant' : 'user'))) {
        throw new ServiceError(409, '旧版评论无法核实反馈字段或角色')
      }
      if (Array.isArray(row.category_labels) && row.category_labels.length === details.categories.length &&
        row.category_labels.every((label: unknown) => typeof label === 'string' && label.length <= 120)) {
        details.categoryLabels = Object.fromEntries(details.categories.map((key, index) => [key, row.category_labels[index] || key]))
      }
      if (row.remark.trim() || hasFeedback(details)) {
        const snapshot = parseFeedbackSnapshot(row.snapshot, row.role)
        if (row.snapshot && Object.keys(row.snapshot).length && !snapshot) {
          throw new ServiceError(409, '旧版评论的上下文与原消息角色不符或格式无效')
        }
        if (row.author !== undefined && (typeof row.author !== 'string' || [...row.author].length > 250 ||
          /[\u0000-\u001f\u007f]/.test(row.author))) throw new ServiceError(409, '旧版评论作者字段无效')
        comments.push({ id: row.id, message: row.message_id, role: row.role, remark: row.remark,
          ...(row.author ? { author: row.author } : {}),
          tag: row.tag || defaultFeedbackTag(row.remark, details), createdAt, updatedAt, feedback: hasFeedback(details) ? details : undefined,
          snapshot })
      }
    }
    if (checks.size !== index.total) throw new ServiceError(409, '旧版评论导出条数与索引不符')
    // The source sorts by update time, so equal timestamps can appear in a different order.
    const sha256 = createHash('sha256').update(JSON.stringify([...checks].sort())).digest('hex')
    return { comments, bytes: payload.length, evidence: { records: checks.size, comments: comments.length, sha256 } }
  }
  async migrationFavorites(target: SessionRef) {
    const filters = new URLSearchParams({ ai: target.ai, session_id: target.id, detail: 'true', limit: '500' })
    const seen = new Set<string>()
    const favorites: LegacyFavorite[] = []
    function add(message: string, createdAt: number | null, role?: ChatMessage['role']) {
      if (typeof message !== 'string' || !message || message.length > 125 || seen.has(message)) {
        throw new ServiceError(409, '旧版收藏包含重复或无效消息标识')
      }
      seen.add(message)
      favorites.push({ message, role, createdAt })
    }
    for (let offset = 0;; offset += 500) {
      const page = await this.get<string[] | LegacyFavoritePage>('/favorites?' + filters + '&offset=' + offset, false, 16 * 1024 * 1024)
      if (Array.isArray(page) && offset === 0 && page.length <= 100_000) {
        for (const message of page) add(message, null)
        break
      }
      if (!page || Array.isArray(page) || page.ai !== target.ai || page.session_id !== target.id || !Array.isArray(page.items) ||
        page.items.length > 500 || (page.next_offset !== null && (page.items.length !== 500 || page.next_offset !== offset + 500))) {
        throw new ServiceError(409, '旧版收藏导出范围或分页无效')
      }
      for (const row of page.items) {
        const ms = Number.isFinite(row?.created_at) ? Math.round(row.created_at * 1000) : NaN
        if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8.64e15 || !['user', 'assistant'].includes(row.role)) {
          throw new ServiceError(409, '旧版收藏时间或角色无效')
        }
        add(row.message_id, ms, row.role)
      }
      if (page.next_offset === null) break
      if (offset >= 99_500) throw new ServiceError(413, '旧版收藏导出超出记录上限')
    }
    favorites.sort((left, right) => left.message < right.message ? -1 : 1)
    const payload = JSON.stringify(favorites)
    return { favorites, bytes: Buffer.byteLength(payload), evidence: { records: favorites.length,
      undated: favorites.filter(item => item.createdAt === null).length, sha256: createHash('sha256').update(payload).digest('hex') } }
  }

  async migrationReceipts(target: SessionRef, maximum: number) {
    const receipts: LegacyReceipt[] = []
    let bytes = 2
    for (const source of ['outbox', 'chat'] as const) {
      let after = ''
      for (;;) {
        const params = new URLSearchParams({ source, after, limit: '500' })
        const url = `/outbox/${target.ai}/${encodeURIComponent(target.id)}/migration-receipts?${params}`
        const page = await this.get<{ ai: string; session_id: string; source: string; items: Record<string, unknown>[]; next_after: string | null }>(
          url, false, 1024 * 1024)
        if (page?.ai !== target.ai || page.session_id !== target.id || page.source !== source ||
          !Array.isArray(page.items) || page.items.length > 500) throw new ServiceError(409, '旧版投递回执范围或分页无效')
        for (const row of page.items) {
          const receipt = readLegacyReceipt(source, row, after)
          after = receipt.id
          bytes += Buffer.byteLength(JSON.stringify(receipt)) + Number(receipts.length > 0)
          if (bytes > maximum) throw new ServiceError(413, '单会话迁移超出容量上限')
          receipts.push(receipt)
        }
        if (page.next_after === null) break
        if (page.next_after !== after || page.items.length !== 500) throw new ServiceError(409, '旧版投递回执游标无效')
      }
    }
    return receipts
  }
  async migrationNodeId() {
    const result = await this.get<{ config?: { node_id?: unknown } }>('/node', false, 1024 * 1024)
    const node = result?.config?.node_id
    if (typeof node !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(node)) {
      throw new ServiceError(409, '旧版在线节点身份无效')
    }
    return node
  }

  async requireMigrationMirror(node: string, copyId?: string): Promise<LegacyFolderAcl | null> {
    const mirror = await this.get<{ format?: unknown; node_id?: unknown; dispatch?: unknown; source_mode?: unknown; copy_id?: unknown;
      archive_audience?: unknown }>(
      '/migration-mirror', true, 4096)
    if (mirror?.format !== 'lingnet-migration-mirror-v1' || mirror.node_id !== node || mirror.dispatch !== false) {
      throw new ServiceError(409, '停写镜像身份或禁止派发标识与封存不符')
    }
    if (mirror.source_mode !== 'stopped-copy') throw new ServiceError(409, '在线预演镜像不能用于停写验封')
    if (!copyId || !/^[a-f0-9]{32}$/.test(copyId) || mirror.copy_id !== copyId) {
      throw new ServiceError(409, '停写镜像与投递快照必须来自同一份迁移副本')
    }
    if (mirror.archive_audience === undefined) return null
    if (mirror.archive_audience !== 'codeyun') throw new ServiceError(409, '停写镜像的历史访问范围无效')
    // The original CodeYun host admits ungrouped history through the host feature. The
    // repository exposes this source folder as read-only, independent of web folder grants.
    return { owner: '', grants: { manage: [], edit: [], read: [] }, configured: false, defaultAudience: 'codeyun' }
  }

  async migrationGoal(target: SessionRef) {
    if (target.ai !== 'codex') throw new ServiceError(409, '旧版目标只支持 Codex 会话')
    return this.get<unknown>(`/chat/codex/sessions/${encodeURIComponent(target.id)}/goal`, false, 512 * 1024)
  }

  async migrationTriggers() {
    return this.get<unknown>('/session-triggers', false, 4 * 1024 * 1024)
  }
  async verifyUnstartedRegistrations(targets: readonly SessionRef[], catalog: Overview) {
    if (!targets.length) return
    const evidence = this.registrations.get(catalog)
    const raw = evidence ? undefined : await this.get<LegacyOverview>('/sessions', false, 16 * 1024 * 1024)
    for (const target of targets) {
      const registered = evidence ? evidence.has(keyOf(target))
        : unstartedRegistration(raw?.web.find(item => item.ai === target.ai && item.id === target.id))
      if (!registered) throw new ServiceError(409, '旧版目录条目缺少可核实的历史或未启动登记证据', {
        cause: new Error(keyOf(target)),
      })
    }
  }
  async migrationHistory(target: SessionRef, captured?: Overview, includeOutbox = false, durable?: LegacyDeliveryRow,
    sourceStopped = false, fullToolOutputs = false, options?: { allowUnsettledOutbox?: boolean }) {
    const catalog = captured ?? await this.overview()
    const session = await this.visibleSession(target, catalog)
    const folder = catalog.folders.find(item => item.id === session.folder)
    const suffix = `${target.ai}/${encodeURIComponent(target.id)}`
    const sessionPath = `/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}`
    const settings = async () => {
      const value = await this.get<{ settings: Record<string, unknown> }>(
        `${sessionPath}/settings`, true, 64 * 1024)
      if (value !== undefined && (!value?.settings || typeof value.settings !== 'object' || Array.isArray(value.settings))) {
        throw new ServiceError(409, '旧版会话设置格式无效')
      }
      for (const key of ['model', 'effort', 'resource'] as const) {
        const field = value?.settings[key]
        if (field !== undefined && (typeof field !== 'string' || field.length > 256)) {
          throw new ServiceError(409, '旧版会话设置格式无效')
        }
      }
      return { model: value?.settings.model as string || undefined, effort: value?.settings.effort as string || undefined,
        resource: value?.settings.resource as string || undefined, permission: readPermissionMode(value?.settings.permission_mode),
        exported: value !== undefined }
    }
    const head = async () => {
      const queue = await this.get<LegacyQueue>(`/outbox/${suffix}` + (includeOutbox ? '?migration=true' : ''), false, 4 * 1024 * 1024)
      if (!Array.isArray(queue?.items) || queue.items.some(item => !item || typeof item.state !== 'string')) {
        throw new ServiceError(409, '旧版发件箱格式无效')
      }
      if (!includeOutbox && !options?.allowUnsettledOutbox && (queue.items.some(item => item.state !== 'sent')
        || queue.failed_turn || queue.auto_recovery || (queue.turn_status && queue.turn_status !== 'completed'))) {
        throw new ServiceError(409, '旧会话存在待投递或未完成任务，不能制作只读历史候选')
      }
      return queue
    }
    const readPage = async (cursor: number | undefined, limit: LegacyHistoryPageLimit, signal?: AbortSignal) =>
      this.get<LegacyPage>(`${sessionPath}/messages?limit=${limit}` + (cursor === undefined ? '' : `&before=${cursor}`), false,
        historyPageBytes, cursor === undefined && unstartedCandidate ? '会话不存在' : undefined, signal)
    const readWithRetry = async (cursor: number | undefined, limit: LegacyHistoryPageLimit) =>
      readPage(cursor, limit).catch(async (error: unknown) => {
        if (!(error instanceof ServiceError) || error.status !== 503) throw error
        // Retry this read once. A fresh response still has to match the migration seal.
        try { return await readPage(cursor, limit, AbortSignal.timeout(60_000)) }
        catch (retryError) {
          if (!(retryError instanceof ServiceError)) throw retryError
          throw new ServiceError(retryError.status, retryError.message, {
            cause: new Error(`${keyOf(target)} 游标 ${cursor ?? '最新页'}，重读失败：${retryError.cause instanceof Error ? retryError.cause.message : retryError.message}`),
          })
        }
      })
    const checkedPage = (page: LegacyPage | undefined, cursor?: number) => {
      const total = page?.total
      if (!Array.isArray(page?.items) || typeof total !== 'number' || !Number.isSafeInteger(total)
        || !Number.isSafeInteger(page.start) || page.start < 0 || page.active_run
        || page.items.some(item => !item || typeof item.kind !== 'string')) {
        throw new ServiceError(409, '旧版历史未稳定或分页契约无效')
      }
      const stride = 1_000_000_000
      const source = Math.floor(page.start / stride)
      const expectedSource = cursor === undefined ? Math.floor(total / stride) : Math.floor((cursor - 1) / stride)
      const end = (cursor !== undefined && cursor % stride !== 0) ? cursor : total
      if (source !== expectedSource || Math.floor(total / stride) !== source || page.start + page.items.length !== end || end > total
        || (cursor !== undefined && page.start >= cursor)) {
        throw new ServiceError(409, '旧版历史分页有缺口或游标未前进')
      }
      return { ...page, total }
    }
    const pageAt = async (cursor: number | undefined, observed: Overview, sealedLimit?: LegacyHistoryPageLimit) => {
      let limit = sealedLimit ?? this.historyPageLimit
      const page = await readWithRetry(cursor, limit).catch((error: unknown) => {
        if (sealedLimit !== undefined || limit === legacyHistoryPageLimit ||
            !(error instanceof ServiceError) || error.status !== 413) throw error
        limit = legacyHistoryPageLimit
        return readWithRetry(cursor, limit)
      })
      if (!page && cursor === undefined && unstartedCandidate) {
        await this.verifyUnstartedRegistrations([target], observed)
        if ((durable?.receipts ?? await this.migrationReceipts(target, 64 * 1024)).length) {
          throw new ServiceError(409, '旧版缺少历史的会话已有投递回执')
        }
        return { page: { items: [], start: 0, total: 0, unstarted: true }, limit }
      }
      return { page: checkedPage(page, cursor), limit }
    }
    const openHistoryPages = async () => {
      const streamPath = `${sessionPath}/migration-history?limit=${this.historyPageLimit}`
      const response = await this.request(streamPath + (fullToolOutputs ? '&tool_outputs=true' : ''), AbortSignal.timeout(120_000))
      if (response.status === 404) {
        // Older sources and registered-but-unstarted sessions still use the original page contract.
        await response.body?.cancel().catch(() => {})
        return
      }
      if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson') {
        await response.body?.cancel().catch(() => {})
        throw new ServiceError(response.ok ? 502 : response.status, '旧版迁移历史读取失败')
      }
      const stream = response.body
      const expectedLimit = this.historyPageLimit
      return (async function* () {
        let cursor: number | undefined
        let outputs = new Map<number, LegacyToolBody>()
        let outputBytes = 0
        try {
          const envelopeBytes = Buffer.byteLength('{"limit":2000,"page":,"toolOutputs":true}')
          for await (const raw of taskExportRows(stream, '旧版迁移历史', fullToolOutputs ? 32 * 1024 * 1024 : historyPageBytes + envelopeBytes)) {
            const row = raw as { page?: LegacyPage; limit?: LegacyHistoryPageLimit; toolOutputs?: boolean; prefixToolSha256?: unknown;
              toolOutput?: { index?: unknown; content?: unknown } } | null
            if (row?.toolOutput) {
              const { index, content } = row.toolOutput
              if (!fullToolOutputs || cursor === 0 || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
                typeof content !== 'string' || outputs.has(index)) throw new ServiceError(409, '旧版工具结果导出格式无效')
              const body = toolBody(content)
              outputBytes += body.gzip.byteLength
              if (outputBytes > 100 * 1024 * 1024 || outputs.size >= 100_000) throw new ServiceError(413, '旧版工具结果超出容量上限')
              outputs.set(index, body)
              continue
            }
            if (cursor === 0 || (row?.limit !== legacyHistoryPageLimit && row?.limit !== expectedLimit)) {
              throw new ServiceError(409, '旧版迁移历史分页契约无效')
            }
            if (row.toolOutputs !== true && outputs.size) throw new ServiceError(409, '旧版工具结果缺少对应历史页')
            const page = checkedPage(row.page, cursor)
            const prefixToolSha256 = row.prefixToolSha256
            if (prefixToolSha256 !== undefined && (!fullToolOutputs || row.toolOutputs !== true || page.start !== 0 ||
                typeof prefixToolSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(prefixToolSha256))) {
              throw new ServiceError(409, '旧版工具历史摘要格式无效')
            }
            cursor = page.start
            yield { page, limit: row.limit, toolBodies: row.toolOutputs === true ? outputs : undefined, prefixToolSha256 }
            outputs = new Map()
            outputBytes = 0
          }
        } catch (error) {
          if (error instanceof ServiceError) throw error
          throw new ServiceError(502, '旧版迁移历史响应中断或格式无效', { cause: new Error(keyOf(target), { cause: error }) })
        }
        if (cursor !== 0) throw new ServiceError(409, '旧版迁移历史缺少末页')
      })()
    }
    const paginatedHistory = async function* () {
      let cursor: number | undefined
      for (;;) {
        const row = await pageAt(cursor, catalog)
        yield { ...row, toolBodies: undefined, prefixToolSha256: undefined }
        if (row.page.start === 0) return
        cursor = row.page.start
      }
    }
    const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
    const toolBodiesFor = async (page: LegacyPage, supplied?: Map<number, LegacyToolBody>) => {
      const bodies = new Map<number, LegacyToolBody>()
      if (!fullToolOutputs) return bodies
      let bytes = 0
      for (const [offset, item] of page.items.entries()) {
        if (item.kind !== 'tool_result' || item.truncated === undefined) continue
        const index = page.start + offset
        let body = supplied?.get(index)
        if (!supplied) {
          const full = await this.get<LegacyItem>(`${sessionPath}/items/${index}`, false, 32 * 1024 * 1024)
          if (full?.kind !== 'tool_result' || full.tool_use_id !== item.tool_use_id || full.id !== item.id ||
            typeof full.content !== 'string') throw new ServiceError(409, '旧版工具结果与历史条目不一致')
          body = toolBody(full.content)
        }
        if (!body || (item.index !== undefined && item.index !== index) || typeof item.content !== 'string' ||
          body.preview.length !== item.truncated || !body.preview.text.startsWith(item.content)) {
          throw new ServiceError(409, '旧版工具结果与历史摘录不一致')
        }
        bytes += body.gzip.byteLength
        if (bytes > 100 * 1024 * 1024) throw new ServiceError(413, '旧版工具结果超出容量上限')
        bodies.set(index, body)
      }
      if (supplied && bodies.size !== supplied.size) throw new ServiceError(409, '旧版工具结果包含未登记的历史条目')
      return bodies
    }
    const toolBodiesDigest = (bodies: Map<number, LegacyToolBody>) =>
      bodies.size ? fingerprint([...bodies].map(([index, body]) => [index, body.sha256])) : undefined
    const queue = await head()
    const selected = await settings()
    const delivery = durable ? verifyLiveDelivery(queue, durable.view) : queue
    const durablePermission = readPermissionMode((durable?.view.settings as Record<string, unknown> | undefined)?.permission_mode)
    if (selected.exported && durable && selected.permission !== durablePermission) {
      throw new ServiceError(409, '旧版会话权限与投递快照不一致')
    }
    const legacyPermissionMode = selected.permission ?? durablePermission
    const outbox = includeOutbox ? readLegacyOutbox(delivery, target, sourceStopped) : undefined
    const hasReceiptExport = includeOutbox && (delivery.migration === 2 || delivery.migration === 3)
    if (session.status !== 'idle') throw new ServiceError(409, '旧会话仍在运行')
    const unstartedCandidate = hasReceiptExport && folder && !folder.source && !session.archived && !session.cwd &&
      !delivery.items.length && !delivery.turn_status && !delivery.checkpoint && !delivery.failed_turn && !delivery.auto_recovery
    const checks: { cursor?: number; hash: string; limit: LegacyHistoryPageLimit; tools?: string }[] = []
    const batches: ChatMessage[][] = []
    const rawHistory = createHash('sha256')
    const omittedKinds = new Set<string>()
    const tools = new LegacyToolLedger()
    const agents = new LegacyAgentEvidence(target.ai === 'claude-code')
    const totals = new Map<number, number>()
    let unstarted = false
    let cursor: number | undefined
    let prefixToolSha256: string | undefined
    let records = 0
    let bytes = 0
    for await (const { page, limit, toolBodies: supplied, prefixToolSha256: toolProof } of (await openHistoryPages() ?? paginatedHistory())) {
      if ('unstarted' in page) unstarted = true
      const band = Math.floor(page.start / 1_000_000_000)
      const previousTotal = totals.get(band)
      if (previousTotal !== undefined && previousTotal !== page.total) {
        throw new ServiceError(409, '旧版历史记录数期间发生变化', {
          cause: new Error(`${keyOf(target)} 段 ${band} 游标 ${cursor} 总数从 ${previousTotal} 变为 ${page.total}`),
        })
      }
      totals.set(band, page.total)
      for (const item of page.items) {
        if (item.kind === 'image' && item.src && !/^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i.test(item.src)) {
          throw new ServiceError(409, '旧版包含无法验证的外部图片')
        }
        if (!['user', 'text', 'image'].includes(item.kind)) omittedKinds.add(item.kind)
      }
      const bodies = await toolBodiesFor(page, supplied)
      const mapped = this.messagePage(target, page, session.updatedAt, Infinity, tools, bodies)
      agents.addPage(page.items)
      records += page.items.length
      bytes += Buffer.byteLength(JSON.stringify(mapped.messages, (key, value) => key === 'activity' ? undefined : value))
      if (records > 100_000 || batches.length >= 200 || bytes + tools.bytes + agents.bytes > 100 * 1024 * 1024) {
        throw new ServiceError(413, '单会话迁移超出记录上限')
      }
      checks.push({ cursor, hash: fingerprint(page), limit, tools: toolBodiesDigest(bodies) })
      if (toolProof !== undefined) prefixToolSha256 = toolProof
      for (const item of page.items.toReversed()) {
        rawHistory.update(JSON.stringify([item.kind, item.mid ?? null, item.text ?? null]) + '\n')
      }
      batches.push(mapped.messages)
      cursor = page.start
    }
    return { session: { ...session, model: selected.model, effort: selected.effort,
      ...(legacyPermissionMode ? { legacyPermissionMode } : {}) }, resource: selected.resource,
      unstarted,
      settingsExported: selected.exported,
      transcriptSha256: fingerprint(checks.map(({ cursor, hash }) => ({ cursor, hash }))), rawHistorySha256: rawHistory.digest('hex'),
      toolOutputsSha256: checks.some(check => check.tools) ? fingerprint(checks.map(check => check.tools ?? null)) : undefined,
      prefixToolSha256: records ? prefixToolSha256 : undefined,
      fullToolOutputs: tools.fullOutputs,
      agents: agents.read(),
      folder, records, outbox, hasReceiptExport, omittedKinds: [...omittedKinds].sort(),
      messages: batches.reverse().flat(),
      verify: async (catalog?: Overview) => {
        const refreshed = catalog ?? await this.overview()
        if (fingerprint(await this.visibleSession(target, refreshed)) !== fingerprint(session)) {
          throw new ServiceError(409, '旧版会话目录在读取期间变化')
        }
        if (JSON.stringify(refreshed.folders.find(item => item.id === session.folder)) !== JSON.stringify(folder)) {
          throw new ServiceError(409, '旧版分组在读取期间变化')
        }
        if (fingerprint(await head()) !== fingerprint(queue)) throw new ServiceError(409, '旧版发件箱在读取期间变化')
        const confirmPage = async (page: LegacyPage, limit: LegacyHistoryPageLimit, check?: typeof checks[number],
          supplied?: Map<number, LegacyToolBody>) => {
          if (check?.limit !== limit || fingerprint(page) !== check.hash ||
              toolBodiesDigest(await toolBodiesFor(page, supplied)) !== check.tools) {
            throw new ServiceError(409, '旧版历史在迁移期间变化，请重新制作候选', {
              cause: new Error(`${keyOf(target)} 游标 ${check?.cursor ?? '最新页'}`),
            })
          }
        }
        const history = await openHistoryPages()
        let observedToolProof: string | undefined
        if (history) {
          let index = 0
          for await (const { page, limit, toolBodies, prefixToolSha256: toolProof } of history) {
            if (toolProof !== undefined) observedToolProof = toolProof
            await confirmPage(page, limit, checks[index++], toolBodies)
          }
          if (index !== checks.length) throw new ServiceError(409, '旧版历史在迁移期间变化，请重新制作候选')
        } else {
          for (const check of checks.toReversed()) {
            const { page, limit } = await pageAt(check.cursor, refreshed, check.limit)
            await confirmPage(page, limit, check)
          }
        }
        if (observedToolProof !== prefixToolSha256) throw new ServiceError(409, '旧版工具历史在迁移期间变化')
        if (fingerprint(await head()) !== fingerprint(queue)) throw new ServiceError(409, '旧版发件箱在读取期间变化')
        if (fingerprint(await settings()) !== fingerprint(selected)) throw new ServiceError(409, '旧版会话设置在读取期间变化')
      } }
  }
  async historicalFile(target: SessionRef, index: number, slot: number) {
    const item = await this.get<LegacyItem>(`/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}/items/${index}`)
    const file = item?.kind === 'user' && typeof item.text === 'string' ? splitFileNote(item.text).files[slot] : undefined
    if (!file) throw new ServiceError(404, '历史消息没有这个附件')
    return this.uploadedFile(file)
  }

  async uploadedFile(file: QueuedUpload) {
    const query = new URLSearchParams({ path: file.path })
    const response = await this.request(`/chat/uploads/file?${query}`, AbortSignal.timeout(60000))
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new ServiceError(response.status === 404 ? 404 : 502, '旧版附件不可用')
    }
    return { name: file.name, size: file.size, type: file.mediaType || response.headers.get('content-type')?.split(';', 1)[0], stream: response.body }
  }

  async image(target: SessionRef, index: number) {
    const path = `/chat/${target.ai}/sessions/${encodeURIComponent(target.id)}/items/${index}/image`
    const response = await this.request(path, AbortSignal.timeout(20000))
    const type = response.headers.get('content-type')?.split(';', 1)[0]
    if (!response.ok || !type || !/^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(type) || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new ServiceError(404, '原始图片不可用')
    }
    return { type, stream: response.body }
  }
  private messagePage(target: SessionRef, page: LegacyPage, fallbackTime: number, before = Infinity,
    tools = new LegacyToolLedger(), toolBodies?: Map<number, LegacyToolBody>): HistoryPage {
    const messages: ChatMessage[] = []
    let pendingImages: { path: string; index: number; time: number }[] = []
    function flushImages() {
      if (!pendingImages.length) return
      const first = pendingImages[0]!
      messages.push({ id: `image-${first.index}`, role: 'user', text: '', createdAt: first.time, images: pendingImages.map(file => file.path) })
      pendingImages = []
    }
    let previous = ''
    let prompt: ChatMessage | undefined
    const band = Math.floor(page.start / 1_000_000_000)
    for (const [index, item] of page.items.entries()) {
      const createdAt = millis(item.ts ?? fallbackTime)
      if (item.kind === 'image' && (!item.src || /^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i.test(item.src))) {
        const position = page.start + index
        const path = `/api/sessions/${target.ai}/${encodeURIComponent(target.id)}/images/${position}`
        const last = messages.at(-1)
        if ((previous === 'user' || previous === 'user-image') && last?.role === 'user') {
          last.images = [...(last.images ?? []), path]
          previous = 'user-image'
        } else {
          pendingImages.push({ path, index: position, time: createdAt })
          previous = 'image'
        }
        continue
      }
      previous = item.kind
      if (item.kind !== 'user' && item.kind !== 'text') {
        tools.ingest(item, band, prompt ?? messages.at(-1), toolBodies?.get(page.start + index))
        continue
      }
      if (item.kind === 'text') flushImages()
      if (!item.text && !pendingImages.length) continue
      const parsed = item.kind === 'user' ? splitFileNote(item.text ?? '') : { text: item.text ?? '', files: [] }
      const prefix = `/api/sessions/${target.ai}/${encodeURIComponent(target.id)}/files/${page.start + index}`
      messages.push({ id: item.mid ?? String(page.start + index), role: item.kind === 'user' ? 'user' : 'assistant',
        text: parsed.text, createdAt, model: item.model,
        legacyFiles: parsed.files.length ? parsed.files.map((file, slot) => ({ name: file.name, url: `${prefix}/${slot}` })) : undefined, images: pendingImages.length ? pendingImages.map(file => file.path) : undefined,
        usage: item.tokens || item.cost ? { input: item.tokens?.input, output: item.tokens?.output,
          cachedInput: item.tokens?.cached_input, cacheWriteInput: item.tokens?.cache_write_input,
          cacheWriteLongInput: item.tokens?.cache_write_long_input, scope: item.tokens?.scope, incomplete: item.tokens?.incomplete,
          usd: item.cost?.usd, estimatedCost: item.cost?.basis === 'api-standard' ? item.cost : undefined,
          priceUnavailable: item.cost === null ? true : undefined,
          costSource: item.cost?.basis === 'api-standard' ? 'legacy-estimate' : undefined } : undefined })
      if (item.kind === 'user') prompt = messages.at(-1)
      pendingImages = []
    }
    flushImages()
    return { messages, nextBefore: page.start > 0 && page.start < before ? page.start : null }
  }
}
