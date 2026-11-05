<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type Attachment, type OutboxItem, type QueuePlan as QueuePlanState, type Session, type TerminalKey } from './api'
import type { DisplayItem } from './chat/display'
import MessageItem from './chat/MessageItem.vue'
import { ComposerDraft, type DraftFile } from './chat/composerDraft'
import { localImageUrl } from './chat/localFiles'
import PromptRail from './chat/PromptRail.vue'
import QueuedText from './chat/QueuedText.vue'
import StickyPrompt from './chat/StickyPrompt.vue'
import ToolGroup from './chat/ToolGroup.vue'
import { appendCompleted, buildBlocks, turnEndKeys } from './chat/transcript'
import { provideFeedback } from './chat/feedback'
import { currentStep, parseTerminalStatus } from './chat/progress'
import { TerminalReadGate } from './terminalReadGate'
import { queuedAt, queuedTip } from './chat/time'
import { useQueueDrag } from './chat/queueDrag'
import QueuePlan from './chat/QueuePlan.vue'
import QueuedComments from './chat/QueuedComments.vue'
import { useLongPress } from './longPress'
import { useStickToBottom } from './chat/stickToBottom'
import { TerminalSessionCache } from './terminalSessionCache'

/** 终端组、自动组的一个 CC 会话：增量读会话记录；终端组（control）能发消息、按键，自动组只读。 */
const props = defineProps<{ session: Session }>()
/** 终端会话草稿的存储键前缀，和网页会话（claude-code）分开 */
const DRAFT_AI = 'terminal'
const draftKey = (id: string) => `lingnet:chat:${DRAFT_AI}:draft:${id}`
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
/** 草稿按会话各存一份（同网页会话）：文字和已上传的图片都落到本机浏览器；切换会话换成那个会话的草稿。 */
const savedDraft = new ComposerDraft({
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: key => localStorage.removeItem(key),
})
/** 本页记着的各会话草稿图片（带本地预览）；刷新后从浏览器里存的那份恢复、预览从灵网重新取 */
const draftImages = new Map<string, typeof images.value>()
let draftSession = ''
/** 从灵网取回的预览在缓存里共用，不能收；只收本页粘贴时建的 */
const shared = new Set<string>()
const release = (url: string) => { if (url && !shared.has(url)) URL.revokeObjectURL(url) }
const fromSaved = (files: DraftFile[]) => files.filter(f => f.tag).map(f => {
  const image = reactive({ tag: f.tag!, file: f as Attachment, preview: '' })
  localImageUrl(api, f.path).then(url => { shared.add(url); image.preview = url }).catch(() => {})
  return image
})
watch(() => current.value.id, id => {
  if (draftSession) draftImages.set(draftSession, images.value)
  draftSession = id
  draft.value = savedDraft.activate(DRAFT_AI, id)
  images.value = draftImages.get(id) ?? fromSaved(savedDraft.files)
  inheritDraft()
}, { immediate: true, flush: 'sync' })
watch(images, list => savedDraft.setFiles(list.map(image => ({ ...image.file, tag: image.tag }))), { deep: true, flush: 'sync' })
/** 续流接替、换新后跟到了新会话：新会话还没写草稿，就把旧会话没发出的草稿（文字和图片）带过来。 */
/** 排队条的「评」很少用、不常驻：右键（触屏长按）这条才打开评论框（QueuedComments） */
const commentRefs = new Map<string, InstanceType<typeof QueuedComments>>()
function setCommentsRef(id: string, el: unknown) { if (el) commentRefs.set(id, el as InstanceType<typeof QueuedComments>); else commentRefs.delete(id) }
const queueLongPress = useLongPress()
function openComments(event: MouseEvent, item: { id: string }) {
  queueLongPress.onContextmenu(event)
  const c = commentRefs.get(item.id)
  if (!c || (event.target as HTMLElement).closest('textarea')) return  // 不能评的（已在发送）、正在改字的保留浏览器菜单
  event.preventDefault()
  c.show()
}
function inheritDraft() {
  const replaces = current.value.replaces ?? []
  if (!replaces.length || draft.value || images.value.length) return
  const from = savedDraft.inherit(DRAFT_AI, replaces) || replaces.find(id => draftImages.get(id)?.length) || ''
  if (!from) return
  draft.value = savedDraft.text
  images.value = draftImages.get(from) ?? fromSaved(savedDraft.files)
  draftImages.delete(from)
}
// 接替关系可能比会话 id 晚一步才从记录里认出来
watch(() => current.value.replaces?.join(','), inheritDraft, { flush: 'sync' })
watch(draft, text => savedDraft.update(text), { flush: 'sync' })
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

/** 跟随到底部：往上滚就停止跟随，滚回底部恢复（见 stickToBottom） */
const { following: nearBottom, toBottom: scrollToBottom } = useStickToBottom(scroller)

/** 外层切换会话时换成对应记录（有缓存先显示缓存）；会话记录增量读。 */
async function pullItems() {
  const session = current.value
  if (session.id !== loadedSession) { activateSession(session.id); return }
  const ticket = reads.begin(session.id)
  if (!ticket) return
  try {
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
      // 跟不跟到滚的那一刻再看：请求在路上时用户可能已经往上滚了
      await scrollToBottom(first && !refreshed)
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

/** 终端组发件箱：回车后消息先存进灵网库，由灵网后台一条一条交给 CC——CC 空闲才发下一条，每条各成一轮；
 *  「引导」的那条不等，立刻插进正在跑的这一轮。刷新页面、灵网重启都不丢；会话记录里出现了才从这里消失。 */
const outbox = ref<OutboxItem[]>([])
const failedTurn = ref(false)
let outboxSeq = 0
async function pullOutbox() {
  const session = current.value
  const ticket = ++outboxSeq
  try {
    const view = await api.outbox('claude-code', session.id)
    if (ticket === outboxSeq && session.id === current.value.id) { outbox.value = view.items; failedTurn.value = !!view.failed_turn; plan.value = view.plan ?? null; autoplan.value = !!view.autoplan }
  } catch { /* 下次轮询再取 */ }
}
watch(() => current.value.id, () => { outbox.value = []; failedTurn.value = false; plan.value = null; autoplan.value = false; void pullOutbox() })
/** AI 排程：右键排队列表发起；终端会话不传模型，后端按会话记录里正在用的模型 */
const plan = ref<QueuePlanState | null>(null)
const startPlan = () => outboxAction(async () => { plan.value = await api.planOutbox('claude-code', current.value.id) })
const dismissPlan = () => outboxAction(() => api.dismissPlan('claude-code', current.value.id))
const autoplan = ref(false)
const setAutoplan = (on: boolean) => outboxAction(async () => { autoplan.value = (await api.setAutoplan('claude-code', current.value.id, on)).autoplan })
const planTip = (item: OutboxItem) => {
  const reason = plan.value?.reasons?.[item.id]
  return reason ? `${item.text}\n\nAI 排程：${reason}` : item.text
}

/** 报错停下时只在队首（下一条要发的）标出来，后面的照常显示排队中 */
const heldId = computed(() => failedTurn.value ? outbox.value.find(item => item.state === 'pending' && !item.steer)?.id : undefined)
function outboxState(item: OutboxItem): string {
  if (item.state === 'pending') {
    if (!current.value.control) return '等会话回到终端'
    if (waiting.value) return '等确认完再发'
    if (item.steer) return '正在引导…'
    return item.id === heldId.value ? '报错停下，等继续' : queuedAt(item)
  }
  return { sending: '正在发送…', sent: '已发出', failed: '未能发送，自动重试', uncertain: '不确定发没发出' }[item.state]
}
const editable = (item: OutboxItem) => item.state === 'pending' || item.state === 'failed' || item.state === 'uncertain'

async function send(steer = false): Promise<void> {
  const session = current.value
  const text = draft.value.trim()
  if (!session.control || !text || uploading.value) return
  const attachments = images.value.filter(image => text.includes(image.tag)).map(image => ({ ...image.file, tag: image.tag }))
  const item = { id: crypto.randomUUID().replace(/-/g, ''), channel: 'terminal' as const, text, attachments, steer }
  // 先清空输入框，像终端里回车一样；没存进灵网就把草稿放回去
  const saved = { draft: draft.value, images: images.value }
  draft.value = ''
  images.value = []
  try {
    const row = (await api.addOutbox('claude-code', session.id, item)).item
    if (row && current.value.id === session.id && !outbox.value.some(other => other.id === row.id)) outbox.value = [...outbox.value, row]
    for (const image of saved.images) release(image.preview)
  } catch (error) {
    // 没存进灵网：草稿放回原会话（已切到别的会话就放进那个会话的草稿）
    if (current.value.id === session.id) {
      if (!draft.value) { draft.value = saved.draft; images.value = saved.images }
    } else if (!draftImages.get(session.id)?.length) {
      draftImages.set(session.id, saved.images)
      try {
        if (!localStorage.getItem(draftKey(session.id))) localStorage.setItem(draftKey(session.id), saved.draft)
        localStorage.setItem(draftKey(session.id).replace(':draft:', ':draft-files:'), JSON.stringify(saved.images.map(image => ({ ...image.file, tag: image.tag }))))
      } catch { /* 隐私模式 */ }
    }
    ElMessage.error(errorMessage(error))
  }
}

async function outboxAction(action: () => Promise<unknown>) {
  try { await action() } catch (error) { ElMessage.error(errorMessage(error)) }
  await pullOutbox()
}
const steerItem = (item: OutboxItem) => outboxAction(() => api.editOutbox(item.ai, item.session_id, item.id, { steer: true }))
/** 拖动调整排队顺序 */
const queueDrag = useQueueDrag(outbox, ids => outboxAction(() => api.reorderOutbox(outbox.value[0]!.ai, outbox.value[0]!.session_id, ids)))
const removeItem = (item: OutboxItem) => outboxAction(() => api.removeOutbox(item.ai, item.session_id, item.id))
async function resendItem(item: OutboxItem) {
  try {
    await ElMessageBox.confirm('这条输入到一半出了错，不确定有没有进终端。先看一眼终端：确定没有发出去，再点「重发」。', '可能已经发过', {
      confirmButtonText: '重发', cancelButtonText: '不发了', type: 'warning',
    })
  } catch { return }
  await outboxAction(() => api.resendOutbox(item.ai, item.session_id, item.id))
}

/** 就地修改还没发出去的消息。 */
const editingItem = ref('')
const itemDraft = ref('')
function editItem(item: OutboxItem) {
  if (!editable(item)) return
  editingItem.value = item.id
  itemDraft.value = item.text
  void nextTick(() => scroller.value?.parentElement?.querySelector<HTMLTextAreaElement>('.queued-edit')?.focus())
}
async function saveItem(item: OutboxItem) {
  if (editingItem.value !== item.id) return
  editingItem.value = ''
  const text = itemDraft.value.trim()
  if (!text || text === item.text) return
  await outboxAction(() => api.editOutbox(item.ai, item.session_id, item.id, { text }))
}
function onItemKey(event: KeyboardEvent, item: OutboxItem) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void saveItem(item) }
  else if (event.key === 'Escape') { event.preventDefault(); editingItem.value = '' }
}

function clearImages() {
  for (const image of images.value) release(image.preview)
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
  if (image) release(image.preview)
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
    window.setInterval(pullOutbox, 1500),
  ]
  void pullOutbox()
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
      <PromptRail :scroller="scroller" />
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
      <div v-if="outbox.length" class="queue">
        <QueuePlan :plan="plan" :movable="outbox.filter(queueDrag.movable).length" :auto="autoplan" @start="startPlan" @dismiss="dismissPlan" @auto="setAutoplan">
        <div class="queue-rows">
        <div
          v-for="item in outbox" :key="item.id" class="queued"
          @contextmenu="openComments($event, item)" @touchstart.passive="queueLongPress.onTouchstart" @touchmove.passive="queueLongPress.onTouchmove"
          @touchend="queueLongPress.onTouchend" @click.capture="queueLongPress.onClickCapture"
          :class="[item.state, { movable: queueDrag.movable(item) && outbox.length > 1, lifted: queueDrag.dragging.value === item.id }, queueDrag.side(item) && `drop-${queueDrag.side(item)}`]"
          :draggable="queueDrag.movable(item) && outbox.length > 1 && editingItem !== item.id"
          @dragstart="queueDrag.start($event, item)" @dragover="queueDrag.enter($event, item)"
          @drop="queueDrag.drop($event, item)" @dragend="queueDrag.end"
        >
          <span class="queued-state" :class="{ held: item.id === heldId }" :title="item.error || (item.id === heldId ? '这一轮因 API 报错停下，等续流「继续」正常跑完再发' : item.state === 'pending' && !item.steer ? queuedTip(item) : '')">{{ outboxState(item) }}</span>
          <textarea
            v-if="editingItem === item.id" v-model="itemDraft" class="queued-edit" rows="3"
            @keydown="onItemKey($event, item)" @blur="saveItem(item)"
          />
          <span
            v-else class="queued-text" :class="{ editable: editable(item) }"
            :title="editable(item) ? '点击修改' : planTip(item)" @click="editItem(item)"
          ><QueuedText :text="item.text" :attachments="item.attachments" /></span>
          <span v-if="editable(item)" class="queued-tools">
            <QueuedComments :ref="el => setCommentsRef(item.id, el)" :item="item" @changed="pullOutbox" />
            <button v-if="!item.steer && item.state !== 'uncertain' && busy" title="不等这一轮结束，立刻插进去" @click="steerItem(item)">引导</button>
            <button v-if="item.state === 'uncertain'" title="确定没发出去，重新发送" @click="resendItem(item)">重发</button>
            <button title="删除" @click="removeItem(item)">✕</button>
          </span>
        </div>
        </div>
        </QueuePlan>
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
/* 滚动区撑满到右缘（滚动条、提问竖轴贴着分隔线），里面的消息限宽靠左 */
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
.messages > :not(.prompt-rail) { max-width: 920px; }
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
.queue-rows { display: flex; flex-direction: column; gap: 2px; }
.queued { display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-radius: 6px; background: #f5f7fa; font-size: 13px; color: #606266; }
.queued-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queued-text.editable { cursor: text; }
.queued-edit { flex: 1; min-width: 0; font: inherit; border: 1px solid #409eff; border-radius: 4px; padding: 2px 6px; outline: none; resize: vertical; }
.queued-state { flex: none; padding: 0 6px; border-radius: 4px; background: #e9ecf1; color: #606266; font-size: 12px; line-height: 20px; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
.queued-state.held { background: #fdf6ec; color: #e6a23c; }
.queued.failed, .queued.uncertain { background: #fef0f0; }
.queued.movable { cursor: grab; }
.queued.lifted { opacity: .4; }
.queued.drop-before { box-shadow: 0 -2px 0 #409eff; }
.queued.drop-after { box-shadow: 0 2px 0 #409eff; }
.queued.failed .queued-state, .queued.uncertain .queued-state { background: #fde2e2; color: #f56c6c; }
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
