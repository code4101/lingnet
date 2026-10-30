<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type TerminalKey, type TerminalSession } from './api'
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
const items = ref<DisplayItem[]>([])
const loading = ref(false)
const draft = ref('')
const sending = ref(false)
const screen = ref('')
const showScreen = ref(false)
const scroller = ref<HTMLElement>()
const screenBox = ref<HTMLElement>()
let offset: number | undefined
let loadedSession = ''
let seq = 0
let timers: number[] = []

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 隐私模式下忽略 */ }
}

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
    sessions.value = result.items
    if (!current.value && sessions.value.length) select(sessions.value[0]!.pid)
  } catch (error) { console.warn(errorMessage(error)) }
}

function select(next: number) {
  pid.value = next
  writeStorage(PID_KEY, String(next))
}

/** 选中的进程换了会话（/clear、/resume）也跟着换；会话记录增量读。 */
async function pullItems() {
  const session = current.value
  if (!session) return
  if (session.session_id !== loadedSession) {
    loadedSession = session.session_id
    offset = undefined
    items.value = []
    openProcesses.value = new Set()
    loading.value = true
  }
  try {
    const follow = nearBottom()
    const page = await api.terminalItems(session.session_id, offset)
    if (session.session_id !== loadedSession) return
    const first = offset === undefined
    offset = page.offset
    if (page.items.length) {
      appendCompleted(items.value, page.items, () => `t${seq++}`)
      void scrollToBottom(first || follow)
    }
  } catch (error) {
    if (offset === undefined) items.value = []
  } finally { loading.value = false }
}

async function pullScreen() {
  const session = current.value
  if (!session?.iterm || !(showScreen.value || waiting.value)) return
  try { screen.value = (await api.terminalScreen(session.session_id)).text } catch (error) { screen.value = errorMessage(error) }
  // 画面和终端一样停在最底下（输入框、确认选项都在那里）
  await nextTick()
  screenBox.value?.scrollTo({ top: screenBox.value.scrollHeight })
}

watch(pid, () => { screen.value = ''; void pullItems(); void pullScreen() })
watch(waiting, value => { if (value) void pullScreen() })

async function send() {
  const session = current.value
  const text = draft.value.trim()
  if (!session || !text || sending.value) return
  sending.value = true
  try {
    await api.terminalInput(session.session_id, text)
    draft.value = ''
    setTimeout(() => { void refreshList(); void pullItems() }, 800)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { sending.value = false }
}

async function press(key: TerminalKey) {
  const session = current.value
  if (!session) return
  try {
    await api.terminalKey(session.session_id, key)
    setTimeout(() => { void pullScreen(); void refreshList() }, 500)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 和终端里一样：回车发送，Shift+回车换行；输入法选字时的回车不算。 */
function onKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void send()
  }
}

const KEY_BUTTONS: { key: TerminalKey; label: string; title: string }[] = [
  { key: 'esc', label: 'Esc', title: '中断 / 取消' }, { key: '1', label: '1', title: '选第 1 项' }, { key: '2', label: '2', title: '选第 2 项' },
  { key: '3', label: '3', title: '选第 3 项' }, { key: 'up', label: '↑', title: '上' }, { key: 'down', label: '↓', title: '下' },
  { key: 'enter', label: '⏎', title: '回车' }, { key: 'shift-tab', label: '⇧Tab', title: '切换权限模式' },
]

function ago(ms: number) {
  return ms ? formatStamp(ms) : ''
}

onMounted(async () => {
  await refreshList()
  await pullItems()
  timers = [
    window.setInterval(refreshList, 3000),
    window.setInterval(pullItems, 1500),
    window.setInterval(pullScreen, 2000),
  ]
})
onBeforeUnmount(() => timers.forEach(clearInterval))
</script>

<template>
  <div class="terminal">
    <aside class="sessions">
      <div class="session-list">
        <div
          v-for="s in sessions" :key="s.pid" class="session" :class="{ active: s.pid === pid }"
          :title="[s.cwd, `进程 ${s.pid}`, s.iterm ? '' : '不在 iTerm2 里，只能查看'].filter(Boolean).join('\n')"
          @click="select(s.pid)"
        >
          <span class="dot" :class="s.status" :title="STATUS[s.status] || s.status" />
          <span class="session-title">{{ s.name || s.session_id.slice(0, 8) }}</span>
          <span class="session-time">{{ ago(s.updated_at) }}</span>
        </div>
        <p v-if="!sessions.length" class="empty">{{ available ? '没有正在运行的 Claude Code' : '只有 macOS 上能镜像终端' }}</p>
      </div>
    </aside>

    <section class="chat">
      <div ref="scroller" v-loading="loading" class="messages">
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
        <div v-if="busy" class="working"><span class="spinner" />{{ STATUS[current!.status] }}…</div>
      </div>

      <div v-if="current && (showScreen || waiting)" ref="screenBox" class="screen">
        <pre>{{ screen || '读取终端画面…' }}</pre>
      </div>

      <footer v-if="current" class="composer">
        <el-input
          v-model="draft" type="textarea" :autosize="{ minRows: 1, maxRows: 8 }" resize="none"
          :disabled="!current.iterm" :placeholder="current.iterm ? `发给「${current.name || '终端'}」，回车发送，Shift+回车换行` : '这个会话不在 iTerm2 里，只能查看'"
          @keydown="onKey"
        />
        <div class="keys">
          <button v-for="b in KEY_BUTTONS" :key="b.key" class="key" :title="b.title" :disabled="!current.iterm" @click="press(b.key)">{{ b.label }}</button>
          <button class="key screen-toggle" :class="{ on: showScreen || waiting }" title="显示终端当前画面（等你确认时自动显示）" @click="showScreen = !showScreen; pullScreen()">画面</button>
        </div>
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
.keys { display: flex; flex-wrap: wrap; gap: 4px; }
.key { min-width: 30px; height: 24px; padding: 0 8px; border: 1px solid #dcdfe6; border-radius: 5px; background: #fff; color: #606266; font: 12px ui-monospace, Menlo, monospace; cursor: pointer; }
.key:hover:not(:disabled) { border-color: #409eff; color: #409eff; }
.key:disabled { opacity: .4; cursor: not-allowed; }
.screen-toggle { margin-left: auto; font-family: inherit; }
.screen-toggle.on { border-color: #409eff; color: #409eff; background: #ecf5ff; }
@keyframes spin { to { transform: rotate(360deg) } }
@keyframes pulse { 50% { opacity: .35 } }
</style>
