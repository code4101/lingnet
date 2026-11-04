<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type Attachment, type Session, type TerminalKey, type TerminalPart } from './api'
import type { DisplayItem } from './chat/display'
import MessageItem from './chat/MessageItem.vue'
import StickyPrompt from './chat/StickyPrompt.vue'
import ToolGroup from './chat/ToolGroup.vue'
import { appendCompleted, buildBlocks, turnEndKeys } from './chat/transcript'
import { provideFeedback } from './chat/feedback'
import { currentStep, parseTerminalStatus } from './chat/progress'
import { TerminalReadGate } from './terminalReadGate'
import { nextPendingKey, pending, type Pending } from './terminalQueue'
import { TerminalSessionCache } from './terminalSessionCache'

/** 终端组、自动组的一个 CC 会话：增量读会话记录；终端组（control）能发消息、按键，自动组只读。 */
const props = defineProps<{ session: Session }>()
const api = useApi()
const current = computed(() => props.session)
// 终端里的 CC 会话就是 Claude Code 会话记录，消息同样可以点赞点踩。
provideFeedback('claude-code', computed(() => current.value.id))
const items = ref<DisplayItem[]>([])
const loading = ref(false)
const draft = ref('')
const reads = new TerminalReadGate()
/** 草稿里的图片：标签 [Image #n] → 已传到本机的文件；发送时文字与图片路径按顺序分段粘贴，Claude Code 把路径转成自己的图片标签。 */
const images = ref<{ tag: string; file: Attachment; preview: string }[]>([])
const uploading = ref(false)
const input = ref<{ textarea?: HTMLTextAreaElement }>()
const screen = ref('')
const scroller = ref<HTMLElement>()
const screenBox = ref<HTMLElement>()
let offset: number | undefined
/** 已加载的最早位置：往上翻到顶时取它之前的一页，为 0 表示到头了。 */
let start = 0
const loadingOlder = ref(false)
let loadedSession = ''
let seq = 0
let timers: number[] = []
interface CachedSession {
  items: DisplayItem[]; offset: number; start: number; scrollTop: number; atBottom: boolean; open: Set<string>
  /** 上次整页读取的时间 */
  fullAt: number
}
/** 切回缓存的会话：缓存超过这么久就整页重读一次（解析规则更新、记录被改写都能跟上），之内只增量读，快速来回切换不重复全量读。 */
const REVALIDATE_MS = 10_000
let fullAt = 0
/** 这次读取是整页重读：结果回来后替换掉正在显示的缓存。 */
let replacing = false
const sessionCache = new TerminalSessionCache<CachedSession>()

function saveView() {
  if (!loadedSession || offset === undefined) return
  const weight = items.value.reduce((sum, item) => sum + ('text' in item ? item.text.length + (item.kind === 'user' ? (item.images ?? []).join('').length : 0) :
    item.kind === 'image' ? item.src.length : item.kind === 'tool' ? JSON.stringify(item.input).length + (item.result?.content.length || 0) : 0) + 128, 0)
  sessionCache.set(loadedSession, { items: items.value, offset, start, scrollTop: scroller.value?.scrollTop || 0,
    atBottom: nearBottom(), open: openProcesses.value, fullAt }, weight)
}

function activateSession(next: string | undefined) {
  if ((next || '') === loadedSession) return
  saveView()
  reads.reset()
  loadingOlder.value = false
  loadedSession = next || ''
  screen.value = ''
  const cached = next ? sessionCache.get(next) : undefined
  items.value = cached?.items || []
  // 缓存过了阈值：先照样显示，同时整页重读，回来后替换
  replacing = !!cached && Date.now() - cached.fullAt > REVALIDATE_MS
  offset = replacing ? undefined : cached?.offset
  fullAt = cached?.fullAt ?? 0
  start = cached?.start || 0
  openProcesses.value = cached?.open || new Set()
  loading.value = !!next && !cached
  void nextTick(() => {
    if (loadedSession !== next || !next) return
    const el = scroller.value
    if (el) el.scrollTop = cached ? (cached.atBottom ? el.scrollHeight : cached.scrollTop) : 0
    void pullItems()
    void pullScreen()
  })
}

const placeholder = computed(() => `发给「${current.value.name || '终端'}」，回车发送，Shift+回车换行，可粘贴图片`)
const STATUS: Record<string, string> = { busy: '工作中', idle: '空闲', waiting: '等你确认', shell: '在跑命令', closed: '已结束' }
const busy = computed(() => current.value.status === 'busy' || current.value.status === 'shell')
const waiting = computed(() => current.value.status === 'waiting')

/** 运行中每 3 秒读一次终端屏幕，取 CC 状态行里的用时、tokens、思考状态（读一次约 0.4 秒，页面不可见时不读）。 */
const progress = ref('')
let progressTimer = 0
async function pullProgress() {
  const session = current.value
  if (!session.control || !busy.value || document.visibilityState !== 'visible') return
  try {
    const text = (await api.terminalScreen(session.id)).text
    if (current.value.id === session.id) progress.value = parseTerminalStatus(text)
  } catch { /* 读不到就只显示「工作中」 */ }
}
watch([busy, () => current.value.id], ([running]) => {
  clearInterval(progressTimer)
  progress.value = ''
  if (!running) return
  void pullProgress()
  progressTimer = window.setInterval(pullProgress, 3000)
}, { immediate: true })
const turnEnds = computed(() => turnEndKeys(items.value, busy.value))
const blocks = computed(() => buildBlocks(items.value, turnEnds.value))
const openProcesses = ref(new Set<string>())
function toggleProcess(key: string) {
  const next = new Set(openProcesses.value)
  if (!next.delete(key)) next.add(key)
  openProcesses.value = next
}

function nearBottom() {
  const el = scroller.value
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120
}
async function scrollToBottom(force = false) {
  if (!force && !nearBottom()) return
  await nextTick()
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
}

/** 外层切换会话时换成对应记录（有缓存先显示缓存）；会话记录增量读。 */
async function pullItems() {
  const session = current.value
  if (session.id !== loadedSession) { activateSession(session.id); return }
  const ticket = reads.begin(session.id)
  if (!ticket) return
  try {
    const follow = nearBottom()
    const first = offset === undefined
    const requestedOffset = offset
    const page = await api.terminalItems(session.id, first ? {} : { after: offset })
    if (!reads.isCurrent(ticket, current.value.id)) return
    // 记录被缩短/重建时废弃旧视图，不能把新的开头追加到旧缓存尾部。
    if (requestedOffset !== undefined && page.offset < requestedOffset) {
      items.value = []
      start = 0
      openProcesses.value = new Set()
      sessionCache.delete(session.id)
    }
    const refreshed = first && replacing
    if (first) {
      start = page.start ?? 0
      fullAt = Date.now()
      if (replacing) { items.value = []; replacing = false }
    }
    offset = page.offset
    if (page.items.length) {
      appendCompleted(items.value, page.items, () => `t${seq++}`)
      await scrollToBottom((first && !refreshed) || follow)
    }
    // 第一页撑不满一屏时没法往上翻，直接再取一页
    const el = scroller.value
    if (first && el && el.scrollHeight <= el.clientHeight) void loadOlder()
  } catch (error) {
    // 整页重读失败时保留正在显示的缓存，下次轮询再试
    if (reads.isCurrent(ticket, current.value.id) && offset === undefined && !replacing) items.value = []
  } finally { if (reads.finish(ticket)) loading.value = false }
}

/** 旧消息惰性加载：翻到顶部附近时取更早的一页，接在前面，视线停在原处。 */
async function loadOlder() {
  const session = current.value
  const el = scroller.value
  if (!el || !start || loadingOlder.value || el.scrollTop > 200) return
  loadingOlder.value = true
  const generation = reads.generation
  try {
    const page = await api.terminalItems(session.id, { before: start })
    if (generation !== reads.generation || current.value.id !== session.id) return
    if (session.id !== loadedSession) return
    start = page.start ?? 0
    const older: DisplayItem[] = []
    appendCompleted(older, page.items, () => `t${seq++}`)
    const height = el.scrollHeight
    items.value = [...older, ...items.value]
    await nextTick()
    el.scrollTop += el.scrollHeight - height
  } catch (error) { console.warn(errorMessage(error)) } finally {
    if (generation === reads.generation) loadingOlder.value = false
  }
}

async function pullScreen() {
  const session = current.value
  if (!session.control || !waiting.value) return
  try { screen.value = (await api.terminalScreen(session.id)).text } catch (error) { screen.value = errorMessage(error) }
  // 画面和终端一样停在最底下（输入框、确认选项都在那里）
  await nextTick()
  screenBox.value?.scrollTo({ top: screenBox.value.scrollHeight })
}

// 同步恢复缓存，不等待消息请求；按会话 ID 监听也涵盖 /clear、/resume。
watch(() => current.value.id, activateSession, { flush: 'sync' })
watch(waiting, value => { if (value) void pullScreen() })

/** 草稿拆成按顺序粘贴的段：文字，以及标签对应的图片路径。 */
function toPartsOf(item: { text: string; pictures: { tag: string; file: Attachment }[] }): TerminalPart[] {
  const text = item.text
  const byTag = new Map(item.pictures.map(image => [image.tag, image.file.path]))
  const parts: TerminalPart[] = []
  for (const piece of text.split(/(\[Image #\d+\])/)) {
    const path = byTag.get(piece)
    if (path) parts.push({ path })
    else if (piece) parts.push({ text: piece })
  }
  return parts
}

/** 终端组的排队：CC 运行中收到的消息由它自己排队，到下一步插进这一轮；灵网这边把发出去、还没进会话记录的消息列在输入框上方，
 *  会话记录里出现这条用户消息就消失。没发出去的留在原位标「未能发送」，点正文就地改，点重试再发，再失败接着留着。
 *  CC 在等确认（选项框）时打字会落进选项框：先排着，确认完再发。 */
const shownPending = computed(() => pending.value.filter(item => item.session === current.value.id))
const PENDING_STATE: Record<Pending['state'], string> = {
  hold: '等确认完再发', sending: '正在发送…', queued: '排队中', failed: '未能发送', uncertain: '不确定发没发出',
}

async function send(): Promise<void> {
  const session = current.value
  const text = draft.value.trim()
  if (!session.control || !text || uploading.value) return
  const item: Pending = { key: nextPendingKey(), session: session.id, text, pictures: images.value,
    state: waiting.value ? 'hold' : 'sending', requestId: crypto.randomUUID(), since: Date.now() }
  // 先清空输入框，像终端里回车一样立刻发出去
  draft.value = ''
  images.value = []
  pending.value = [...pending.value, item]
  // 改状态要改响应式的那份，界面才跟着变
  const live = pending.value[pending.value.length - 1]!
  if (live.state === 'sending') await deliver(live)
}

/** 发一条排队的消息；重试沿用同一个请求编号，后端去重，不会重复进终端。 */
async function deliver(item: Pending): Promise<void> {
  item.state = 'sending'
  item.since = Date.now()
  try {
    await api.terminalInput(item.session, toPartsOf(item), true, item.requestId)
    item.state = 'queued'
    setTimeout(() => { void pullItems() }, 800)
  } catch (error) {
    // 409 有两种：会话已不在终端里（直接报），或同一请求还在处理、不知道进没进终端（让用户看过终端再决定）。
    const message = errorMessage(error)
    const uncertain = (error as { response?: { status?: number } })?.response?.status === 409 && !message.includes('不在终端')
    item.state = uncertain ? 'uncertain' : 'failed'
    if (!uncertain) ElMessage.error(message)
  }
}

async function retryPending(item: Pending) {
  if (item.state === 'uncertain') {
    try {
      await ElMessageBox.confirm('上次发送中途出错，不确定这条有没有进终端。先看一眼终端：确定没有发出去，再点「重发」。', '可能已经发过', {
        confirmButtonText: '重发', cancelButtonText: '不发了', type: 'warning',
      })
    } catch { return }
    item.requestId = crypto.randomUUID()
  }
  if (waiting.value) { item.state = 'hold'; return }
  await deliver(item)
}
function dropPending(item: Pending) {
  for (const image of item.pictures) URL.revokeObjectURL(image.preview)
  pending.value = pending.value.filter(other => other !== item)
}

/** 就地修改未能发送的消息；改了正文就是另一条提交，换新的请求编号。 */
const editingPending = ref(0)
const pendingDraft = ref('')
function editPending(item: Pending) {
  if (item.state !== 'failed' && item.state !== 'hold') return
  editingPending.value = item.key
  pendingDraft.value = item.text
  void nextTick(() => scroller.value?.parentElement?.querySelector<HTMLTextAreaElement>('.queued-edit')?.focus())
}
function savePending(item: Pending) {
  if (editingPending.value !== item.key) return
  editingPending.value = 0
  const text = pendingDraft.value.trim()
  if (!text || text === item.text) return
  item.text = text
  item.requestId = crypto.randomUUID()
}
function onPendingKey(event: KeyboardEvent, item: Pending) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); savePending(item) }
  else if (event.key === 'Escape') { event.preventDefault(); editingPending.value = 0 }
}

/** 会话记录里出现了这条用户消息：CC 已收下，从排队里拿掉。图片标签 CC 会换成自己的，比对时去掉。 */
const plain = (text: string) => text.replace(/\[Image #\d+\]/g, '').replace(/\s+/g, '')
// 消息是原地追加的，按用户消息条数监听
const userTexts = computed(() => items.value.filter(item => item.kind === 'user').slice(-20).map(item => plain((item as { text: string }).text)))
watch([userTexts, () => pending.value.map(item => item.state).join()], ([users]) => {
  for (const item of pending.value) {
    if (item.state !== 'queued' || item.session !== loadedSession) continue
    const head = plain(item.text).slice(0, 40)
    if (users.some(text => text.includes(head))) dropPending(item)
  }
})
// 等确认结束：排着的接着发
watch(waiting, value => {
  if (value) return
  for (const item of pending.value) if (item.state === 'hold' && item.session === current.value.id) void deliver(item)
})
// 兜底：进了终端、会话已空闲半分钟还没对上记录（如被 CC 当命令吃掉），不再挂着
watch(() => current.value.status, () => {
  if (busy.value || waiting.value) return
  const now = Date.now()
  for (const item of pending.value) if (item.state === 'queued' && item.session === current.value.id && now - item.since > 30_000) dropPending(item)
})

function clearImages() {
  for (const image of images.value) URL.revokeObjectURL(image.preview)
  images.value = []
}

/** 和终端里粘贴图片一样：在光标处插入 [Image #n]，图片同时传到本机。 */
async function addImages(files: File[]) {
  const pictures = files.filter(file => file.type.startsWith('image/'))
  if (!pictures.length) return false
  const el = input.value?.textarea
  let at = el ? el.selectionStart : draft.value.length
  uploading.value = true
  try {
    const saved = await api.uploadFiles(pictures)
    saved.forEach((file, index) => {
      const tag = `[Image #${images.value.length + 1}]`
      images.value.push({ tag, file, preview: URL.createObjectURL(pictures[index]!) })
      draft.value = draft.value.slice(0, at) + tag + draft.value.slice(at)
      at += tag.length
    })
    await nextTick()
    el?.focus()
    el?.setSelectionRange(at, at)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { uploading.value = false }
  return true
}

function onPaste(event: ClipboardEvent) {
  const files = [...(event.clipboardData?.files ?? [])]
  if (files.some(file => file.type.startsWith('image/'))) {
    event.preventDefault()
    void addImages(files)
  }
}

function onDrop(event: DragEvent) {
  void addImages([...(event.dataTransfer?.files ?? [])])
}

function removeImage(tag: string) {
  const image = images.value.find(item => item.tag === tag)
  if (image) URL.revokeObjectURL(image.preview)
  images.value = images.value.filter(item => item.tag !== tag)
  draft.value = draft.value.replace(tag, '')
}

async function press(key: TerminalKey) {
  const session = current.value
  if (!session.control) return
  try {
    await api.terminalKey(session.id, key)
    setTimeout(() => { void pullScreen() }, 500)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 和终端里一样：回车发送，Shift+回车换行，输入框空着时 Esc 打断；输入法选字时的按键不算。 */
function onKey(event: Event | KeyboardEvent) {
  if (!('key' in event)) return
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    if (event.repeat) return
    void send()
  } else if (event.key === 'Escape' && !draft.value && (busy.value || waiting.value)) {
    event.preventDefault()
    void press('esc')
  }
}

/** cc 弹出的选项（权限确认、提问）：从终端画面认出最后一组编号选项和上面的问题，弹成卡片；认不出就直接给画面。 */
const choice = computed(() => {
  if (!waiting.value || !screen.value) return null
  const lines = screen.value.split('\n').map(line => line.replace(/^[\s│┃|]+|[\s│┃|]+$/g, ''))
  const tail = Math.max(0, lines.length - 40)
  let first = -1
  for (let i = lines.length - 1; i >= tail; i--) if (/^(❯\s*)?1\.\s+\S/.test(lines[i]!)) { first = i; break }
  if (first < 0) return null
  const options: { key: TerminalKey; label: string; selected: boolean }[] = []
  for (let i = first, n = 1; i < lines.length && n <= 9; i++) {
    const match = lines[i]!.match(/^(❯\s*)?(\d+)\.\s+(.+)$/)
    if (match && Number(match[2]) === n) {
      options.push({ key: String(n) as TerminalKey, label: match[3]!.trim(), selected: !!match[1] })
      n++
    }
  }
  const question: string[] = []
  for (let i = first - 1; i >= tail && question.length < 4; i--) {
    const line = lines[i]!.trim()
    if (!line) continue
    if (/^[─━═╌┄╭╮╰╯\-—]+$/.test(line)) break
    question.unshift(line)
  }
  return options.length ? { question: question.join('\n'), options } : null
})

onMounted(async () => {
  await pullItems()
  timers = [
    window.setInterval(pullItems, 1500),
    window.setInterval(pullScreen, 2000),
  ]
})
onBeforeUnmount(() => {
  clearInterval(progressTimer)
  timers.forEach(clearInterval)
  clearImages()
})
</script>

<template>
  <div class="terminal">
    <div ref="scroller" v-loading="loading" class="messages" @scroll.passive="loadOlder">
      <StickyPrompt :scroller="scroller" />
      <div v-if="loadingOlder" class="older">加载更早的消息…</div>
      <template v-for="block in blocks" :key="block.key">
        <div v-if="'steps' in block" class="process">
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
        <ToolGroup v-else-if="'run' in block" :steps="block.run" />
        <MessageItem v-else :item="block.item" :turn-end="turnEnds.has(block.item.key)" :running="busy" />
      </template>
      <div v-if="busy" class="working">
        <span class="spinner" /><span class="progress">{{ [currentStep(items) || STATUS[session.status], progress].filter(Boolean).join(' · ') }}</span>
        <button v-if="session.control" class="stop" title="打断（同终端里按 Esc）" @click="press('esc')">停止</button>
      </div>
    </div>

    <template v-if="session.control && waiting">
      <div v-if="choice" class="choice">
        <div v-if="choice.question" class="choice-question">{{ choice.question }}</div>
        <div class="choice-options">
          <button v-for="option in choice.options" :key="option.key" class="choice-option" :class="{ selected: option.selected }" @click="press(option.key)">
            {{ option.label }}
          </button>
        </div>
      </div>
      <div v-else ref="screenBox" class="screen">
        <pre>{{ screen || '读取终端画面…' }}</pre>
      </div>
    </template>

    <footer v-if="session.control" class="composer" @dragover.prevent @drop.prevent="onDrop">
      <div v-if="shownPending.length" class="queue">
        <div v-for="item in shownPending" :key="item.key" class="queued" :class="item.state">
          <span class="queued-mark">↳</span>
          <textarea
            v-if="editingPending === item.key" v-model="pendingDraft" class="queued-edit" rows="3"
            @keydown="onPendingKey($event, item)" @blur="savePending(item)"
          />
          <span
            v-else class="queued-text" :class="{ editable: item.state === 'failed' || item.state === 'hold' }"
            :title="item.state === 'failed' || item.state === 'hold' ? '点击修改' : item.text" @click="editPending(item)"
          >{{ item.text }}</span>
          <span class="queued-state">{{ PENDING_STATE[item.state] }}</span>
          <span v-if="item.state === 'failed' || item.state === 'uncertain' || item.state === 'hold'" class="queued-tools">
            <button v-if="item.state !== 'hold'" title="重新发送" @click="retryPending(item)">重试</button>
            <button title="删除" @click="dropPending(item)">✕</button>
          </span>
        </div>
      </div>
      <div v-if="images.length" class="images">
        <span v-for="image in images" :key="image.tag" class="image-chip" :title="image.file.name">
          <img :src="image.preview" alt="">{{ image.tag }}<button title="去掉" @click="removeImage(image.tag)">✕</button>
        </span>
      </div>
      <el-input
        ref="input" v-model="draft" type="textarea" :autosize="{ minRows: 1, maxRows: 8 }" resize="none"
        :placeholder="placeholder"
        @keydown="onKey" @paste="onPaste"
      />
    </footer>
  </div>
</template>

<style scoped>
.terminal { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: #fff; }
.older { align-self: center; color: #909399; font-size: 12px; }
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; max-width: 920px; }
.messages > * { flex-shrink: 0; }
.process { display: flex; flex-direction: column; gap: 10px; }
.process-head { display: flex; align-items: center; gap: 4px; width: 100%; padding: 4px 0 8px; border: 0; border-bottom: 1px solid #ebeef5; background: none; color: #909399; font: inherit; font-size: 13px; cursor: pointer; text-align: left; }
.process-head:hover { color: #606266; }
.process-head .chevron { font-size: 12px; }
.process-body { display: flex; flex-direction: column; gap: 10px; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
.working .progress { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spinner { width: 12px; height: 12px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
.screen { flex: none; max-height: 40%; max-width: 888px; overflow: auto; margin: 0 16px; border-radius: 8px; background: #1f2329; }
.screen pre { margin: 0; padding: 10px 12px; color: #e5e6eb; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }
.composer { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 8px 16px 14px; max-width: 920px; }
.stop { margin-left: 4px; padding: 1px 8px; border: 1px solid #dcdfe6; border-radius: 10px; background: #fff; color: #606266; font-size: 12px; cursor: pointer; }
.stop:hover { border-color: #f56c6c; color: #f56c6c; }
.choice { flex: none; max-width: 856px; margin: 0 16px 4px; padding: 12px 16px; border: 1px solid #f3d19e; border-radius: 10px; background: #fdf6ec; }
.choice-question { margin-bottom: 10px; font-size: 13px; line-height: 1.6; color: #303133; white-space: pre-wrap; }
.choice-options { display: flex; flex-wrap: wrap; gap: 8px; }
.choice-option { padding: 6px 12px; border: 1px solid #dcdfe6; border-radius: 6px; background: #fff; color: #303133; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.choice-option:hover { border-color: #409eff; color: #409eff; }
.choice-option.selected { border-color: #409eff; }
.queue { display: flex; flex-direction: column; gap: 2px; max-height: 30vh; overflow-y: auto; }
.queued { display: flex; align-items: flex-start; gap: 6px; padding: 3px 8px; border-radius: 6px; background: #f5f7fa; font-size: 13px; color: #606266; }
.queued-mark { flex: none; color: #c0c4cc; }
.queued-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queued-text.editable { cursor: text; }
.queued-edit { flex: 1; min-width: 0; font: inherit; border: 1px solid #409eff; border-radius: 4px; padding: 2px 6px; outline: none; resize: vertical; }
.queued-state { flex: none; color: #909399; font-size: 12px; }
.queued.failed, .queued.uncertain { background: #fef0f0; }
.queued.failed .queued-state, .queued.uncertain .queued-state { color: #f56c6c; }
.queued-tools { flex: none; display: flex; gap: 2px; }
.queued-tools button { border: 0; background: none; color: #909399; font: inherit; font-size: 12px; cursor: pointer; padding: 0 4px; }
.queued-tools button:hover { color: #409eff; }
.images { display: flex; flex-wrap: wrap; gap: 6px; }
.image-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 2px; border: 1px solid #dcdfe6; border-radius: 6px; background: #f5f7fa; font-size: 12px; color: #606266; }
.image-chip img { width: 28px; height: 28px; object-fit: cover; border-radius: 4px; }
.image-chip button { border: 0; background: none; color: #909399; cursor: pointer; padding: 0 2px; }
@keyframes spin { to { transform: rotate(360deg) } }
@media (max-width: 768px) {
  .messages { padding: 12px; }
  .screen { margin: 0 12px; }
  .choice { margin: 0 12px 4px; }
  .composer { padding: 8px 12px 12px; }
}
</style>
