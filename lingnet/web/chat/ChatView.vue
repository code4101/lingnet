<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Bubble, XSender } from 'vue-element-plus-x'
import 'vue-element-plus-x/styles/index.css'
import { MarkdownRenderer } from 'x-markdown-vue'
import 'x-markdown-vue/style'

import {
  errorMessage, useApi,
  type Attachment, type ChatInfo, type ChatItem, type ChatSession, type PermissionAnswer, type PermissionMode, type PermissionRequest,
  type RunEvent, type RunSummary,
} from '../api'
import PermissionCard from './PermissionCard.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import { formatStamp } from './time'
import ToolCard from './ToolCard.vue'

/** 一个 AI 的本机对话；info 由外层按 AI 传入，切换 AI 时各自保留状态。 */
const props = defineProps<{ info: ChatInfo; backends: ChatInfo[] }>()
const emit = defineEmits<{ switch: [ai: string] }>()
const api = useApi()
const ai = props.info.id

// ts：发送或完成时间（毫秒），悬停时显示。
type DisplayItem =
  | { key: string; kind: 'user'; text: string; ts?: number }
  | { key: string; kind: 'error'; text: string }
  // live：正在逐字输出，结束时就地替换为完整内容（不删除重建，避免插件改动 DOM 后内容丢失）。
  | { key: string; kind: 'text'; text: string; live?: boolean; ts?: number }
  // startedAt：开始等待思考的时间，用来计时；durationMs：思考用时。
  // base：接续上一段思考时，之前几段的文字（收到本段完整内容时拼回去）。
  | { key: string; kind: 'thinking'; text: string; live?: boolean; startedAt?: number; durationMs?: number; base?: string }
  | { key: string; kind: 'tool'; id: string; name: string; input: Record<string, unknown>; result?: { content: string; is_error: boolean } }
  | { key: string; kind: 'result'; text: string; error: boolean }
  | { key: string; kind: 'image'; src: string }

const MODE_KEY = `lingnet:chat:${ai}:permission-mode`
const MODEL_KEY = `lingnet:chat:${ai}:model`
const EFFORT_KEY = `lingnet:chat:${ai}:effort`
const SESSION_KEY = `lingnet:chat:${ai}:session`

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key) } catch { /* 隐私模式下忽略 */ }
}

const sessions = ref<ChatSession[]>([])
const sessionId = ref<string | null>(readStorage(SESSION_KEY) || null)
const items = ref<DisplayItem[]>([])
const run = ref<RunSummary | null>(null)
const permissions = ref<PermissionRequest[]>([])
// 本机对话是人自己在用，默认用各 AI 的最高权限（跳过审批 / 完全访问）；切换后记住选择。
const storedMode = readStorage(MODE_KEY)
const permissionMode = ref<PermissionMode>(storedMode in props.info.permission_modes ? storedMode : props.info.default_mode)
const loadingHistory = ref(false), starting = ref(false), answering = ref(false)
const sender = shallowRef<InstanceType<typeof XSender>>()
const scroller = ref<HTMLElement>()
let controller: AbortController | undefined
let seq = 0

const running = computed(() => !!run.value || starting.value)
const modeOptions = computed(() => Object.entries(props.info.permission_modes))

// ---------- 模型与思考强度：选择按 AI 记住；模型不支持记住的强度时回到该模型的默认 ----------

const EFFORT_LABELS: Record<string, string> = {
  none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极限',
}
const effortLabel = (effort: string) => effort ? EFFORT_LABELS[effort] ?? effort : '默认强度'
const models = computed(() => props.info.models ?? [])
const storedModel = readStorage(MODEL_KEY)
const model = ref(models.value.some(m => m.id === storedModel) ? storedModel
  : models.value.some(m => m.id === props.info.default_model) ? props.info.default_model : models.value[0]?.id ?? '')
const currentModel = computed(() => models.value.find(m => m.id === model.value))
/** 默认强度为空（交给 AI 自己决定）时，下拉里多一个「默认强度」。 */
const effortOptions = computed(() => {
  const target = currentModel.value
  if (!target) return []
  return target.default_effort ? target.efforts : ['', ...target.efforts]
})
const fitEffort = (wanted: string) => effortOptions.value.includes(wanted) ? wanted : currentModel.value?.default_effort ?? ''
const effort = ref(fitEffort(readStorage(EFFORT_KEY)))

function changeModel(value: string) {
  model.value = value
  writeStorage(MODEL_KEY, value)
  effort.value = fitEffort(effort.value)
}
function changeEffort(value: string) {
  effort.value = value
  writeStorage(EFFORT_KEY, value)
}

function nextKey() { return `i${seq++}` }

/** 上一个运行事件的时间：思考从这里开始计时（中转站整段缓冲时，等待也算在思考里）。 */
let lastActivity = 0

/** 追加归一化消息：工具结果并入对应的工具调用卡片。at 为实时事件的时间，历史消息用各自的 ts。 */
function appendItems(list: ChatItem[], at?: number) {
  for (const item of list) {
    const ts = item.ts ?? at
    if (item.kind === 'tool_result') {
      const tool = [...items.value].reverse().find(entry => entry.kind === 'tool' && entry.id === item.tool_use_id)
      if (tool && tool.kind === 'tool') tool.result = { content: item.content, is_error: item.is_error }
      continue
    }
    if (item.kind === 'tool' || item.kind === 'image') items.value.push({ key: nextKey(), ...item })
    else if (item.kind === 'user') items.value.push({ key: nextKey(), kind: 'user', text: item.text, ts })
    else if (item.kind === 'text') {
      const live = liveItem('text')
      if (live) Object.assign(live, { text: item.text, live: false, ts })
      else items.value.push({ key: nextKey(), kind: 'text', text: item.text, ts })
    } else {
      // 一次回复里的多段思考接在同一块里（逐字输出时已经接上，这里收到的是最后一段的完整内容）。
      const live = liveItem('thinking')
      const previous = live ? undefined : lastThinking()
      const startedAt = live?.startedAt ?? previous?.startedAt ?? (at && lastActivity ? lastActivity : undefined)
      const durationMs = item.duration_ms ?? (startedAt && ts ? ts - startedAt : undefined)
      if (live) Object.assign(live, { text: live.base ? `${live.base}\n\n${item.text}` : item.text, live: false, base: undefined, durationMs })
      else if (previous) Object.assign(previous, { text: `${previous.text}\n\n${item.text}`, durationMs })
      else items.value.push({ key: nextKey(), kind: 'thinking', text: item.text, durationMs, startedAt })
    }
  }
}

/** 本轮里正在逐字输出的同类条目（思考与正文可能交替出现，往回找到本轮开头为止）。 */
type LiveItem = Extract<DisplayItem, { kind: 'text' | 'thinking' }>
function liveItem<K extends LiveItem['kind']>(kind: K): Extract<LiveItem, { kind: K }> | undefined {
  for (let i = items.value.length - 1; i >= 0; i--) {
    const entry = items.value[i]
    if (!entry || entry.kind === 'user') return undefined
    if (entry.kind === kind && (entry as LiveItem).live) return entry as Extract<LiveItem, { kind: K }>
  }
  return undefined
}

/** 紧挨在列表末尾的思考块：下一段思考接着写进去，而不是另起一块从 0 计时。 */
function lastThinking() {
  const last = items.value[items.value.length - 1]
  return last?.kind === 'thinking' ? last : undefined
}

/** 运行结束或断开时，把还没收到完整内容的条目定格。 */
function settleLive() {
  for (const item of items.value) {
    if (item.kind === 'thinking' && item.live && item.startedAt) item.durationMs = Date.now() - item.startedAt
    if ((item.kind === 'text' || item.kind === 'thinking') && item.live) item.live = false
  }
}

const streamingNow = computed(() => {
  const last = items.value[items.value.length - 1]
  return !!last && (last.kind === 'text' || last.kind === 'thinking') && !!last.live
})

function nearBottom() {
  const el = scroller.value
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120
}
async function scrollToBottom(force = false) {
  if (!force && !nearBottom()) return
  await nextTick()
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
}

const PAGE = 50
const hasMoreSessions = ref(false), loadingSessions = ref(false)
/** 历史会话的起点下标；大于 0 表示前面还有更早的消息没加载。 */
const historyStart = ref(0), loadingEarlier = ref(false)

/** 重新拉取会话列表（保留已经翻到的页数）。 */
async function refreshSessions() {
  try {
    const page = await api.chatSessions(ai, 0, Math.min(Math.max(PAGE, sessions.value.length), 200))
    sessions.value = page.items
    hasMoreSessions.value = page.has_more
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 会话列表滚到底部时加载下一页；本地会话可能有成百上千个，不一次读完。 */
async function loadMoreSessions() {
  if (!hasMoreSessions.value || loadingSessions.value) return
  loadingSessions.value = true
  try {
    const page = await api.chatSessions(ai, sessions.value.length, PAGE)
    const known = new Set(sessions.value.map(s => s.session_id))
    sessions.value.push(...page.items.filter(s => !known.has(s.session_id)))
    hasMoreSessions.value = page.has_more
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { loadingSessions.value = false }
}

function onSessionScroll(event: Event) {
  const el = event.target as HTMLElement
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) void loadMoreSessions()
}

/** 长会话先显示最近一页，往前按需加载，保持当前阅读位置不跳动。 */
async function loadEarlier() {
  const id = sessionId.value
  if (!id || historyStart.value <= 0 || loadingEarlier.value) return
  loadingEarlier.value = true
  try {
    const page = await api.chatItems(ai, id, historyStart.value)
    if (sessionId.value !== id) return
    const el = scroller.value
    const before = el?.scrollHeight ?? 0
    const later = items.value
    items.value = []
    appendItems(page.items)
    items.value.push(...later)
    historyStart.value = page.start
    await nextTick()
    if (el) el.scrollTop += el.scrollHeight - before
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { loadingEarlier.value = false }
}

function detach() {
  controller?.abort()
  controller = undefined
  run.value = null
  settleLive()
  permissions.value = []
}

function onEvent(event: RunEvent) {
  const follow = nearBottom()
  switch (event.type) {
    case 'session':
      if (sessionId.value !== event.session_id) {
        sessionId.value = event.session_id
        writeStorage(SESSION_KEY, event.session_id)
        void refreshSessions()
      }
      if (run.value) run.value.session_id = event.session_id
      break
    case 'delta': {
      if (!event.text) break
      const live = liveItem(event.kind)
      if (live) live.text += event.text
      else if (event.kind === 'thinking') {
        const previous = lastThinking()
        if (previous) Object.assign(previous, { base: previous.text, text: `${previous.text}\n\n${event.text}`, live: true })
        else items.value.push({ key: nextKey(), kind: 'thinking', text: event.text, live: true, startedAt: lastActivity || undefined })
      }
      else items.value.push({ key: nextKey(), kind: 'text', text: event.text, live: true })
      break
    }
    case 'items':
      appendItems(event.items, event.ts)
      break
    case 'permission':
      permissions.value.push(event)
      break
    case 'permission_resolved':
      permissions.value = permissions.value.filter(p => p.request_id !== event.request_id)
      break
    case 'result': {
      const seconds = (event.duration_ms / 1000).toFixed(1)
      const cost = event.total_cost_usd ? ` · $${event.total_cost_usd.toFixed(4)}` : ''
      // Codex 不报耗时与费用，报 token 用量。
      const usage = event.duration_ms ? ` · ${event.num_turns} 轮 · ${seconds}s${cost}`
        : event.tokens?.input ? ` · 输入 ${event.tokens.input} / 输出 ${event.tokens.output ?? 0} tokens` : ''
      if (event.is_error) items.value.push({ key: nextKey(), kind: 'result', error: true, text: `${event.result || event.subtype}（${seconds}s）` })
      else items.value.push({ key: nextKey(), kind: 'result', error: false, text: `完成${usage}` })
      break
    }
    case 'error':
      items.value.push({ key: nextKey(), kind: 'error', text: event.message })
      break
    case 'done':
      run.value = null
      settleLive()
      permissions.value = []
      void refreshSessions()
      break
  }
  lastActivity = event.ts
  if (follow) void scrollToBottom(true)
}

function attach(summary: RunSummary, after: number) {
  controller?.abort()
  const current = new AbortController()
  controller = current
  run.value = summary
  permissions.value = [...summary.pending_permissions]
  api.streamRun(ai, summary.run_id, after, onEvent, current.signal).catch(error => {
    if (controller !== current) return
    run.value = null
    items.value.push({ key: nextKey(), kind: 'error', text: `连接中断：${errorMessage(error)}` })
  })
}

async function openSession(id: string | null) {
  detach()
  sessionId.value = id
  writeStorage(SESSION_KEY, id ?? '')
  items.value = []
  historyStart.value = 0
  if (!id) return
  loadingHistory.value = true
  try {
    const [history, runs] = await Promise.all([api.chatItems(ai, id), api.listRuns(ai)])
    if (sessionId.value !== id) return
    appendItems(history.items)
    historyStart.value = history.start
    const active = runs.find(r => r.session_id === id)
    if (active) attach(active, active.event_count)
  } catch (error) {
    // 记住的会话可能已在别处删除：静默回到新会话。
    if (sessionId.value === id) { sessionId.value = null; writeStorage(SESSION_KEY, '') }
    if (!errorMessage(error).includes('不存在')) ElMessage.error(errorMessage(error))
  } finally {
    loadingHistory.value = false
  }
  void scrollToBottom(true)
}

// ---------- 附件：粘贴、拖入或选择文件，先上传，发送时随消息带上 ----------

interface Pending { key: string; name: string; kind: 'image' | 'file'; preview?: string; uploaded?: Attachment; failed?: boolean }
const pending = ref<Pending[]>([])
const fileInput = ref<HTMLInputElement>()
const dragging = ref(false)
const uploading = computed(() => pending.value.some(p => !p.uploaded && !p.failed))
const imageIndex = (item: Pending) => pending.value.filter(p => p.kind === 'image').indexOf(item) + 1

async function addFiles(files: File[]) {
  const fresh = files.filter(f => f.size > 0).map(file => ({
    key: nextKey(), name: file.name || '粘贴的图片', kind: file.type.startsWith('image/') ? 'image' : 'file',
    preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
  }) as Pending)
  if (!fresh.length) return
  pending.value.push(...fresh)
  try {
    const saved = await api.uploadFiles(files.filter(f => f.size > 0))
    // 从数组里取响应式代理再改，界面才会更新。
    fresh.forEach((item, i) => { const live = pending.value.find(p => p.key === item.key); if (live) live.uploaded = saved[i] })
  } catch (error) {
    fresh.forEach(item => { const live = pending.value.find(p => p.key === item.key); if (live) live.failed = true })
    ElMessage.error(errorMessage(error))
  }
}

function removePending(item: Pending) {
  if (item.preview) URL.revokeObjectURL(item.preview)
  pending.value = pending.value.filter(p => p.key !== item.key)
}

function onPasteFile(_first: File, list: FileList) { void addFiles(Array.from(list)) }
function onPickFiles(event: Event) {
  const input = event.target as HTMLInputElement
  void addFiles(Array.from(input.files ?? []))
  input.value = ''
}
function onDrop(event: DragEvent) {
  dragging.value = false
  if (event.dataTransfer?.files.length) void addFiles(Array.from(event.dataTransfer.files))
}

async function submit() {
  const text = sender.value?.getModelValue().text.trim() ?? ''
  if (uploading.value) { ElMessage.warning('附件还在上传'); return }
  const ready = pending.value.filter(p => p.uploaded)
  if ((!text && !ready.length) || running.value) return
  starting.value = true
  try {
    const summary = await api.startRun(ai, text, sessionId.value, permissionMode.value, ready.map(p => p.uploaded!),
      model.value, effort.value)
    lastActivity = Date.now()
    sender.value?.clear()
    for (const item of ready) if (item.kind === 'image' && item.preview) items.value.push({ key: nextKey(), kind: 'image', src: item.preview })
    const files = ready.filter(p => p.kind === 'file').map(p => `📎 ${p.name}`)
    if (text || files.length) items.value.push({ key: nextKey(), kind: 'user', text: [text, ...files].filter(Boolean).join('\n'), ts: lastActivity })
    // 预览图已交给消息列表显示，这里只清空待发列表，不回收 URL。
    pending.value = []
    attach(summary, 0)
    void scrollToBottom(true)
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    starting.value = false
  }
}

async function stop() {
  if (!run.value) return
  try { await api.interruptRun(ai, run.value.run_id) } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function answer(request: PermissionRequest, reply: PermissionAnswer) {
  if (!run.value) return
  answering.value = true
  try {
    await api.answerPermission(ai, run.value.run_id, request.request_id, reply)
    permissions.value = permissions.value.filter(p => p.request_id !== request.request_id)
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    answering.value = false
  }
}

async function removeSession(session: ChatSession) {
  try {
    await ElMessageBox.confirm(`删除会话「${session.title}」？此操作会删除 ${props.info.label} 本地会话记录。`, '删除会话', { type: 'warning' })
  } catch { return }
  try {
    await api.deleteChatSession(ai, session.session_id)
    if (sessionId.value === session.session_id) await openSession(null)
    await refreshSessions()
  } catch (error) {
    ElMessage.error(errorMessage(error))
  }
}

function changeMode(mode: PermissionMode) {
  permissionMode.value = mode
  writeStorage(MODE_KEY, mode)
}

/** 一轮的最终回复：其后（跳过结果行和报错）是下一条提问或列表末尾，悬停显示完成时间。 */
const turnEnds = computed(() => {
  const ends = new Set<string>()
  let closed = !running.value
  for (let i = items.value.length - 1; i >= 0; i--) {
    const entry = items.value[i]!
    if (entry.kind === 'user' || entry.kind === 'image') closed = true
    else if (entry.kind === 'text' && closed) { ends.add(entry.key); closed = false }
    else if (entry.kind !== 'result' && entry.kind !== 'error') closed = false
  }
  return ends
})

function formatTime(ms: number) {
  const date = new Date(ms)
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
}

onMounted(async () => {
  await refreshSessions()
  await openSession(sessionId.value)
})
onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div class="lingnet-chat">
    <aside class="sessions">
      <el-select :model-value="ai" class="ai-select" @update:model-value="(v: string) => v !== ai && emit('switch', v)">
        <el-option v-for="b in backends" :key="b.id" :value="b.id" :label="b.label" :disabled="!b.available">
          {{ b.label }}<span v-if="!b.available" class="missing">未安装</span>
        </el-option>
      </el-select>
      <el-button type="primary" plain class="new-chat" @click="openSession(null)">＋ 新会话</el-button>
      <div class="session-list" @scroll.passive="onSessionScroll">
        <div
          v-for="s in sessions" :key="s.session_id"
          class="session" :class="{ active: s.session_id === sessionId }"
          :title="[s.title, s.git_branch, s.cwd !== info.cwd ? s.cwd : ''].filter(Boolean).join('\n')"
          @click="s.session_id !== sessionId && openSession(s.session_id)"
        >
          <span class="session-time">{{ formatTime(s.last_modified) }}</span>
          <span v-if="s.active_run_id" class="live" title="运行中" />
          <span class="session-title">{{ s.title }}</span>
          <button class="delete" title="删除" @click.stop="removeSession(s)">✕</button>
        </div>
        <p v-if="!sessions.length" class="empty">暂无会话</p>
        <p v-else-if="hasMoreSessions" class="empty">
          <el-button link size="small" :loading="loadingSessions" @click="loadMoreSessions">加载更多</el-button>
        </p>
      </div>
    </aside>

    <section class="chat">

      <div ref="scroller" v-loading="loadingHistory" class="messages">
        <div v-if="historyStart > 0" class="earlier">
          <el-button link size="small" :loading="loadingEarlier" @click="loadEarlier">加载更早的消息（还有 {{ historyStart }} 条）</el-button>
        </div>
        <div v-if="!items.length && !running && !loadingHistory" class="welcome">
          <h2>本机 {{ info.label }}</h2>
          <p v-if="ai === 'codex'">工作目录 <code>{{ info.cwd }}</code>。与 Codex 桌面应用共用会话：那边的会话在这里能看到、能接着聊；另外可以用灵网工具直接联系其他设备。</p>
          <p v-else>工作目录 <code>{{ info.cwd }}</code>，加载本机的 CLAUDE.md、设置、技能与 MCP，与在终端中运行 <code>claude</code> 一致；另外可以用灵网工具直接联系其他设备。</p>
        </div>
        <template v-for="item in items" :key="item.key">
          <div v-if="item.kind === 'user'" class="msg user-msg">
            <Bubble placement="end" shape="corner" max-width="80%" class="user-bubble">
              <template #content><div class="user-text">{{ item.text }}</div></template>
            </Bubble>
            <div class="meta">{{ item.ts ? formatStamp(item.ts) : '' }}</div>
          </div>
          <el-image
            v-else-if="item.kind === 'image'" :src="item.src" :preview-src-list="[item.src]" fit="contain"
            class="user-image" preview-teleported hide-on-click-modal
          />
          <div v-else-if="item.kind === 'text'" class="assistant" :class="{ msg: turnEnds.has(item.key) }">
            <MarkdownRenderer :markdown="item.text" :enable-animate="!!item.live" />
            <div v-if="turnEnds.has(item.key)" class="meta">{{ item.ts ? formatStamp(item.ts) : '' }}</div>
          </div>
          <ThinkingBlock
            v-else-if="item.kind === 'thinking'" :text="item.text" :live="item.live"
            :duration-ms="item.durationMs" :started-at="item.startedAt"
          />
          <ToolCard v-else-if="item.kind === 'tool'" :name="item.name" :input="item.input" :result="item.result" :running="running" />
          <div v-else-if="item.kind === 'result'" class="result-line" :class="{ error: item.error }">{{ item.text }}</div>
          <el-alert v-else-if="item.kind === 'error'" :title="item.text" type="error" :closable="false" show-icon />
        </template>
        <div v-if="running && !streamingNow && !permissions.length" class="working"><span class="spinner" />{{ info.label }} 正在工作…</div>
      </div>

      <footer
        class="composer" :class="{ dragging }"
        @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="onDrop"
      >
        <PermissionCard
          v-for="request in permissions" :key="request.request_id"
          :request="request" :busy="answering" @answer="reply => answer(request, reply)"
        />
        <div v-if="pending.length" class="pending">
          <div v-for="item in pending" :key="item.key" class="pending-item" :class="{ failed: item.failed }" :title="item.name">
            <img v-if="item.preview" :src="item.preview" alt="" />
            <span v-else class="file-name">📎 {{ item.name }}</span>
            <span class="tag">{{ item.failed ? '上传失败' : !item.uploaded ? '上传中…' : item.kind === 'image' ? `[Image #${imageIndex(item)}]` : '' }}</span>
            <button class="remove" title="移除" @click="removePending(item)">✕</button>
          </div>
        </div>
        <input ref="fileInput" type="file" multiple hidden @change="onPickFiles" />
        <XSender
          ref="sender" variant="updown" submit-type="enter" :loading="running" :auto-focus="true"
          :placeholder="`给 ${info.label} 发消息（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片、文件）`"
          @submit="submit" @cancel="stop" @paste-file="onPasteFile"
        >
          <template #prefix>
            <el-button size="small" class="attach" title="添加图片或文件" @click="fileInput?.click()">＋</el-button>
            <el-select :model-value="permissionMode" size="small" class="mode" :disabled="running" @update:model-value="changeMode">
              <el-option v-for="[mode, label] in modeOptions" :key="mode" :value="mode" :label="label" />
            </el-select>
            <template v-if="models.length">
              <el-select :model-value="model" size="small" class="model" :disabled="running" title="模型" @update:model-value="changeModel">
                <el-option v-for="m in models" :key="m.id" :value="m.id" :label="m.label" />
              </el-select>
              <el-select
                :model-value="effort" size="small" class="effort" :disabled="running" title="思考强度"
                :placeholder="effortLabel('')" @update:model-value="changeEffort"
              >
                <el-option v-for="e in effortOptions" :key="e" :value="e" :label="effortLabel(e)" />
              </el-select>
            </template>
          </template>
        </XSender>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.lingnet-chat { flex: 1; min-height: 0; display: flex; background: #fff; }
.sessions { width: 240px; flex: none; display: flex; flex-direction: column; border-right: 1px solid #e4e7ed; background: #fafbfc; min-height: 0; }
.new-chat { margin: 0 12px 10px; }
.ai-select { margin: 12px 12px 8px; width: auto; }
.missing { margin-left: 6px; font-size: 11px; color: #c0c4cc; }
.session-list { flex: 1; overflow-y: auto; padding: 0 8px 12px; }
.session { display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; }
.session:hover { background: #f0f2f5; }
.session.active { background: #e6f0fc; }
.session-time { flex: none; color: #909399; font-variant-numeric: tabular-nums; }
.session-title { flex: 1; min-width: 0; color: #303133; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.delete { visibility: hidden; border: 0; background: transparent; color: #909399; cursor: pointer; padding: 0 2px; }
.session:hover .delete { visibility: visible; }
.delete:hover { color: #f56c6c; }
.live { width: 7px; height: 7px; border-radius: 50%; background: #e6a23c; flex: none; }
.earlier { align-self: center; }
.empty { color: #909399; font-size: 12px; text-align: center; }
.chat { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px max(16px, calc((100% - 880px) / 2)); display: flex; flex-direction: column; gap: 10px; }
/* 消息多了会超出可视高度，竖向 flex 默认会压缩子项（工具卡片被压到只剩边框），一律保持原高、交给滚动。 */
.messages > * { flex-shrink: 0; }
.welcome { margin: auto; text-align: center; color: #606266; max-width: 520px; }
.welcome h2 { color: #303133; }
.welcome code { background: #f4f4f5; padding: 1px 5px; border-radius: 4px; }
.user-image { align-self: flex-end; max-width: min(360px, 60%); max-height: 240px; border-radius: 8px; border: 1px solid #e4e7ed; cursor: zoom-in; }
.user-text { white-space: pre-wrap; word-break: break-word; }
.assistant { min-width: 0; font-size: 14px; line-height: 1.7; color: #303133; }
/* 悬停显示时间：给发送的消息和一轮的最终回复留一行，平时透明。 */
.msg .meta { height: 16px; margin-top: 2px; font-size: 11px; line-height: 16px; color: #a8abb2; opacity: 0; transition: opacity .15s; }
.msg:hover .meta { opacity: 1; }
.user-msg .meta { text-align: right; }
.result-line { align-self: center; font-size: 12px; color: #909399; }
.result-line.error { color: #f56c6c; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
.spinner { width: 12px; height: 12px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
.composer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px max(16px, calc((100% - 880px) / 2)) 16px; border-top: 1px solid #f0f2f5; }
.composer.dragging { background: #ecf5ff; outline: 2px dashed #409eff; outline-offset: -6px; }
.pending { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-item { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 64px; max-width: 200px; height: 72px; padding: 4px; border: 1px solid #e4e7ed; border-radius: 8px; background: #fafbfc; font-size: 12px; }
.pending-item img { max-width: 120px; max-height: 48px; border-radius: 4px; object-fit: cover; }
.pending-item.failed { border-color: #f56c6c; }
.file-name { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.tag { color: #909399; font-size: 11px; }
.remove { position: absolute; top: -7px; right: -7px; width: 18px; height: 18px; border-radius: 50%; border: 0; background: #909399; color: #fff; font-size: 10px; line-height: 18px; cursor: pointer; }
.remove:hover { background: #f56c6c; }
.attach { margin-right: 6px; font-weight: 600; }
.mode { width: 130px; }
.model { width: 140px; margin-left: 6px; }
.effort { width: 96px; margin-left: 6px; }
@keyframes spin { to { transform: rotate(360deg) } }
@media (max-width: 768px) { .sessions { display: none; } }
</style>
