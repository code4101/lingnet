<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { XSender } from 'vue-element-plus-x'
import 'vue-element-plus-x/styles/index.css'
import 'x-markdown-vue/style'

import {
  errorMessage, useApi,
  type Attachment, type ChatInfo, type ChatItem, type PermissionAnswer, type PermissionMode, type PermissionRequest,
  type RunEvent, type RunSummary,
} from '../api'
import type { DisplayItem } from './display'
import MessageItem from './MessageItem.vue'
import PermissionCard from './PermissionCard.vue'
import ToolGroup from './ToolGroup.vue'
import { adoptMessageIds } from './messageIds'
import { buildBlocks, pushImage, pushUser, turnEndKeys, type Block } from './transcript'
import { provideFeedback } from './feedback'

/** 一个 AI 的本机对话；会话列表由外层「会话」栏管理，这里只显示 sessionId 指定的会话（null 为新会话）。
 *  runId：外层列表里这个会话正在跑的 run，别处（其他标签页）发起的运行据此接上。 */
const props = defineProps<{ info: ChatInfo; sessionId: string | null; runId?: string | null }>()
/** session：新会话拿到 id（外层刷新列表并选中它）；changed：一轮开始或结束，外层可提前刷新状态。 */
const emit = defineEmits<{ session: [id: string]; changed: [] }>()
const api = useApi()
const ai = props.info.id

const MODE_KEY = `lingnet:chat:${ai}:permission-mode`
const MODEL_KEY = `lingnet:chat:${ai}:model`
const EFFORT_KEY = `lingnet:chat:${ai}:effort`

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key) } catch { /* 隐私模式下忽略 */ }
}

const sessionId = ref<string | null>(props.sessionId)
// 本机 Claude Code、Codex 的消息可以点赞点踩（按会话记录里的消息 id 关联）。
if (ai === 'claude-code' || ai === 'codex') provideFeedback(ai, sessionId)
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
/** 本页接上过的最近一个 run：外层列表里它结束时不必重新加载。 */
let attachedRun = ''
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
    if (item.kind === 'tool') items.value.push({ key: nextKey(), ...item })
    else if (item.kind === 'image') pushImage(items.value, item.src, nextKey)
    else if (item.kind === 'user') pushUser(items.value, { key: nextKey(), kind: 'user', text: item.text, ts, mid: item.mid })
    else if (item.kind === 'text') {
      const live = liveItem('text')
      if (live) Object.assign(live, { text: item.text, live: false, ts, mid: item.mid })
      else items.value.push({ key: nextKey(), kind: 'text', text: item.text, ts, mid: item.mid })
    } else {
      // 一次回复里的多段思考接在同一块里（逐字输出时已经接上，这里收到的是最后一段的完整内容）。
      const live = liveItem('thinking')
      const previous = live ? undefined : lastThinking()
      if (live) Object.assign(live, { text: live.base ? `${live.base}\n\n${item.text}` : item.text, live: false, base: undefined })
      else if (previous) previous.text = `${previous.text}\n\n${item.text}`
      else items.value.push({ key: nextKey(), kind: 'thinking', text: item.text })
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

/** 历史会话的起点下标；大于 0 表示前面还有更早的消息没加载。 */
const historyStart = ref(0), loadingEarlier = ref(false)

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
  queued.value = []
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
        emit('session', event.session_id)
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
      else {
        // 成功时不单独占一行：轮数、费用并入最终回复的悬停信息。
        const last = [...items.value].reverse().find(entry => entry.kind === 'text' || entry.kind === 'user')
        if (last?.kind === 'text') last.usage = usage.replace(/^ · /, '')
      }
      break
    }
    case 'error':
      items.value.push({ key: nextKey(), kind: 'error', text: event.message })
      break
    case 'done':
      run.value = null
      settleLive()
      permissions.value = []
      emit('changed')
      void adoptIds(event.session_id || sessionId.value)
      void flushQueued()
      break
  }
  lastActivity = event.ts
  if (follow) void scrollToBottom(true)
}

/** 运行结束后补上这一轮消息的 id（实时事件里没有），之后才能对它们点赞点踩。 */
async function adoptIds(id: string | null) {
  if (!id) return
  try {
    const page = await api.chatItems(ai, id)
    if (sessionId.value === id) adoptMessageIds(items.value, page.items)
  } catch (error) { console.warn('读取消息 id 失败', error) }
}

function attach(summary: RunSummary, after: number) {
  controller?.abort()
  const current = new AbortController()
  controller = current
  attachedRun = summary.run_id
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
    if (sessionId.value === id) ElMessage.error(errorMessage(error))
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

/** 运行中发的消息：能并入这一轮的直接交给 AI，否则（Codex、这一轮正在收尾）攒着，等这轮结束自动作为新一轮发出。 */
const queued = ref<{ text: string; attachments: Attachment[] }[]>([])
const draft = ref(false)
function onDraftChange() { draft.value = !!sender.value?.getModelValue().text.trim() }

async function submit() {
  const text = sender.value?.getModelValue().text.trim() ?? ''
  if (uploading.value) { ElMessage.warning('附件还在上传'); return }
  const ready = pending.value.filter(p => p.uploaded)
  if ((!text && !ready.length) || starting.value) return
  const attachments = ready.map(p => p.uploaded!)
  if (run.value) {
    const current = run.value
    let merged = false
    if (props.info.steerable) {
      try { merged = (await api.steerRun(ai, current.run_id, text, attachments)).ok }
      catch (error) { ElMessage.error(errorMessage(error)); return }
    }
    if (!merged) queued.value.push({ text, attachments })
    echoSent(text, ready, merged ? undefined : '这一轮结束后自动发送')
    return
  }
  starting.value = true
  try {
    const summary = await api.startRun(ai, text, sessionId.value, permissionMode.value, attachments,
      model.value, effort.value)
    echoSent(text, ready)
    attach(summary, 0)
    emit('changed')
  } catch (error) {
    ElMessage.error(errorMessage(error))
  } finally {
    starting.value = false
  }
}

/** 发出的消息先显示在列表里，清空输入框和待发附件。 */
function echoSent(text: string, ready: Pending[], note?: string) {
  lastActivity = Date.now()
  sender.value?.clear()
  draft.value = false
  const images = ready.flatMap(p => p.kind === 'image' && p.preview ? [p.preview] : [])
  const files = ready.flatMap(p => p.kind === 'file' && p.uploaded ? [{ path: p.uploaded.path, name: p.uploaded.name, size: p.uploaded.size }] : [])
  if (text || files.length || images.length) {
    items.value.push({ key: nextKey(), kind: 'user', text, ts: lastActivity, images, files })
  }
  // 预览图已交给消息列表显示，这里只清空待发列表，不回收 URL。
  pending.value = []
  if (note) ElMessage.info(note)
  void scrollToBottom(true)
}

/** 这一轮结束：攒着的消息合成一条作为新一轮发出。 */
async function flushQueued() {
  if (!queued.value.length || run.value || starting.value) return
  const batch = queued.value
  queued.value = []
  starting.value = true
  try {
    const summary = await api.startRun(ai, batch.map(q => q.text).filter(Boolean).join('\n\n'), sessionId.value,
      permissionMode.value, batch.flatMap(q => q.attachments), model.value, effort.value)
    lastActivity = Date.now()
    attach(summary, 0)
  } catch (error) {
    ElMessage.error(`排队的消息没发出去：${errorMessage(error)}`)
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

function changeMode(mode: PermissionMode) {
  permissionMode.value = mode
  writeStorage(MODE_KEY, mode)
}

/** 一轮的最终回复，悬停显示完成时间；过程折叠规则见 transcript.ts。 */
const turnEnds = computed(() => turnEndKeys(items.value, running.value))
const blocks = computed<Block[]>(() => buildBlocks(items.value, turnEnds.value))

const openProcesses = ref(new Set<string>())
function toggleProcess(key: string) {
  const next = new Set(openProcesses.value)
  if (!next.delete(key)) next.add(key)
  openProcesses.value = next
}

/** 外层切换会话；自己拿到新 id 时外层回传的是同一个，不重开。 */
watch(() => props.sessionId, id => { if (id !== sessionId.value) void openSession(id) })
/** 列表显示这个会话有 run 而本页没接上（别处发起的）：重新加载并接上；别处的 run 结束了也重新加载补全消息。 */
watch(() => props.runId, (next, previous) => {
  if (!sessionId.value || starting.value || loadingHistory.value) return
  if (next && !run.value) void openSession(sessionId.value)
  else if (!next && previous && previous !== attachedRun && !run.value) void openSession(sessionId.value)
})

onMounted(() => openSession(sessionId.value))
onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div class="lingnet-chat">
    <section class="chat">
      <div ref="scroller" v-loading="loadingHistory" class="messages">
        <div v-if="historyStart > 0" class="earlier">
          <el-button link size="small" :loading="loadingEarlier" @click="loadEarlier">加载更早的消息（还有 {{ historyStart }} 条）</el-button>
        </div>
        <div v-if="!sessionId && !items.length && !running" class="welcome">
          <h2>本机 {{ info.label }}</h2>
          <p v-if="ai === 'codex'">工作目录 <code>{{ info.cwd }}</code>。与 Codex 桌面应用共用会话：那边的会话在这里能看到、能接着聊；另外可以用灵网工具直接联系其他设备。</p>
          <p v-else>工作目录 <code>{{ info.cwd }}</code>，加载本机的 CLAUDE.md、设置、技能与 MCP，与在终端中运行 <code>claude</code> 一致；另外可以用灵网工具直接联系其他设备。</p>
        </div>
        <template v-for="block in blocks" :key="block.key">
          <div v-if="'steps' in block" class="process" :class="{ open: openProcesses.has(block.key) }">
            <button class="process-head" @click="toggleProcess(block.key)">
              {{ block.label }}<span class="chevron">{{ openProcesses.has(block.key) ? '⌄' : '›' }}</span>
            </button>
            <div v-if="openProcesses.has(block.key)" class="process-body">
              <template v-for="step in block.steps" :key="step.key">
                <ToolGroup v-if="'steps' in step" :steps="step.steps" />
                <MessageItem v-else :item="step.item" />
              </template>
            </div>
          </div>
          <MessageItem v-else :item="block.item" :turn-end="turnEnds.has(block.item.key)" :running="running" />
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
          ref="sender" variant="updown" submit-type="enter" :loading="running && !draft && !pending.length" :auto-focus="true"
          :placeholder="running ? (info.steerable ? `运行中也可以发，消息会交给 ${info.label} 并入这一轮` : '运行中也可以发，这一轮结束后自动发送') : `给 ${info.label} 发消息（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片、文件）`"
          @submit="submit" @cancel="stop" @change="onDraftChange" @paste-file="onPasteFile"
        >
          <template #prefix>
            <el-button size="small" class="attach" title="添加图片或文件" @click="fileInput?.click()">＋</el-button>
            <el-select :model-value="permissionMode" size="small" class="mode" :disabled="running" @update:model-value="changeMode">
              <el-option v-for="[mode, label] in modeOptions" :key="mode" :value="mode" :label="label" />
            </el-select>
            <div v-if="models.length" class="model-picks">
              <el-select :model-value="model" size="small" class="model" :disabled="running" title="模型" @update:model-value="changeModel">
                <el-option v-for="m in models" :key="m.id" :value="m.id" :label="m.label" />
              </el-select>
              <el-select
                :model-value="effort" size="small" class="effort" :disabled="running" title="思考强度"
                :placeholder="effortLabel('')" @update:model-value="changeEffort"
              >
                <el-option v-for="e in effortOptions" :key="e" :value="e" :label="effortLabel(e)" />
              </el-select>
            </div>
          </template>
        </XSender>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.lingnet-chat { flex: 1; min-height: 0; display: flex; background: #fff; }
.earlier { align-self: center; }
.chat { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
/* 版式左对齐：贴侧栏排，只限宽不居中 */
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; max-width: 920px; box-sizing: border-box; }
/* 消息多了会超出可视高度，竖向 flex 默认会压缩子项（工具卡片被压到只剩边框），一律保持原高、交给滚动。 */
.messages > * { flex-shrink: 0; }
.welcome { color: #606266; max-width: 520px; }
.welcome h2 { color: #303133; }
.welcome code { background: #f4f4f5; padding: 1px 5px; border-radius: 4px; }
/* 折叠的过程：一行灰字加分隔线，展开后中间文字照常显示，工具调用是灰色单行。 */
.process { display: flex; flex-direction: column; gap: 10px; }
.process-head { display: flex; align-items: center; gap: 4px; width: 100%; padding: 4px 0 8px; border: 0; border-bottom: 1px solid #ebeef5; background: none; color: #909399; font: inherit; font-size: 13px; cursor: pointer; text-align: left; }
.process-head:hover { color: #606266; }
.process-head .chevron { font-size: 12px; }
.process-body { display: flex; flex-direction: column; gap: 10px; }
.process-body > * { flex-shrink: 0; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
.spinner { width: 12px; height: 12px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
.composer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 6px 16px 16px; max-width: 920px; box-sizing: border-box; }
/* 输入框与 Codex 一致：大圆角卡片、浅边框和柔和阴影，聚焦时边框略加深，不用蓝色描边。 */
.composer :deep(.elx-x-sender) { border-radius: 20px; background: #fff; box-shadow: 0 0 0 1px #e5e6eb, 0 4px 16px rgba(15, 23, 42, .06); transition: box-shadow .15s; }
.composer :deep(.elx-x-sender:focus-within) { box-shadow: 0 0 0 1px #c9cdd4, 0 6px 20px rgba(15, 23, 42, .09); }
/* 组件用 ::after 画边框，聚焦时变成主题蓝，边框已由上面的阴影代替。 */
.composer :deep(.elx-x-sender::after) { display: none; }
/* 底栏左边是附件和权限，模型与思考强度靠右、挨着发送按钮（组件自己的选择器层级很深，只能用 !important 撑开）。 */
.composer :deep(.elx-x-sender__prefix) { flex: 1 !important; min-width: 0; display: flex; align-items: center; gap: 2px; }
.model-picks { display: flex; align-items: center; gap: 2px; margin-left: auto; }
/* 下拉框去掉边框，平时只是一段灰字，悬停或打开时浅灰底。 */
.composer :deep(.el-select__wrapper) { min-height: 28px; padding: 0 8px; border-radius: 14px; background: transparent; box-shadow: none; }
.composer :deep(.el-select__wrapper:hover), .composer :deep(.el-select__wrapper.is-focused) { background: #f2f3f5; box-shadow: none; }
.composer :deep(.el-select__selected-item), .composer :deep(.el-select__placeholder) { color: #606266; }
/* 发送按钮：深色圆形，不可发送时浅灰。 */
.composer :deep(.elx-x-sender__action-list-presets .el-button) { width: 32px; height: 32px; border: 0; background: #1f2329; color: #fff; }
.composer :deep(.elx-x-sender__action-list-presets .el-button:hover) { background: #3a3f47; }
.composer :deep(.elx-x-sender__action-list-presets .el-button.is-disabled) { background: #e5e6eb; color: #fff; }
.composer.dragging { background: #ecf5ff; outline: 2px dashed #409eff; outline-offset: -6px; }
.pending { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-item { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 64px; max-width: 200px; height: 72px; padding: 4px; border: 1px solid #e4e7ed; border-radius: 8px; background: #fafbfc; font-size: 12px; }
.pending-item img { max-width: 120px; max-height: 48px; border-radius: 4px; object-fit: cover; }
.pending-item.failed { border-color: #f56c6c; }
.file-name { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.tag { color: #909399; font-size: 11px; }
.remove { position: absolute; top: -7px; right: -7px; width: 18px; height: 18px; border-radius: 50%; border: 0; background: #909399; color: #fff; font-size: 10px; line-height: 18px; cursor: pointer; }
.remove:hover { background: #f56c6c; }
.attach.el-button { width: 28px; height: 28px; margin-right: 2px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: #606266; font-size: 18px; font-weight: 400; }
.attach.el-button:hover { background: #f2f3f5; color: #303133; }
.mode { width: 116px; }
.model { width: 112px; }
.effort { width: 96px; }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
