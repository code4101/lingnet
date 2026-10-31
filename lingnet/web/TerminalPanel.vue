<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type Attachment, type TerminalKey, type TerminalCreating, type TerminalPart, type TerminalSession } from './api'
import type { DisplayItem } from './chat/display'
import MessageItem from './chat/MessageItem.vue'
import { formatStamp } from './chat/time'
import ToolGroup from './chat/ToolGroup.vue'
import { appendCompleted, buildBlocks, turnEndKeys } from './chat/transcript'

/** 终端镜像：本机 iTerm2 里正在运行的 Claude Code 会话，内容按会话记录结构化显示，输入和按键直接送进那个终端。 */
const api = useApi()
const PID_KEY = 'lingnet:terminal:pid'

const available = ref(true)
const sessions = ref<TerminalSession[]>([])
const pid = ref<number | null>(Number(readStorage(PID_KEY)) || null)
const current = computed(() => sessions.value.find(s => s.pid === pid.value) ?? null)
/** 列表与 iTerm2 一致：终端里的按标签顺序；不在终端里的（程序拉起、标签已关）收进「后台」，默认折起。 */
const inTerminal = computed(() => sessions.value.filter(s => !s.background))
const background = computed(() => sessions.value.filter(s => s.background))
const showBackground = ref(false)
const items = ref<DisplayItem[]>([])
const loading = ref(false)
const draft = ref('')
const sending = ref(false)
/** 新会话的第一个问题已发出、后台还在开终端：先把问题显示出来，开好后自动切过去。 */
const creating = ref<{ token: string; text: string; ts: number } | null>(null)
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

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 隐私模式下忽略 */ }
}

const placeholder = computed(() => {
  const session = current.value
  if (!session) return creating.value ? '正在新开终端…' : '新会话：输入第一个问题，回车后新开终端并发送'
  return session.control ? `发给「${session.name || '终端'}」，回车发送，Shift+回车换行，可粘贴图片` : '这个会话不在终端里，只能查看'
})
const STATUS: Record<string, string> = { busy: '工作中', idle: '空闲', waiting: '等你确认', shell: '在跑命令' }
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
    if (creating.value?.token) settleCreating(result.creating ?? [])
    sessions.value = result.items
    if (!current.value && !composingNew.value && sessions.value.length) select(sessions.value[0]!.pid)
  } catch (error) { console.warn(errorMessage(error)) }
}

function settleCreating(list: TerminalCreating[]) {
  const pending = creating.value!
  const entry = list.find(e => e.token === pending.token)
  if (!entry) { creating.value = null; return }
  if (!entry.done) return
  creating.value = null
  if (entry.error) {
    ElMessage.error(entry.error)
    if (!draft.value) draft.value = pending.text
  } else if (entry.pid && composingNew.value) {
    select(entry.pid)
    void pullItems()
  }
}

function select(next: number) {
  composingNew.value = false
  pid.value = next
  writeStorage(PID_KEY, String(next))
}

/** 选中的进程换了会话（/clear、/resume）也跟着换；会话记录增量读。 */
/** 同一时间只拉一次：带大图的记录读得慢，上一次没回来下一次又从同一位置读，同一段就会重复追加。 */
let pulling = ''
async function pullItems() {
  const session = current.value
  if (!session) return
  if (session.session_id === pulling) return
  if (session.session_id !== loadedSession) {
    loadedSession = session.session_id
    offset = undefined
    items.value = []
    openProcesses.value = new Set()
    loading.value = true
  }
  pulling = session.session_id
  const from = offset
  try {
    const follow = nearBottom()
    const first = from === undefined
    const page = await api.terminalItems(session.session_id, first ? {} : { after: from })
    // 换了会话，或这段已被别的请求接上（切走又切回时旧请求才回来），结果作废
    if (session.session_id !== loadedSession || offset !== from) return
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
    if (offset === undefined) items.value = []
  } finally {
    if (pulling === session.session_id) pulling = ''
    loading.value = false
  }
}

/** 旧消息惰性加载：翻到顶部附近时取更早的一页，接在前面，视线停在原处。 */
async function loadOlder() {
  const session = current.value
  const el = scroller.value
  if (!session || !el || !start || loadingOlder.value || el.scrollTop > 200) return
  loadingOlder.value = true
  try {
    const page = await api.terminalItems(session.session_id, { before: start })
    if (session.session_id !== loadedSession) return
    start = page.start ?? 0
    const older: DisplayItem[] = []
    appendCompleted(older, page.items, () => `t${seq++}`)
    const height = el.scrollHeight
    items.value = [...older, ...items.value]
    await nextTick()
    el.scrollTop += el.scrollHeight - height
  } catch (error) { console.warn(errorMessage(error)) } finally { loadingOlder.value = false }
}

/** 新建会话：先输入第一个问题，发送时才新开终端（iTerm2 按默认配置开新标签），启动好后发进去并选中。 */
const composingNew = ref(false)
function startNew() {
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

watch(pid, () => { screen.value = ''; void pullItems(); void pullScreen() })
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

async function send() {
  const session = current.value
  const text = draft.value.trim()
  if ((!session && !composingNew.value) || !text || sending.value || uploading.value || (!session && creating.value)) return
  const parts = toParts(text)
  // 先清空输入框，像终端里回车一样立刻发出去；失败再把原文放回来。
  draft.value = ''
  clearImages()
  if (!session) {
    creating.value = { token: '', text, ts: Date.now() }
    try {
      creating.value.token = (await api.terminalCreate(parts)).token
      void refreshList()
    } catch (error) {
      creating.value = null
      if (!draft.value) draft.value = text
      ElMessage.error(errorMessage(error))
    }
    return
  }
  sending.value = true
  try {
    await api.terminalInput(session.session_id, parts)
    setTimeout(() => { void refreshList(); void pullItems() }, 800)
  } catch (error) {
    if (!draft.value) draft.value = text
    ElMessage.error(errorMessage(error))
  } finally { sending.value = false }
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
function onKey(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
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
    window.setInterval(() => { if (creating.value?.token) void refreshList() }, 1000),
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
      <button v-if="available" class="new-session" :class="{ active: composingNew }" title="新开一个 Claude Code，输入第一个问题后发送" @click="startNew">＋ 新建会话</button>
      <div class="session-list">
        <template v-for="group in [inTerminal, showBackground || current?.background ? background : []]" :key="group === inTerminal ? 'main' : 'bg'">
          <div
            v-for="s in group" :key="s.pid" class="session" :class="{ active: s.pid === pid }"
            :title="[s.cwd, `进程 ${s.pid}`, s.control ? '' : '不在终端里（程序拉起的或标签已关），只能查看'].filter(Boolean).join('\n')"
            @click="select(s.pid)"
          >
            <span class="dot" :class="s.status" :title="STATUS[s.status] || s.status" />
            <span class="session-title">{{ s.name || s.session_id.slice(0, 8) }}</span>
            <span class="session-time">{{ ago(s.updated_at) }}</span>
          </div>
          <button v-if="group === inTerminal && background.length" class="group-head" @click="showBackground = !showBackground">
            后台 {{ background.length }}<span class="chevron">{{ showBackground || current?.background ? '⌄' : '›' }}</span>
          </button>
        </template>
        <p v-if="!sessions.length" class="empty">{{ available ? '没有正在运行的 Claude Code' : '只有 macOS 和 Windows 上能镜像终端' }}</p>
      </div>
    </aside>

    <section class="chat">
      <div v-if="narrow" class="picker">
        <el-select :model-value="pid ?? undefined" placeholder="选择终端" class="picker-select" @update:model-value="(value: number) => select(value)">
          <template #prefix><span v-if="current" class="dot" :class="current.status" /></template>
          <el-option v-for="s in inTerminal" :key="s.pid" :value="s.pid" :label="s.name || s.session_id.slice(0, 8)">
            <span class="option"><span class="dot" :class="s.status" />{{ s.name || s.session_id.slice(0, 8) }}<span class="session-time">{{ ago(s.updated_at) }}</span></span>
          </el-option>
          <el-option-group v-if="background.length" label="后台">
            <el-option v-for="s in background" :key="s.pid" :value="s.pid" :label="s.name || s.session_id.slice(0, 8)">
              <span class="option"><span class="dot" :class="s.status" />{{ s.name || s.session_id.slice(0, 8) }}<span class="session-time">{{ ago(s.updated_at) }}</span></span>
            </el-option>
          </el-option-group>
        </el-select>
        <button v-if="available" class="new-icon" :class="{ active: composingNew }" title="新建会话" @click="startNew">＋</button>
      </div>
      <div ref="scroller" v-loading="loading" class="messages" @scroll.passive="loadOlder">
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
          <MessageItem v-else :item="block.item" :turn-end="turnEnds.has(block.item.key)" :running="busy" />
        </template>
        <template v-if="composingNew && creating">
          <MessageItem :item="{ key: 'creating', kind: 'user', text: creating.text, ts: creating.ts }" />
          <div class="working"><span class="spinner" />正在新开终端，启动后自动发送…</div>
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
          :disabled="!!current && !current.control" :placeholder="placeholder"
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
.session { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; }
.session:hover { background: #f0f2f5; }
.session.active { background: #e8f1fd; }
.session-title { flex: 1; min-width: 0; color: #303133; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
.older { align-self: center; color: #909399; font-size: 12px; }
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
