/** 灵网前端接口：宿主传入自己的 http 客户端（带登录态，baseURL 指向 /api），灵网只拼路径。 */
import { inject, type InjectionKey } from 'vue'

import { inlinePlaceholder } from './chat/inlineImages'

export interface HttpClient {
  get<T = unknown>(url: string, config?: { params?: Record<string, unknown> }): Promise<{ data: T }>
  post<T = unknown>(url: string, data?: unknown, config?: { timeout?: number }): Promise<{ data: T }>
  put<T = unknown>(url: string, data?: unknown, config?: { timeout?: number }): Promise<{ data: T }>
  delete<T = unknown>(url: string, config?: { timeout?: number }): Promise<{ data: T }>
}

export interface LingnetHostBinding {
  http: HttpClient
  /** SSE 用 fetch 直连，需要宿主给出请求头（含登录令牌）与 /api 的根路径。 */
  authHeaders: () => Record<string, string>
  apiRoot?: string
}

// ---------- 本节点与对端 ----------

/** 会话输入框可选的供应：取自 AI 搭配表，按家族列出这格配了它的模型；account 为 harness 自带登录（可选「默认」模型）。 */
export interface SessionChannel { resource: string; label: string; account: boolean; families: { family: string; models: string[] }[] }
export interface NodeConfig {
  node_id: string; token: string; enabled: boolean; display_name: string; public_url: string
  role: string; role_notes: string; device_role: string; local_context: string; responsibilities: string
  runtime: string; model: string; permission_mode: string; cwd: string; timeout_seconds: number; notify: boolean
  inbox_dir: string; share_files: boolean; remote_control: boolean
  /** Claude Code 会话中途 API 报错：同一会话自动「继续」几次，用完后新开会话接替（不限次数） */
  chat_retry_max: number
}
/** “复制本机配置”得到的 JSON：对方导入后即可联系本机。含令牌，只发给自己的设备。 */
export interface NodeExport { lingnet: number; node_id: string; name: string; host: string; url: string; token: string }
/** 独立服务模式的进程信息；嵌入宿主时为 null。 */
export interface ServiceInfo {
  mode: 'service'; pid: number; started_at: number; restart_pending: boolean; running_turns: number; running_chats: number
}
export interface NodeView {
  config: NodeConfig; endpoint: string; connection: string; service: ServiceInfo | null
  display_name: string; status: string; host: string
  platform: { id: string; os: string; release: string; arch: string; hostname: string }
  runtime: { id: string; label: string; available: boolean; executable: string; permission_modes: string[] }
  runtimes: { id: string; label: string }[]
  roles: { id: string; label: string; duty: string }[]
}
export interface Peer {
  id: string; name: string; url: string; token: string; notes: string; node_id: string; status: string
  error?: string; checked_at: number | null
  manifest: { display_name?: string; hostname?: string; device_role?: string; responsibilities?: string; configured_provider?: string; lingnet?: boolean; capabilities?: string[] }
}

// ---------- 消息与文件 ----------

/** 一台对端设备的对话；key 是对端节点 id（发消息、取文件都用它）。 */
export interface Conversation {
  key: string; peer_id: string | null; name: string; status: string; capabilities: string[]
  last_at: number | null; unread: number
}
export type MessageStatus = 'sending' | 'sent' | 'receiving' | 'received' | 'failed' | 'cancelled'
export interface DeviceMessage {
  id: string; peer_key: string; peer_name: string; direction: 'in' | 'out'; kind: 'text' | 'file'
  sender: { id?: string; display_name?: string }; text: string
  file_name: string; file_size: number; file_path: string; sha256: string; done_bytes: number
  status: MessageStatus; error: string; read_at: number | null; created_at: number; updated_at: number
}
export interface SpeedTest {
  rtt_ms: { min: number; avg: number }; streams: { download: number; upload: number }
  download_mbps: { single: number; parallel: number }; upload_mbps: { single: number; parallel: number }
}

// ---------- 本机对话 ----------

/** 各 AI 的权限模式取值不同（Claude Code：bypassPermissions 等；Codex：danger-full-access 等），以后端给出的为准。 */
export type PermissionMode = string

/** ts：消息时间（毫秒，历史记录读不到时缺省）；duration_ms：思考用时，从上一条消息算到思考结束。 */
/** mid：历史条目的消息 id（取自 AI 自己的会话记录，刷新、分页后不变），人工反馈按它关联；实时条目没有。 */
export type ChatItem = { ts?: number } & (
  | { kind: 'user'; text: string; mid?: string }
  | { kind: 'text'; text: string; mid?: string }
  | { kind: 'thinking'; text: string; duration_ms?: number }
  | { kind: 'image'; src: string; index?: number }
  | { kind: 'tool'; id: string; name: string; input: Record<string, unknown> }
  // truncated：列表只给了开头，值为全文字数，more 取全文（按 index 单取）
  | { kind: 'tool_result'; tool_use_id: string; content: string; is_error: boolean; truncated?: number; index?: number; more?: () => Promise<string> }
  // 一行说明（如后台任务通知），不算谁的发言
  | { kind: 'result'; text: string; error: boolean }
)

export interface PermissionRequest {
  type: 'permission'
  request_id: string
  tool_name: string
  tool_use_id?: string
  input: Record<string, unknown>
  title?: string | null
  description?: string | null
  blocked_path?: string | null
  decision_reason?: string | null
}

export type RunEvent = { seq: number; ts: number } & (
  | { type: 'session'; session_id: string; model?: string; permission_mode?: string }
  | { type: 'delta'; kind: 'text' | 'thinking'; text: string }
  | { type: 'items'; items: ChatItem[] }
  /** 发件箱开起这一轮时发的那条消息；steered：发件箱引导进这一轮的消息 */
  | { type: 'queued_prompt' | 'steered'; text: string; attachments: OutboxAttachment[]; outbox_id: string }
  | PermissionRequest
  | { type: 'permission_resolved'; request_id: string }
  | { type: 'result'; is_error: boolean; subtype: string; result?: string | null; duration_ms: number; num_turns: number; total_cost_usd?: number | null; tokens?: { input?: number; output?: number } }
  | { type: 'error'; message: string; notice?: boolean }
  /** 目标（/goal）的最新状态；goal 为 null 表示已清除。 */
  | { type: 'goal'; goal: Goal | null }
  /** 这一轮到目前为止输出的 tokens（运行中更新）。 */
  | { type: 'usage'; output_tokens: number }
  /** 「猜你下一句」：这一轮结束后 AI 预测的用户下一句话。 */
  | { type: 'suggestion'; text: string }
  // 中途 API 报错自动重试：delay 秒后在同一会话「继续」；gave_up：连续失败到上限，不再重试
  // handoff：重试用完仍失败，写交接文件、新开会话接替（from_session 是旧会话），随后的 session 事件给出新会话 id
  | { type: 'retry'; attempt: number; max: number; delay?: number; reason: string; gave_up?: boolean; handoff?: boolean; from_session?: string; handoffs?: number }
  /** 这一轮已出结果，进程只是在等收尾消息（如「猜你下一句」）：页面按结束处理，事件流继续收。 */
  | { type: 'settled'; session_id?: string | null }
  | { type: 'done'; session_id?: string | null }
)

/** 会话目标：status 为 active / paused / blocked / usage_limited / budget_limited / complete。 */
export interface Goal {
  objective: string; status: string; tokens_used?: number; token_budget?: number | null; time_used_seconds?: number
  rounds?: number; reason?: string
}

export interface ChatInfo {
  id: string; label: string; cwd: string; executable: string; available: boolean
  /** 会话按工作目录存放（Claude Code）：已有会话不能换目录。 */
  cwd_fixed?: boolean
  /** 权限模式 → 页面上的说明，顺序即下拉顺序。 */
  permission_modes: Record<string, string>; default_mode: string
  /** 可选模型；efforts 为该模型支持的思考强度，default_effort 为空表示交给 AI 自己决定。 */
  models: ChatModel[]; default_model: string
  /** 运行中可以追加消息，直接并入正在跑的这一轮 */
  steerable?: boolean
}
export interface ChatModel { id: string; label: string; efforts: string[]; default_effort: string }
export interface RunSummary {
  run_id: string; ai: string; session_id: string | null; done: boolean; prompt: string; permission_mode: PermissionMode
  pending_permissions: PermissionRequest[]; event_count: number
  /** 这一轮开始的时间（毫秒）。 */
  started_at?: number
}
/** 已上传到本节点的附件；图片直接交给 AI，其他文件在消息里给出本机路径。 */
export interface Attachment { path: string; name: string; size: number; media_type: string; kind: 'image' | 'file' }
/** 发件箱的一条（所有会话共用，见 lingnet/outbox.py）：pending 排队中、sending 正在发送、sent 已交给终端里的 CC 等会话记录出现、
 *  failed 未能发送（留在原位可改了重发）、uncertain 不确定进没进终端。附件里带 tag 的是终端正文里 [Image #n] 对应的图片。 */
export interface OutboxAttachment extends Partial<Attachment> { path: string; name: string; tag?: string }
export interface OutboxItem {
  id: string; ai: string; session_id: string; channel: 'terminal' | 'chat'; text: string; attachments: OutboxAttachment[]
  steer: boolean; state: 'pending' | 'sending' | 'sent' | 'failed' | 'uncertain'; error: string; created_at: number; updated_at: number; sent_at: number
  /** 排队时写在这条上的评论：发出去进了会话记录后自动存成那条提问的正式评论 */
  comments?: QueuedComment[]
}
export interface QueuedComment { id: string; remark: string; tag: string; created_at: number }
/** failed_turn：这一轮因 API 报错停下（终端会话看会话记录，网页会话看红灯），排队的等续流「继续」跑完再发；holding：灵网更新等着重启，本机对话排队的重启后再发。 */
/** AI 排程的状态：running 分析中；done 已照结果重排、并行的已另开会话；failed 失败（队列照旧） */
export interface QueuePlan {
  state: 'running' | 'done' | 'failed'; count?: number; started_at?: number; finished_at?: number; error?: string
  summary?: string; reasons?: Record<string, string>; parallel?: { ids: string[]; run_id: string; task: string; texts: string[] }[]
}
export interface OutboxView { items: OutboxItem[]; paused: boolean; failed_turn?: boolean; holding?: boolean; plan?: QueuePlan | null; autoplan?: boolean }
/** 改动发件箱后立刻派发一次：开起了新的一轮本机对话就带回 run，页面直接接上。 */
export interface OutboxResult { item?: OutboxItem; run: RunSummary | null }
export interface PermissionAnswer { allow: boolean; message?: string; interrupt?: boolean; updated_input?: Record<string, unknown> }

// ---------- 会话（网页 / 终端 / 自动 / 历史 四组互斥） ----------

/** device：「工程」条目，即和一台设备互发的消息与文件 */
/** 生命周期统计口径：回复（提问到这一轮结束）、模型输出 */
export type SpanKind = 'turn' | 'model'
export type SessionAi = 'claude-code' | 'codex' | 'device'
export interface BtwAnswer {
  answer: string; duration_ms: number
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }
}
export type SessionGroup = 'web' | 'terminal' | 'auto' | 'history'
export type SessionStatus = 'busy' | 'idle' | 'waiting' | 'shell' | 'closed'
export interface Session {
  ai: SessionAi; id: string; group: SessionGroup
  /** 显示名：灵网重命名 > CC 自定义标题/摘要/首句；Codex thread_name/首句 */
  name: string; cwd: string
  /** 毫秒 */
  updated_at: number; status: SessionStatus
  /** 会话创建时间（毫秒），不知道为 0 */
  created_at?: number
  /** 网页组正在跑的 SDK run */
  run_id: string | null
  /** 正在运行的代理数（主代理 + 子代理）和它们最近一分钟平均每秒输出的 tokens：会话栏转圈的弧段数和转速 */
  agents?: number; tokens_per_sec?: number
  /** 「工程」条目（设备间消息与文件）的未读数 */
  unread?: number
  /** 停下后最后一次回复在你上次看过它之后才结束：会话栏标蓝点「待阅读」 */
  unseen?: boolean
  /** 它接替的前几个会话 id（续流接替、换新，近的在前）：正看着的旧会话被接替时跟过去，草稿一起带上 */
  replaces?: string[]
  /** 停下时最近一轮因 API 报错中断（等「继续」）：会话栏标红点 */
  failed?: boolean
  /** 在工作的时段 [[开始毫秒, 结束毫秒], ...]（网页、终端、自动组；后端每分钟更新） */
  spans?: number[][]
  /** 终端、自动组的 CC 进程 */
  pid: number | null
  /** 终端组能往终端里打字 */
  control: boolean
  /** 网页组会话所在的自定义分组 id，空为默认「网页」组 */
  folder?: string
}
/** 网页组的自定义分组：界面上分开放，会话本身都是网页会话。 */
export interface WebFolder { id: string; name: string }
/** created：按创建顺序（可拖动）；updated：按更新时间倒序 */
export type FolderSort = 'created' | 'updated'
/** terminal_label 为空表示本机没有终端组；history_counts 为各 AI 的历史条目数。 */
export interface SessionsView {
  terminal_label: string; web: Session[]; folders?: WebFolder[]; terminal: Session[]; auto: Session[]
  /** 网页各分组的排序方式（键为分组 id，默认组为空串）；没有的按创建顺序 */
  folder_sorts?: Record<string, FolderSort>; history_counts: Record<string, number>
}

/** 按顺序粘贴进终端的一段：文字，或图片文件路径（Claude Code 转成 [Image #N]）。 */
export type TerminalPart = { text: string } | { path: string }
export type TerminalKey = 'enter' | 'esc' | 'tab' | 'shift-tab' | 'up' | 'down' | 'left' | 'right' | 'ctrl-c' | 'backspace'
  | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'

export interface CodeSyncView {
  available: boolean; running?: boolean; step?: string; error?: string; fetch_error?: string; fetched_at?: number
  changed?: number; ahead?: number; behind?: number; branch?: string; head?: string; merging?: boolean
  last?: { ok: boolean; at: number; seconds: number; notes?: string[]; effect?: string; step?: string; error?: string } | null
}

const ADMIN = '/lingnet/admin'

/** 本机 Claude Code / Codex 的一个 skill；开关写各自原生配置（skillOverrides / [[skills.config]]）。 */
export interface SkillItem {
  id: string; agent: 'claude' | 'codex'; source: 'user' | 'project' | 'plugin' | 'system'; source_label: string
  /** 来源说明：目录、插件名或项目路径 */
  owner: string; name: string; description: string; path: string
  /** 软链接时指向的真实目录 */
  link: string; enabled: boolean
  /** Claude Code 里设成 name-only / user-invocable-only 的原值 */
  override: string; editable: boolean
}
/** 记忆：Claude Code 的自动记忆（一条一个 .md）、Codex 的记忆文件，以及两边的常驻指令文件。 */
export interface MemoryItem {
  id: string; path: string; name: string; description: string
  /** user / feedback / project / reference */
  type: string
  /** toggle：能单独开关（Claude Code 的每条记忆）；enabled 为当前状态 */
  enabled: boolean; toggle: boolean; editable: boolean; slug?: string
}
export interface MemoryGroup { key: string; label: string; title?: string; count?: number; items: MemoryItem[] }
export interface MemorySwitch { agent: string; key: string; label: string; hint: string; enabled: boolean }
export interface MemoryView {
  agents: { key: 'claude' | 'codex'; label: string; switches: MemorySwitch[]; groups: MemoryGroup[] }[]
  types: Record<string, string>
}
export interface MemoryFile { text: string; mtime: number; editable: boolean }
export interface SkillFile { name: string; text: string; mtime: number; editable: boolean }

// ---------- 人工反馈 ----------

export type FeedbackAi = 'claude-code' | 'codex'
export type Rating = 'up' | 'down' | ''
export interface FeedbackCategory { key: string; label: string; description: string; archived: boolean; count: number }
export interface FeedbackSnapshot {
  role: 'assistant' | 'user'; text: string; ts?: number | null; prompt?: string; answer?: string; tools?: string[]; cwd?: string
}
export interface FeedbackRecord {
  id: string; ai: FeedbackAi; session_id: string; message_id: string; role: 'assistant' | 'user'; rating: Rating
  categories: string[]; comment: string; expected: string; snapshot: FeedbackSnapshot; derived: string[]
  /** 评论：不分好坏的一段话 */
  remark: string
  /** 评论的分类标签，任意文字，默认「评论」 */
  tag: string
  created_at: number; updated_at: number
}
/** 收藏：一条消息收藏一次，存证据快照；id 为 fav:<ai>/<会话>/<消息> */
export interface FavoriteRecord {
  kind: 'favorite'; id: string; ai: FeedbackAi; session_id: string; message_id: string; role: 'assistant' | 'user'
  snapshot: FeedbackSnapshot; created_at: number; updated_at: number
}
/** 「评论收藏」页签的一项 */
export type CollectionItem = (FeedbackRecord & { kind: 'comment' }) | FavoriteRecord
export interface CollectionFilters { kind?: '' | 'comment' | 'favorite'; ai?: string; role?: string; tag?: string; category?: string; q?: string }
export interface CollectionCounts { favorite: number; comment: number; tags: { tag: string; count: number }[] }
export interface FeedbackInput { rating: Rating; categories: string[]; comment: string; expected: string; remark: string; tag?: string }
export interface FeedbackFilters { ai?: string; session_id?: string; category?: string; rating?: string; role?: string; q?: string; tag?: string }

// ---------- AI 搭配 ----------

export interface Harness {
  id: string; label: string; protocols: string[]; installed: boolean; path: string; version: string
  group: 'agent' | 'api'
  account: { label: string; models: string[] } | null
}
export interface ComboResource {
  id: string; label: string; provider: string; provider_label: string; protocols: string[]
  models: string[]; default_model: string; key_hint: string; base_url: string; kind: string
  /** 资源宿主定时采的余额；text 如「¥18.52」「本周剩 62%」，low 为快用完 */
  balance?: { text: string; observed_at: number; url?: string; low?: boolean } | null
  /** kind 为 account：harness 自带的官方账号，没有 Key，只能放进这个 harness 那列 */
  harness?: string; patterns?: string[]
  /** 资源宿主上停用了（如须用户同意才可用）：照常显示，不给 Key、不参与路由 */
  disabled?: boolean; disabled_reason?: string
}
export interface ComboCheck { status: 'ok' | 'no-protocol' | 'missing'; protocol?: string }
export interface ComboOption extends ComboCheck { resource: string }
export interface ComboRoute { cells: Record<string, string[]> }
export interface ComboTry { ok: boolean; detail: string; seconds: number; at: number }
export interface ChannelFields {
  label?: string; base_url?: string; kind?: string; models?: string[]; default_model?: string
  /** 停用/启用；sibling：新建时给这个供应的服务商再加一把 Key */
  disabled?: boolean; sibling?: string
}
export interface KeyBox { sid: string; nonce: string; data: string; tag: string }

/** 本机一个用 AI 的地方：chosen 是手动改过的级，没改的取默认；harness/family/model/resource 是实际生效的 */
export interface ComboApp {
  id: string; label: string; harness: string; family: string; model: string; resource: string; error: string
  /** 宿主业务（如 CodeYun 的笔记分类）：设置存在宿主；local 为跟本机 harness 自己的配置，不选模型和供应 */
  host?: boolean; group?: string; note?: string; local?: boolean
  chosen: Partial<Record<'harness' | 'family' | 'model' | 'resource', string>>
  options: Record<'harness' | 'family' | 'model' | 'resource', string[]> & { models?: string[] }
}
export interface CombosView {
  harnesses: Harness[]; resources: ComboResource[]; models: string[]
  /** 显示的家族行；served：每个 harness 能当默认的模型 */
  apps: ComboApp[]
  families: string[]; shown_families: string[]; all_families: string[]; served: Record<string, string[]>
  routes: Record<string, ComboRoute>; defaults: Record<string, string>; options: Record<string, Record<string, ComboOption[]>>; tries: Record<string, ComboTry>
  source: string; cli: string; errors: string[]
  /** 拖出来的行列顺序：rows/harnesses/providers/channels/families */
  layout: Record<string, string[]>
  /** 能否改供应（资源宿主支持写入） */
  editable: boolean
}

export function createApi(binding: LingnetHostBinding) {
  const { http } = binding
  const data = <T>(promise: Promise<{ data: T }>) => promise.then(r => r.data)
  return {
    getNode: () => data(http.get<NodeView>(`${ADMIN}/node`)),
    updateNode: (changes: Partial<NodeConfig>) => data(http.put<NodeView>(`${ADMIN}/node`, changes)),
    regenerateToken: () => data(http.post<NodeView>(`${ADMIN}/node/token`)),
    /** 复制本机配置：本机身份、地址与令牌，给另一台设备导入。 */
    exportConfig: () => data(http.get<NodeExport>(`${ADMIN}/node/export`)),
    /** 导入对方的配置 JSON（也接受 地址#令牌），新增或更新对端。 */
    importConfig: (config: unknown) => data(http.post<Peer>(`${ADMIN}/peers/import`, { config }, { timeout: 30_000 })),
    restartService: () => data(http.post<ServiceInfo>(`${ADMIN}/service/restart`)),
    /** 代码同步：本机灵网代码与 GitHub 的差异；start 一键提交、合并、推送并让新代码生效。 */
    codeSync: (refresh = false) => data(http.get<CodeSyncView>(`${ADMIN}/code-sync`, { params: { refresh } })),
    startCodeSync: () => data(http.post<CodeSyncView>(`${ADMIN}/code-sync`)),
    listPeers: () => data(http.get<Peer[]>(`${ADMIN}/peers`)),
    addPeer: (payload: { connection?: string; url?: string; token?: string; name?: string; notes?: string }) =>
      data(http.post<Peer>(`${ADMIN}/peers`, payload, { timeout: 30_000 })),
    updatePeer: (id: string, payload: Partial<Pick<Peer, 'name' | 'url' | 'token' | 'notes'>>) =>
      data(http.put<Peer>(`${ADMIN}/peers/${id}`, payload)),
    checkPeer: (id: string) => data(http.post<Peer>(`${ADMIN}/peers/${id}/check`, undefined, { timeout: 30_000 })),
    deletePeer: (id: string) => http.delete(`${ADMIN}/peers/${id}`),

    conversations: () => data(http.get<Conversation[]>(`${ADMIN}/messages`)),
    messages: (key: string) => data(http.get<DeviceMessage[]>(`${ADMIN}/messages/${key}`)),
    markRead: (key: string) => http.post(`${ADMIN}/messages/${key}/read`),
    sendText: (key: string, text: string) => data(http.post<DeviceMessage>(`${ADMIN}/messages/${key}/text`, { text }, { timeout: 30_000 })),
    /** path：本机文件或目录（目录自动打包 zip）。 */
    sendFile: (key: string, path: string, text = '') => data(http.post<DeviceMessage>(`${ADMIN}/messages/${key}/file`, { path, text })),
    /** path：对方设备上的文件或目录。 */
    fetchFile: (key: string, path: string) => data(http.post<DeviceMessage>(`${ADMIN}/messages/${key}/fetch`, { path })),
    speedtest: (key: string) => data(http.post<SpeedTest>(`${ADMIN}/messages/${key}/speedtest`, undefined, { timeout: 120_000 })),
    cancelTransfer: (id: string) => data(http.post<DeviceMessage>(`${ADMIN}/transfers/${id}/cancel`)),
    revealFile: (id: string) => http.post(`${ADMIN}/transfers/${id}/reveal`),
    /** 页面选的文件先传到本机（XHR 才能拿到上传进度），返回本机路径，再按路径发给对方。 */
    uploadLocal(file: File, onProgress: (loaded: number) => void): Promise<{ path: string; name: string; size: number }> {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', `${binding.apiRoot ?? '/api'}${ADMIN}/files/upload`)
        for (const [key, value] of Object.entries(binding.authHeaders())) xhr.setRequestHeader(key, value)
        xhr.upload.onprogress = event => onProgress(event.loaded)
        xhr.onload = () => {
          if (xhr.status < 300) resolve(JSON.parse(xhr.responseText))
          else reject(new Error((() => { try { return JSON.parse(xhr.responseText).detail } catch { return `HTTP ${xhr.status}` } })()))
        }
        xhr.onerror = () => reject(new Error('上传失败：网络错误'))
        const form = new FormData()
        form.append('file', file, file.name)
        xhr.send(form)
      })
    },
    /** 带登录头下载本机收到的文件，交给浏览器保存。 */
    async downloadFile(id: string, name: string) {
      const response = await fetch(`${binding.apiRoot ?? '/api'}${ADMIN}/transfers/${id}/download`, { headers: binding.authHeaders() })
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
      const url = URL.createObjectURL(await response.blob())
      const link = Object.assign(document.createElement('a'), { href: url, download: name })
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    },

    /** spans：生命周期统计口径，turn 回复、model 模型输出 */
    sessions: (spans: SpanKind = 'turn') => data(http.get<SessionsView>(`${ADMIN}/sessions`, { params: { spans } })),
    /** 历史组：按时间倒序分页，q 按名称/工作目录/id 过滤。 */
    sessionHistory: (offset = 0, limit = 30, q = '', ais: string[] = []) =>
      data(http.get<{ items: Session[]; has_more: boolean }>(`${ADMIN}/sessions/history`, { params: { offset, limit, q, ai: ais.join(',') } })),
    /** 网页会话移入历史；运行中返回 409。 */
    renewSession: (ai: string, id: string) =>
      data(http.post<{ terminal?: boolean; run_id?: string; session_id?: string | null }>(`${ADMIN}/sessions/${ai}/${id}/renew`, undefined, { timeout: 90_000 })),
    closeSession: (ai: string, id: string) => data(http.post<{ ok: boolean }>(`${ADMIN}/sessions/${ai}/${id}/close`)),
    /** 页面上看过这个会话：之前跑完的回复不再标待阅读 */
    readSession: (ai: string, id: string) => data(http.post<{ ok: boolean }>(`${ADMIN}/sessions/${ai}/${id}/read`)),
    renameSession: (ai: string, id: string, name: string) =>
      data(http.post<{ name: string }>(`${ADMIN}/sessions/${ai}/${id}/rename`, { name })),
    /** 旁问（/btw）：带这个 CC 会话的上下文问题外话，不打断、不写进原会话；要读长上下文，给足时间。 */
    askBtw: (ai: string, id: string, question: string, cwd: string, images: { media_type: string; data: string }[] = []) =>
      data(http.post<BtwAnswer>(`${ADMIN}/sessions/${ai}/${id}/btw`, { question, cwd, images }, { timeout: 330_000 })),
    addWebFolder: (name: string) => data(http.post<WebFolder>(`${ADMIN}/sessions/folders`, { name })),
    renameWebFolder: (id: string, name: string) => data(http.put<WebFolder>(`${ADMIN}/sessions/folders/${id}`, { name })),
    removeWebFolder: (id: string) => data(http.delete<{ ok: boolean }>(`${ADMIN}/sessions/folders/${id}`)),
    sortWebFolder: (folder: string, sort: FolderSort) =>
      data(http.put<{ ok: boolean }>(`${ADMIN}/sessions/folder-sort`, { folder, sort })),
    orderWebFolders: (ids: string[]) => data(http.put<{ ok: boolean }>(`${ADMIN}/sessions/folders/order`, { ids })),
    moveSession: (ai: string, id: string, folder: string) =>
      data(http.post<{ ok: boolean }>(`${ADMIN}/sessions/${ai}/${id}/move`, { folder })),
    orderWebSessions: (ids: string[]) => data(http.put<{ ok: boolean }>(`${ADMIN}/sessions/web-order`, { ids })),
    /** 不传：最近一页；after：上次 offset 之后新写入的；before：上一页 start 之前的一页（往上翻）。start 为 0 表示到头。 */
    terminalItems: (id: string, page: { after?: number; before?: number } = {}) =>
      data(http.get<{ items: ChatItem[]; offset: number; start?: number }>(`${ADMIN}/terminals/${id}/items`, { params: page })),
    terminalScreen: (id: string) => data(http.get<{ text: string }>(`${ADMIN}/terminals/${id}/screen`)),
    terminalInput: (id: string, parts: TerminalPart[], submit = true, requestId?: string) =>
      http.post(`${ADMIN}/terminals/${id}/input`, { parts, submit, request_id: requestId }, { timeout: 60_000 }),
    outbox: (ai: string, id: string) => data(http.get<OutboxView>(`${ADMIN}/outbox/${ai}/${id}`)),
    addOutbox: (ai: string, id: string, item: { id: string; channel: OutboxItem['channel']; text: string; attachments: OutboxAttachment[]
      options?: Record<string, string>; steer?: boolean }) =>
      data(http.post<OutboxResult>(`${ADMIN}/outbox/${ai}/${id}`, item, { timeout: 30_000 })),
    editOutbox: (ai: string, id: string, itemId: string, change: { text?: string; steer?: boolean }) =>
      data(http.put<OutboxResult>(`${ADMIN}/outbox/${ai}/${id}/${itemId}`, change, { timeout: 30_000 })),
    resendOutbox: (ai: string, id: string, itemId: string) =>
      data(http.post<OutboxResult>(`${ADMIN}/outbox/${ai}/${id}/${itemId}/resend`, undefined, { timeout: 30_000 })),
    commentQueued: (ai: string, id: string, itemId: string, remark: string, tag: string) =>
      data(http.post<QueuedComment>(`${ADMIN}/outbox/${ai}/${id}/${itemId}/comments`, { remark, tag })),
    updateQueuedComment: (ai: string, id: string, itemId: string, commentId: string, remark: string, tag: string) =>
      data(http.put<{ ok: boolean }>(`${ADMIN}/outbox/${ai}/${id}/${itemId}/comments/${commentId}`, { remark, tag })),
    deleteQueuedComment: (ai: string, id: string, itemId: string, commentId: string) =>
      data(http.delete<{ ok: boolean }>(`${ADMIN}/outbox/${ai}/${id}/${itemId}/comments/${commentId}`)),
    planOutbox: (ai: string, id: string, settings: { model?: string; resource?: string; effort?: string } = {}) =>
      data(http.post<QueuePlan>(`${ADMIN}/outbox/${ai}/${id}/plan`, settings, { timeout: 30_000 })),
    /** AI 调度开关：开着时队列每变一次就重新排程，下一条按最新规划发 */
    setAutoplan: (ai: string, id: string, on: boolean, settings: { model?: string; resource?: string; effort?: string } = {}) =>
      data(http.put<{ autoplan: boolean }>(`${ADMIN}/outbox/${ai}/${id}/autoplan`, { on, ...settings })),
    dismissPlan: (ai: string, id: string) => data(http.delete<{ ok: boolean }>(`${ADMIN}/outbox/${ai}/${id}/plan`)),
    reorderOutbox: (ai: string, id: string, ids: string[]) =>
      data(http.put<{ items: OutboxItem[] }>(`${ADMIN}/outbox/${ai}/${id}/order`, { ids }, { timeout: 30_000 })),
    removeOutbox: (ai: string, id: string, itemId: string) => data(http.delete<{ ok: boolean }>(`${ADMIN}/outbox/${ai}/${id}/${itemId}`)),
    pauseOutbox: (ai: string, id: string, paused: boolean) =>
      data(http.put<{ paused: boolean; run: RunSummary | null }>(`${ADMIN}/outbox/${ai}/${id}/paused`, { paused }, { timeout: 30_000 })),
    terminalKey: (id: string, key: TerminalKey) => http.post(`${ADMIN}/terminals/${id}/key`, { key }, { timeout: 20_000 }),

    memories: () => data(http.get<MemoryView>(`${ADMIN}/memories`)),
    setMemorySwitch: (key: string, enabled: boolean) => data(http.put<MemoryView>(`${ADMIN}/memories/switches/${key}`, { enabled })),
    setMemoryEnabled: (id: string, enabled: boolean) => data(http.put<MemoryView>(`${ADMIN}/memories/${id}/enabled`, { enabled })),
    memoryFile: (id: string) => data(http.get<MemoryFile>(`${ADMIN}/memories/${id}/file`)),
    saveMemoryFile: (id: string, text: string, mtime: number) => data(http.put<MemoryFile>(`${ADMIN}/memories/${id}/file`, { text, mtime })),
    combos: () => data(http.get<CombosView>(`${ADMIN}/combos`)),
    saveRoute: (model: string, route: Partial<ComboRoute>) =>
      data(http.put<ComboRoute>(`${ADMIN}/combos/routes/${encodeURIComponent(model)}`, route)),
    setComboDefault: (harness: string, model: string) => http.put(`${ADMIN}/combos/defaults/${harness}`, { model }),
    deleteRoute: (model: string) => http.delete(`${ADMIN}/combos/routes/${encodeURIComponent(model)}`),
    setComboApp: (id: string, chosen: Record<string, string>) => http.put(`${ADMIN}/combos/apps/${id}`, chosen),
    setComboFamilies: (families: string[]) => http.put(`${ADMIN}/combos/families`, { families }),
    /** 供应的顺序写回资源宿主（CodeYun「AI 配置」页同步变） */
    reorderChannels: (ids: string[]) => http.put(`${ADMIN}/combos/channel-order`, { ids }, { timeout: 60_000 }),
    setComboLayout: (name: string, order: string[]) => http.put(`${ADMIN}/combos/layout/${name}`, { order }),
    /** 改供应（写回资源宿主）；id 为空即新建。新 Key 只放加密的 key_box。 */
    saveChannel: (id: string, fields: ChannelFields & { key_box?: KeyBox }) =>
      data(http.put<ComboResource>(`${ADMIN}/combos/channels/${encodeURIComponent(id || '_new')}`, fields, { timeout: 60_000 })),
    syncChannelModels: (id: string) =>
      data(http.post<{ before: number; after?: number; saved?: boolean }>(`${ADMIN}/combos/channels/${encodeURIComponent(id)}/sync-models`, {}, { timeout: 120_000 })),
    deleteChannel: (id: string) => http.delete(`${ADMIN}/combos/channels/${encodeURIComponent(id)}`, { timeout: 60_000 }),
    channelKey: (id: string, publicKey: JsonWebKey) =>
      data(http.post<{ parts: string[] }>(`${ADMIN}/combos/channels/${encodeURIComponent(id)}/key`, { public_key: publicKey }, { timeout: 60_000 })),
    openKeywire: (publicKey: JsonWebKey) => data(http.post<{ sid: string; key: string }>(`${ADMIN}/combos/keywire`, { public_key: publicKey })),
    tryCombo: (model: string, harness: string, resource: string) =>
      data(http.post<ComboTry>(`${ADMIN}/combos/try`, { model, harness, resource }, { timeout: 240_000 })),
    skills: () => data(http.get<SkillItem[]>(`${ADMIN}/skills`)),
    setSkillEnabled: (id: string, enabled: boolean) => data(http.put<SkillItem>(`${ADMIN}/skills/${id}/enabled`, { enabled })),
    skillFiles: (id: string) => data(http.get<string[]>(`${ADMIN}/skills/${id}/files`)),
    skillFile: (id: string, name: string) => data(http.get<SkillFile>(`${ADMIN}/skills/${id}/file`, { params: { name } })),
    /** mtime 为打开时的修改时间，期间被别处改过会被拒绝。 */
    saveSkillFile: (id: string, name: string, text: string, mtime: number) =>
      data(http.put<SkillFile>(`${ADMIN}/skills/${id}/file`, { name, text, mtime })),

    feedbackCategories: () => data(http.get<FeedbackCategory[]>(`${ADMIN}/feedback/categories`)),
    /** 用过的评论标签，按使用次数排 */
    feedbackTags: () => data(http.get<string[]>(`${ADMIN}/feedback/tags`)),
    renameFeedbackTag: (old: string, name: string) => data(http.post<{ changed: number }>(`${ADMIN}/feedback/tags/rename`, { old, new: name })),
    addFeedbackCategory: (label: string) => data(http.post<FeedbackCategory>(`${ADMIN}/feedback/categories`, { label })),
    updateFeedbackCategory: (key: string, changes: Partial<Pick<FeedbackCategory, 'label' | 'description' | 'archived'>>) =>
      data(http.put<FeedbackCategory>(`${ADMIN}/feedback/categories/${key}`, changes)),
    feedbackList: (filters: FeedbackFilters = {}, limit = 100, offset = 0) =>
      data(http.get<{ total: number; items: FeedbackRecord[] }>(`${ADMIN}/feedback`, { params: { ...filters, limit, offset } })),
    /** 同一条消息重复保存是更新；评价清空且没有文字时删除，返回 null。 */
    /** 一条消息可以有多条反馈：不带 id 是新增一条，带 id 是改那一条（改成全空即删除，返回 null）。 */
    saveFeedback: (ai: FeedbackAi, sessionId: string, messageId: string, input: FeedbackInput, id?: string) =>
      data(http.post<{ item: FeedbackRecord | null }>(`${ADMIN}/feedback`, { ai, session_id: sessionId, message_id: messageId, ...input, id }))
        .then(r => r.item),
    deleteFeedback: (id: string) => http.delete(`${ADMIN}/feedback/${id}`),
    collection: (filters: CollectionFilters = {}, limit = 100, offset = 0) =>
      data(http.get<{ total: number; items: CollectionItem[] }>(`${ADMIN}/collection`, { params: { ...filters, limit, offset } })),
    collectionCounts: () => data(http.get<CollectionCounts>(`${ADMIN}/collection/counts`)),
    /** 这个会话里收藏了的消息 id */
    starred: (ai: FeedbackAi, sessionId: string) => data(http.get<string[]>(`${ADMIN}/favorites`, { params: { ai, session_id: sessionId } })),
    star: (ai: FeedbackAi, sessionId: string, messageId: string) =>
      data(http.post<FavoriteRecord>(`${ADMIN}/favorites`, { ai, session_id: sessionId, message_id: messageId })),
    unstar: (ai: FeedbackAi, sessionId: string, messageId: string) =>
      http.delete(`${ADMIN}/favorites?${new URLSearchParams({ ai, session_id: sessionId, message_id: messageId })}`),
    async exportFeedback(filters: FeedbackFilters = {}) {
      const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]).toString()
      const response = await fetch(`${binding.apiRoot ?? '/api'}${ADMIN}/feedback/export${query ? `?${query}` : ''}`, { headers: binding.authHeaders() })
      if (!response.ok) throw new Error(`导出失败：HTTP ${response.status}`)
      const url = URL.createObjectURL(await response.blob())
      const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1] || 'lingnet-feedback.jsonl'
      Object.assign(document.createElement('a'), { href: url, download: name }).click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    },

    chatBackends: () => data(http.get<ChatInfo[]>(`${ADMIN}/chat`)),
    /** 从末尾往前分页：不传 before 取最近一页，传上一页的 start 取更早的一页。 */
    chatGoal: (ai: string, id: string) =>
      data(http.get<{ goal: Goal | null }>(`${ADMIN}/chat/${ai}/sessions/${id}/goal`)),
    /** 长工具输出只带开头（附 more 取全文），内嵌大图换成占位（显示时用 inlineSrc 取原图）。 */
    async chatItems(ai: string, id: string, before?: number) {
      const page = await data(http.get<{ items: ChatItem[]; start: number; total: number }>(`${ADMIN}/chat/${ai}/sessions/${id}/messages`,
        { params: before === undefined ? {} : { before } }))
      const item = `${ADMIN}/chat/${ai}/sessions/${id}/items`
      for (const entry of page.items) {
        if ((entry.kind !== 'tool_result' && entry.kind !== 'image') || entry.index === undefined) continue
        const index = entry.index
        if (entry.kind === 'tool_result') {
          if (entry.truncated) entry.more = () => data(http.get<{ content: string }>(`${item}/${index}`)).then(full => full.content)
        } else if (!entry.src) entry.src = inlinePlaceholder(`${ai}/${id}/${index}`, async () => {
            const response = await fetch(`${binding.apiRoot ?? '/api'}${item}/${index}/image`, { headers: binding.authHeaders() })
            if (!response.ok) throw new Error(`取回图片失败：HTTP ${response.status}`)
            return response.blob()
          })
      }
      return page
    },
    listRuns: (ai: string) => data(http.get<RunSummary[]>(`${ADMIN}/chat/${ai}/runs`)),
    startRun: (ai: string, prompt: string, sessionId: string | null, permissionMode: PermissionMode, attachments: Attachment[] = [],
      model = '', effort = '', cwd = '', resource = '', embedded = false) =>
      data(http.post<RunSummary>(`${ADMIN}/chat/${ai}/runs`,
        { prompt, session_id: sessionId, permission_mode: permissionMode, attachments, model, effort, cwd, resource, embedded })),
    /** auto：没显式选供应时各模型会走哪个供应（空串为 AI 自己的配置） */
    chatChannels: (ai: string) => data(http.get<{ channels: SessionChannel[]; auto: Record<string, string> }>(`${ADMIN}/chat/${ai}/channels`)),
    uploadFiles: (files: File[]) => {
      const form = new FormData()
      for (const file of files) form.append('files', file, file.name || 'pasted.png')
      return data(http.post<Attachment[]>(`${ADMIN}/chat/uploads`, form, { timeout: 120_000 }))
    },
    /** 对话里发过的附件原件（预览、重新下载），带登录头取回。 */
    async chatUploadBlob(path: string) {
      const response = await fetch(`${binding.apiRoot ?? '/api'}${ADMIN}/chat/uploads/file?path=${encodeURIComponent(path)}`, { headers: binding.authHeaders() })
      if (!response.ok) throw new Error(response.status === 404 ? '附件不存在或已清理' : `取回附件失败：HTTP ${response.status}`)
      return response.blob()
    },
    /** AI 回复里引用的本机文件（图片内嵌显示、链接预览或下载），带登录头经灵网取回。 */
    async chatLocalBlob(path: string) {
      const response = await fetch(`${binding.apiRoot ?? '/api'}${ADMIN}/chat/files?path=${encodeURIComponent(path)}`, { headers: binding.authHeaders() })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.detail || `取回文件失败：HTTP ${response.status}`)
      return response.blob()
    },
    steerRun: (ai: string, runId: string, prompt: string, attachments: Attachment[] = []) =>
      data(http.post<{ ok: boolean }>(`${ADMIN}/chat/${ai}/runs/${runId}/messages`, { prompt, attachments })),
    interruptRun: (ai: string, runId: string) => http.post(`${ADMIN}/chat/${ai}/runs/${runId}/interrupt`),
    answerPermission: (ai: string, runId: string, requestId: string, answer: PermissionAnswer) =>
      http.post(`${ADMIN}/chat/${ai}/runs/${runId}/permissions/${requestId}`, answer),

    /** 订阅运行事件（SSE）；连接意外断开时从最后一条事件续接，直到收到 done 或 signal 中止。 */
    async streamRun(ai: string, runId: string, after: number, onEvent: (event: RunEvent) => void, signal: AbortSignal) {
      let cursor = after
      while (!signal.aborted) {
        try {
          const response = await fetch(`${binding.apiRoot ?? '/api'}${ADMIN}/chat/${ai}/runs/${runId}/events?after=${cursor}`, {
            headers: binding.authHeaders(), signal,
          })
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
          let buffer = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += value
            const chunks = buffer.split('\n\n')
            buffer = chunks.pop() ?? ''
            for (const chunk of chunks) {
              const payload = chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
              if (!payload) continue
              const event = JSON.parse(payload) as RunEvent
              cursor = event.seq + 1
              onEvent(event)
              if (event.type === 'done') return
            }
          }
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof Error && error.message === 'HTTP 404') throw error
        }
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    },
  }
}

export type LingnetApi = ReturnType<typeof createApi>
export const API_KEY: InjectionKey<LingnetApi> = Symbol('lingnet-api')

export function useApi(): LingnetApi {
  const api = inject(API_KEY)
  if (!api) throw new Error('LingnetPanel 未提供接口')
  return api
}

/** 接口错误转成可读文本：兼容 axios 风格的 error.response.data.detail。 */
export function errorMessage(error: unknown): string {
  const response = (error as { response?: { status?: number; data?: { detail?: unknown } } } | null)?.response
  if (response) {
    const detail = response.data?.detail
    if (typeof detail === 'string') return detail
    if (Array.isArray(detail)) return detail.map(item => (item as { msg?: string }).msg || String(item)).join('；')
    return `HTTP ${response.status}`
  }
  return error instanceof Error ? error.message : String(error)
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024, i = 0
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`
}

export function formatTime(seconds: number) {
  const date = new Date(seconds * 1000)
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
