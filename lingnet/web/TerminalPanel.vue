<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type Attachment, type TerminalKey, type TerminalPart, type TerminalSession, type TerminalBackendInfo } from './api'
import type { DisplayItem } from './chat/display'
import MessageItem from './chat/MessageItem.vue'
import { formatStamp } from './chat/time'
import ToolGroup from './chat/ToolGroup.vue'
import { appendCompleted, buildBlocks, turnEndKeys } from './chat/transcript'
import { provideFeedback } from './chat/feedback'
import { TerminalSubmission } from './terminalSubmission'
import { TerminalReadGate } from './terminalReadGate'
import { TerminalSessionCache } from './terminalSessionCache'

/** 两个显式版本共享消息界面：普通版连接本地 CC，iTerm2 版镜像其标签。
 *  从这里新建、或给已结束会话发消息，都在本机后台启动 CC，不在 iTerm2 开标签。 */
const api = useApi()
const PID_KEY = 'lingnet:terminal:pid'

const available = ref(true)
const backend = ref<TerminalBackendInfo>()
const newSessionTitle = '在节点工作目录后台启动 Claude Code，输入第一个问题后发送'
const sessions = ref<TerminalSession[]>([])
const removedIds = new Set<string>()
const pid = ref<number | null>(Number(readStorage(PID_KEY)) || null)
const current = computed(() => sessions.value.find(s => s.pid === pid.value) ?? null)
// 终端里的 CC 会话就是 Claude Code 会话记录，消息同样可以点赞点踩。
provideFeedback('claude-code', computed(() => current.value?.session_id || null))
/** 列表三组，各有一种排序：
 *  运行中——手动开的、还在终端里的，顺序同终端标签（iTerm2 标签栏 / 普通版按开启先后），不显示时间；
 *  已结束——手动开的、进程已退出的，按结束时间倒序，默认收起；
 *  自动 / 委托——程序拉起的，不论死活，默认收起。来源决定是不是手动，运行状态只决定状态点颜色。 */
type GroupKey = 'running' | 'ended' | 'automated'
const groupOf = (s: TerminalSession): GroupKey => !s.manual ? 'automated' : s.history ? 'ended' : 'running'
const GROUP_LABEL: Record<GroupKey, string> = { running: '运行中', ended: '已结束', automated: '自动 / 委托' }
const opened = ref(new Set<GroupKey>(['running']))
/** 已结束、自动组展开后只列最近几条，往下点「更多」再加。 */
const PAGE = 10
const shown = ref<Record<GroupKey, number>>({ running: Infinity, ended: PAGE, automated: PAGE })
const sessionGroups = computed(() => (['running', 'ended', 'automated'] as GroupKey[]).map(key => {
  const all = sessions.value.filter(s => groupOf(s) === key)
  const expanded = opened.value.has(key) || (!!current.value && groupOf(current.value) === key)
  let items = expanded ? all.slice(0, shown.value[key]) : []
  // 选中的那条排在后面也要露出来
  if (expanded && current.value && groupOf(current.value) === key && !items.includes(current.value)) items = [...items, current.value]
  return { key, label: GROUP_LABEL[key], count: all.length, expanded, all, items, more: expanded ? all.length - items.length : 0 }
}).filter(group => group.count))
function showMore(key: GroupKey) {
  shown.value = { ...shown.value, [key]: shown.value[key] + PAGE * 2 }
}
function toggleGroup(key: GroupKey) {
  const next = new Set(opened.value)
  if (!next.delete(key)) next.add(key)
  opened.value = next
}
const items = ref<DisplayItem[]>([])
const loading = ref(false)
const draft = ref('')
const sending = ref(false)
const submission = new TerminalSubmission()
const reads = new TerminalReadGate()
/** 草稿里的图片：标签 [Image #n] → 已传到本机的文件；发送时文字与图片路径按顺序分段粘贴，Claude Code 把路径转成自己的图片标签。 */
const images = ref<{ tag: string; file: Attachment; preview: string }[]>([])
const uploading = ref(false)
const input = ref<{ textarea?: HTMLTextAreaElement }>()
/** 窄屏（手机）：会话列表改成顶部下拉，内容占满整宽。 */
const narrow = ref(false)
let media: MediaQueryList | undefined
const syncNarrow = () => { narrow.value = !!media?.matches }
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
}
const sessionCache = new TerminalSessionCache<CachedSession>()

function saveView() {
  if (!loadedSession || offset === undefined || removedIds.has(loadedSession)) return
  const weight = items.value.reduce((sum, item) => sum + ('text' in item ? item.text.length + (item.kind === 'user' ? (item.images ?? []).join('').length : 0) :
    item.kind === 'image' ? item.src.length : item.kind === 'tool' ? JSON.stringify(item.input).length + (item.result?.content.length || 0) : 0) + 128, 0)
  sessionCache.set(loadedSession, { items: items.value, offset, start, scrollTop: scroller.value?.scrollTop || 0,
    atBottom: nearBottom(), open: openProcesses.value }, weight)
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
  offset = cached?.offset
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

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 隐私模式下忽略 */ }
}

const placeholder = computed(() => {
  const session = current.value
  if (!session) return creating.value ? '正在新开终端…' : '新会话：输入第一个问题，回车后新开终端并发送'
  if (session.history) return '会话已结束，发消息会在后台恢复它接着聊'
  return session.control ? `发给「${session.name || '终端'}」，回车发送，Shift+回车换行，可粘贴图片` : '这个会话不在终端里，只能查看'
})
const STATUS: Record<string, string> = { busy: '工作中', idle: '空闲', waiting: '等你确认', shell: '在跑命令', closed: '已结束' }
const busy = computed(() => current.value?.status === 'busy' || current.value?.status === 'shell')
const waiting = computed(() => current.value?.status === 'waiting')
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

async function refreshList() {
  try {
    const result = await api.terminals()
    available.value = result.available
    backend.value = result.backend
    const selectedId = current.value?.session_id
    sessions.value = result.items.filter(s => !removedIds.has(s.session_id))
    // 进程退出转为历史后，继续停留在同一条会话，不跳到其他机器人。
    const selected = sessions.value.find(s => s.session_id === selectedId)
    if (selected && selected.pid !== pid.value) select(selected.pid)
    if (!current.value && !composingNew.value && sessions.value.length) select(sessions.value[0]!.pid)
  } catch (error) { console.warn(errorMessage(error)) }
}

function select(next: number) {
  composingNew.value = false
  pid.value = next
  writeStorage(PID_KEY, String(next))
}

async function sessionAction(command: string, session: TerminalSession) {
  if (command === 'copy-id' || command === 'copy-cwd') {
    try {
      await navigator.clipboard.writeText(command === 'copy-id' ? session.session_id : session.cwd)
      ElMessage.success(command === 'copy-id' ? '已复制会话 ID' : '已复制工作目录')
    } catch { ElMessage.error('复制失败，请检查浏览器剪贴板权限') }
    return
  }
  if (command !== 'delete') return
  try {
    await ElMessageBox.confirm(`从灵网列表删除「${session.name || session.session_id}」？CC 本地历史会保留${session.history ? '。' : '，运行中的 CC 会继续运行。'}`,
      '删除会话', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' })
  } catch { return }
  try {
    await api.terminalDelete(session.session_id)
    removedIds.add(session.session_id)
    sessionCache.delete(session.session_id)
    sessions.value = sessions.value.filter(s => s.session_id !== session.session_id)
    if (pid.value === session.pid) {
      pid.value = null
      reads.reset()
      loadedSession = ''
      items.value = []
      screen.value = ''
      draft.value = ''
      clearImages()
      writeStorage(PID_KEY, '')
    }
    await refreshList()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

const renaming = ref('')
const renameDraft = ref('')
const renameInput = ref<HTMLInputElement>()
const savingName = ref(false)
async function startRename(session: TerminalSession) {
  if (savingName.value) return
  renaming.value = session.session_id
  renameDraft.value = session.name || ''
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
}
function cancelRename() {
  if (!savingName.value) renaming.value = ''
}
function onRenameKey(event: KeyboardEvent) {
  // 中文输入法的回车先交给选字，不能误保存名称。
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' || event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Enter') void saveName()
    else cancelRename()
  }
}
async function saveName() {
  const id = renaming.value
  if (!id || savingName.value) return
  const name = renameDraft.value.trim()
  const session = sessions.value.find(s => s.session_id === id)
  if (!name || name === session?.name) { cancelRename(); return }
  savingName.value = true
  try {
    const result = await api.terminalRename(id, name)
    sessions.value.forEach(s => { if (s.session_id === id) s.name = result.name })
    renaming.value = ''
  } catch (error) { ElMessage.error(errorMessage(error)) }
  finally { savingName.value = false }
}

/** 选中的进程换了会话（/clear、/resume）也跟着换；会话记录增量读。 */
async function pullItems() {
  const session = current.value
  if (!session) return
  if (session.session_id !== loadedSession) { activateSession(session.session_id); return }
  const ticket = reads.begin(session.session_id)
  if (!ticket) return
  try {
    const follow = nearBottom()
    const first = offset === undefined
    const requestedOffset = offset
    const page = await api.terminalItems(session.session_id, first ? {} : { after: offset })
    if (!reads.isCurrent(ticket, current.value?.session_id || '')) return
    // 记录被缩短/重建时废弃旧视图，不能把新的开头追加到旧缓存尾部。
    if (requestedOffset !== undefined && page.offset < requestedOffset) {
      items.value = []
      start = 0
      openProcesses.value = new Set()
      sessionCache.delete(session.session_id)
    }
    if (first) start = page.start ?? 0
    offset = page.offset
    if (page.items.length) {
      appendCompleted(items.value, page.items, () => `t${seq++}`)
      await scrollToBottom(first || follow)
    }
    // 第一页撑不满一屏时没法往上翻，直接再取一页
    const el = scroller.value
    if (first && el && el.scrollHeight <= el.clientHeight) void loadOlder()
  } catch (error) {
    if (reads.isCurrent(ticket, current.value?.session_id || '') && offset === undefined) items.value = []
  } finally { if (reads.finish(ticket)) loading.value = false }
}

/** 旧消息惰性加载：翻到顶部附近时取更早的一页，接在前面，视线停在原处。 */
async function loadOlder() {
  const session = current.value
  const el = scroller.value
  if (!session || !el || !start || loadingOlder.value || el.scrollTop > 200) return
  loadingOlder.value = true
  const generation = reads.generation
  try {
    const page = await api.terminalItems(session.session_id, { before: start })
    if (generation !== reads.generation || current.value?.session_id !== session.session_id) return
    if (session.session_id !== loadedSession) return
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

/** 先编辑第一个问题，发送时由所选版本创建终端并启动 CC，再发送并选中。 */
const composingNew = ref(false)
/** 新会话的第一个问题已发出、还在开终端（新建请求要等 CC 启动，可能几十秒）：先把问题显示出来，开好后自动切过去。 */
const creating = ref<{ text: string; ts: number } | null>(null)
/** 给已结束会话发的消息：后台恢复 CC 要十几秒，先显示出来。 */
const resuming = ref<{ session: string; text: string; ts: number } | null>(null)
function startNew() {
  saveView()
  reads.reset()
  loading.value = false
  loadingOlder.value = false
  composingNew.value = true
  pid.value = null
  items.value = []
  loadedSession = ''
  void nextTick(() => input.value?.textarea?.focus())
}

async function pullScreen() {
  const session = current.value
  if (!session?.control || !waiting.value) return
  try { screen.value = (await api.terminalScreen(session.session_id)).text } catch (error) { screen.value = errorMessage(error) }
  // 画面和终端一样停在最底下（输入框、确认选项都在那里）
  await nextTick()
  screenBox.value?.scrollTo({ top: screenBox.value.scrollHeight })
}

// 同步恢复缓存，不等待消息请求；按会话 ID 监听也涵盖 /clear、/resume。
watch(() => current.value?.session_id, activateSession, { flush: 'sync' })
watch(waiting, value => { if (value) void pullScreen() })

/** 草稿拆成按顺序粘贴的段：文字，以及标签对应的图片路径。 */
function toParts(text: string): TerminalPart[] {
  const byTag = new Map(images.value.map(image => [image.tag, image.file.path]))
  const parts: TerminalPart[] = []
  for (const piece of text.split(/(\[Image #\d+\])/)) {
    const path = byTag.get(piece)
    if (path) parts.push({ path })
    else if (piece) parts.push({ text: piece })
  }
  return parts
}

async function send(): Promise<void> {
  let uncertain = false
  const session = current.value
  const text = draft.value.trim()
  if ((!session && !composingNew.value) || !text || sending.value || uploading.value || (!session && creating.value)) return
  const parts = toParts(text)
  const attempt = submission.begin(session?.session_id || 'new', parts)
  if (!attempt) return
  // 先清空输入框，像终端里回车一样立刻发出去；失败再把原文放回来（重试沿用同一个请求身份，不会重复发）。
  draft.value = ''
  const pictures = images.value
  images.value = []
  sending.value = !!session
  let success = false
  try {
    if (session) {
      if (session.history) resuming.value = { session: session.session_id, text, ts: Date.now() }
      await api.terminalInput(session.session_id, parts, true, attempt.requestId)
    }
    else {
      creating.value = { text, ts: Date.now() }
      const created = await api.terminalCreate(parts, attempt.requestId)
      await refreshList()
      if (composingNew.value) select(created.pid)
    }
    success = true
    for (const image of pictures) URL.revokeObjectURL(image.preview)
    setTimeout(() => { void refreshList(); void pullItems() }, 800)
  } catch (error) {
    if (!draft.value) {
      draft.value = text
      images.value = pictures
    }
    uncertain = (error as { response?: { status?: number } })?.response?.status === 409
    if (!uncertain) ElMessage.error(errorMessage(error))
  } finally {
    submission.finish(attempt, success)
    sending.value = false
    if (!session) creating.value = null
    resuming.value = null
  }
  // 上次发送中途出错、不知道进没进终端：让用户看过终端再决定，确定没发出去就换新编号重发
  if (uncertain) {
    try {
      await ElMessageBox.confirm('上次发送中途出错，不确定这条有没有进终端。先看一眼终端：确定没有发出去，再点「重发」。', '可能已经发过', {
        confirmButtonText: '重发', cancelButtonText: '不发了', type: 'warning',
      })
    } catch { return }
    submission.renew()
    await send()
  }
}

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
  if (!session) return
  try {
    await api.terminalKey(session.session_id, key)
    setTimeout(() => { void pullScreen(); void refreshList() }, 500)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 和终端里一样：回车发送，Shift+回车换行，输入框空着时 Esc 打断；输入法选字时的按键不算。 */
function onKey(event: Event | KeyboardEvent) {
  if (!('key' in event)) return
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    if (event.repeat || sending.value) return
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

function ago(ms: number) {
  return ms ? formatStamp(ms) : ''
}

onMounted(async () => {
  media = window.matchMedia('(max-width: 768px)')
  syncNarrow()
  media.addEventListener('change', syncNarrow)
  await refreshList()
  await pullItems()
  timers = [
    window.setInterval(refreshList, 3000),
    window.setInterval(pullItems, 1500),
    window.setInterval(pullScreen, 2000),
  ]
})
onBeforeUnmount(() => {
  timers.forEach(clearInterval)
  media?.removeEventListener('change', syncNarrow)
  clearImages()
})
</script>

<template>
  <div class="terminal" :class="{ narrow }">
    <aside v-if="!narrow" class="sessions">
      <button v-if="available" class="new-session" :class="{ active: composingNew }" :title="newSessionTitle" @click="startNew">＋ 新建会话</button>
      <div class="session-list">
        <template v-for="group in sessionGroups" :key="group.key">
          <button class="group-head" @click="toggleGroup(group.key)">
            {{ group.label }} {{ group.count }}<span class="chevron">{{ group.expanded ? '⌄' : '›' }}</span>
          </button>
          <el-dropdown v-for="s in group.items" :key="s.session_id" trigger="contextmenu" class="session-menu"
            @command="(command: string) => sessionAction(command, s)">
          <div class="session" :class="{ active: s.pid === pid }"
            :title="[s.cwd, s.history ? '会话已结束，发消息会在后台恢复' : `进程 ${s.pid}`, s.control || s.history ? '' : '不在终端里（程序拉起的或标签已关），只能查看'].filter(Boolean).join('\n')"
            @click="select(s.pid)"
            @dblclick.prevent="startRename(s)"
          >
            <span class="dot" :class="s.status" :title="STATUS[s.status] || s.status" />
            <input v-if="renaming === s.session_id" :ref="(el: unknown) => { renameInput = el as HTMLInputElement }"
              v-model="renameDraft" class="session-name-input" aria-label="会话名称" maxlength="200" :disabled="savingName"
              @click.stop @dblclick.stop @keydown="onRenameKey" @blur="saveName">
            <span v-else class="session-title">{{ s.name || s.session_id.slice(0, 8) }}</span>
            <span v-if="group.key !== 'running'" class="session-time">{{ ago(s.updated_at) }}</span>
          </div>
          <template #dropdown>
            <el-dropdown-menu class="terminal-context-menu">
              <el-dropdown-item command="copy-id">复制会话 ID</el-dropdown-item>
              <el-dropdown-item command="copy-cwd" :disabled="!s.cwd">复制工作目录</el-dropdown-item>
              <el-dropdown-item command="delete" divided :disabled="sending && s.pid === pid">删除会话</el-dropdown-item>
            </el-dropdown-menu>
          </template>
          </el-dropdown>
          <button v-if="group.more" class="more" @click="showMore(group.key)">更多 {{ group.more }}</button>
        </template>
        <p v-if="!sessions.length" class="empty">{{ available ? '还没有 Claude Code 会话' : backend?.supported === false ? '当前设备绑定的终端版本不可用，请检查部署配置' : '找不到本地 claude 命令，请先安装 Claude Code' }}</p>
      </div>
    </aside>

    <section class="chat">
      <div v-if="narrow" class="picker">
        <el-select :model-value="pid ?? undefined" placeholder="选择终端" class="picker-select" @update:model-value="(value: number) => select(value)">
          <template #prefix><span v-if="current" class="dot" :class="current.status" /></template>
          <el-option-group v-for="group in sessionGroups" :key="group.key" :label="group.label">
            <el-option v-for="s in group.all" :key="s.pid" :value="s.pid" :label="s.name || s.session_id.slice(0, 8)">
              <span class="option"><span class="dot" :class="s.status" />{{ s.name || s.session_id.slice(0, 8) }}<span v-if="group.key !== 'running'" class="session-time">{{ ago(s.updated_at) }}</span></span>
            </el-option>
          </el-option-group>
        </el-select>
        <button v-if="available" class="new-icon" :class="{ active: composingNew }" :title="newSessionTitle" @click="startNew">＋</button>
      </div>
      <div ref="scroller" v-loading="loading" class="messages" @scroll.passive="loadOlder">
        <div v-if="loadingOlder" class="older">加载更早的消息…</div>
        <div v-if="!current && !composingNew && !loading" class="welcome">
          <strong>终端</strong>
          <p>{{ sessions.length ? '左边选一个会话接着聊，或点「新建会话」。' : '还没有会话，点左上角「新建会话」开一个。' }}</p>
          <p class="muted">这里看到和发出的，就是本机终端里那个 Claude Code 会话本身。</p>
        </div>
        <template v-if="composingNew && creating">
          <MessageItem :item="{ key: 'creating', kind: 'user', text: creating.text, ts: creating.ts }" />
          <div class="working"><span class="spinner" />正在新开终端，启动后自动发送…</div>
        </template>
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
          <MessageItem v-else :item="block.item" :turn-end="turnEnds.has(block.item.key)" :running="busy" />
        </template>
        <template v-if="resuming && current?.session_id === resuming.session">
          <MessageItem :item="{ key: 'resuming', kind: 'user', text: resuming.text, ts: resuming.ts }" />
          <div class="working"><span class="spinner" />正在后台恢复会话，启动后自动发送…</div>
        </template>
        <div v-if="busy" class="working">
          <span class="spinner" />{{ STATUS[current!.status] }}…
          <button v-if="current!.control" class="stop" title="打断（同终端里按 Esc）" @click="press('esc')">停止</button>
        </div>
      </div>

      <div v-if="current && waiting && choice" class="choice">
        <div v-if="choice.question" class="choice-question">{{ choice.question }}</div>
        <div class="choice-options">
          <button v-for="option in choice.options" :key="option.key" class="choice-option" :class="{ selected: option.selected }" @click="press(option.key)">
            {{ option.label }}
          </button>
        </div>
      </div>
      <div v-else-if="current && waiting && current.control" ref="screenBox" class="screen">
        <pre>{{ screen || '读取终端画面…' }}</pre>
      </div>

      <footer v-if="current || composingNew" class="composer" @dragover.prevent @drop.prevent="onDrop">
        <div v-if="images.length" class="images">
          <span v-for="image in images" :key="image.tag" class="image-chip" :title="image.file.name">
            <img :src="image.preview" alt="">{{ image.tag }}<button title="去掉" @click="removeImage(image.tag)">✕</button>
          </span>
        </div>
        <el-input
          ref="input" v-model="draft" type="textarea" :autosize="{ minRows: 1, maxRows: 8 }" resize="none"
          :disabled="sending || (!current && !!creating) || (!!current && !current.control && !current.history)" :placeholder="placeholder"
          @keydown="onKey" @paste="onPaste"
        />
      </footer>
    </section>
  </div>
</template>

<style scoped>
.terminal { flex: 1; min-height: 0; display: flex; background: #fff; }
.sessions { width: 220px; flex: none; display: flex; flex-direction: column; border-right: 1px solid #e4e7ed; background: #fafbfc; min-height: 0; }
.session-list { flex: 1; overflow-y: auto; padding: 8px; }
.session-menu { display: block; }
:global(.terminal-context-menu) { width: max-content; }
.session { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; }
.session:hover { background: #f0f2f5; }
.session.active { background: #e8f1fd; }
.session-title { flex: 1; min-width: 0; color: #303133; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.session-name-input { flex: 1; min-width: 0; width: 0; font: inherit; line-height: inherit; color: #303133; border: 1px solid #409eff; border-radius: 3px; padding: 0 3px; outline: none; background: white; }
.session-time { flex: none; color: #909399; font-variant-numeric: tabular-nums; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: #c0c4cc; }
.dot.busy, .dot.shell { background: #e6a23c; animation: pulse 1.2s ease-in-out infinite; }
.dot.waiting { background: #f56c6c; }
.dot.idle { background: #67c23a; }
.new-session { flex: none; margin: 8px 8px 0; padding: 5px 8px; border: 1px dashed #dcdfe6; border-radius: 5px; background: none; color: #606266; font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.new-session:hover { border-color: #409eff; color: #409eff; }
.new-icon { flex: none; width: 32px; border: 1px solid #dcdfe6; border-radius: 4px; background: #fff; color: #606266; font-size: 16px; cursor: pointer; }
.new-session.active, .new-icon.active { border-color: #409eff; color: #409eff; background: #e8f1fd; }
.group-head { display: flex; align-items: center; gap: 4px; width: 100%; margin-top: 6px; padding: 5px 8px; border: 0; border-top: 1px solid #ebeef5; background: none; color: #909399; font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
.group-head:hover { color: #606266; }
.more { display: block; width: 100%; padding: 4px 8px 4px 21px; border: 0; background: none; color: #909399; font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.more:hover { color: #409eff; }
.older { align-self: center; color: #909399; font-size: 12px; }
.welcome { margin: auto; text-align: center; color: #606266; font-size: 13px; line-height: 1.7; }
.welcome strong { font-size: 18px; color: #303133; }
.welcome .muted { color: #909399; font-size: 12px; }
.empty { color: #909399; font-size: 12px; text-align: center; }
.chat { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; max-width: 920px; }
.messages > * { flex-shrink: 0; }
.process { display: flex; flex-direction: column; gap: 10px; }
.process-head { display: flex; align-items: center; gap: 4px; width: 100%; padding: 4px 0 8px; border: 0; border-bottom: 1px solid #ebeef5; background: none; color: #909399; font: inherit; font-size: 13px; cursor: pointer; text-align: left; }
.process-head:hover { color: #606266; }
.process-head .chevron { font-size: 12px; }
.process-body { display: flex; flex-direction: column; gap: 10px; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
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
.narrow .choice { margin: 0 12px 4px; }
.images { display: flex; flex-wrap: wrap; gap: 6px; }
.image-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 2px; border: 1px solid #dcdfe6; border-radius: 6px; background: #f5f7fa; font-size: 12px; color: #606266; }
.image-chip img { width: 28px; height: 28px; object-fit: cover; border-radius: 4px; }
.image-chip button { border: 0; background: none; color: #909399; cursor: pointer; padding: 0 2px; }
.picker { flex: none; display: flex; gap: 6px; padding: 8px 12px 0; }
.picker-select { flex: 1; min-width: 0; }
.option { display: flex; align-items: center; gap: 6px; }
.option .session-time { margin-left: auto; padding-left: 12px; }
.narrow .messages { padding: 12px; }
.narrow .screen { margin: 0 12px; }
.narrow .composer { padding: 8px 12px 12px; }
@keyframes spin { to { transform: rotate(360deg) } }
@keyframes pulse { 50% { opacity: .35 } }
</style>
