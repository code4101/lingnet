<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type ChatInfo, type Session, type SessionGroup } from './api'
import ChatView from './chat/ChatView.vue'
import { formatStamp } from './chat/time'
import TerminalView from './TerminalView.vue'

/** 「会话」：本机 AI 会话分网页 / 终端 / 自动 / 历史四组，一个会话只在一组里，最终都归入历史。
 *  网页组、历史组和新会话用本机对话（SDK）显示；终端组、自动组镜像本机 CC 进程。选中项记在地址 #sessions/<ai>/<id>。 */
const api = useApi()
const AI_KEY = 'lingnet:sessions:ai'

const backends = ref<ChatInfo[]>([])
const terminalLabel = ref('')
const live = ref<Record<'web' | 'terminal' | 'auto', Session[]>>({ web: [], terminal: [], auto: [] })
const historyList = ref<Session[]>([])
const historyMore = ref(true)
const historyLoading = ref(false)
/** 各 AI 的历史条目数，随会话概览一起刷新，不用展开历史。 */
const historyCounts = ref<Record<string, number>>({})
const query = ref('')
/** 历史按来源开关：CC、CX 各一个，默认只看 CC；记住选择。 */
const AI_SHORT: Record<string, string> = { 'claude-code': 'CC', codex: 'CX' }
const HISTORY_AIS_KEY = 'lingnet:sessions:history-ais'
const historyAis = ref<string[]>((() => {
  try { const saved = JSON.parse(localStorage.getItem(HISTORY_AIS_KEY) || 'null'); if (Array.isArray(saved)) return saved } catch { /* 忽略 */ }
  return ['claude-code']
})())
function toggleAi(ai: string) {
  const next = historyAis.value.includes(ai) ? historyAis.value.filter(a => a !== ai) : [...historyAis.value, ai]
  historyAis.value = next
  try { localStorage.setItem(HISTORY_AIS_KEY, JSON.stringify(next)) } catch { /* 隐私模式 */ }
  void loadHistory(true)
}

function readStorage(key: string) { try { return localStorage.getItem(key) || '' } catch { return '' } }
function writeStorage(key: string, value: string) { try { localStorage.setItem(key, value) } catch { /* 隐私模式 */ } }

/** 当前选中：会话（ai+id）；id 为空表示在某个 AI 下写新会话。 */
const selected = ref<{ ai: string; id: string }>(parseHash())
const newAi = ref(readStorage(AI_KEY))

function parseHash() {
  const [, ai = '', id = ''] = decodeURIComponent(window.location.hash.slice(1)).split('/')
  return { ai, id }
}
function hrefOf(s: { ai: string; id: string }) { return `#sessions/${s.ai}/${encodeURIComponent(s.id)}` }
function select(next: { ai: string; id: string }) {
  selected.value = next
  window.history.replaceState(window.history.state, '', next.id ? hrefOf(next) : '#sessions')
}

const all = computed(() => [...live.value.web, ...live.value.terminal, ...live.value.auto, ...historyList.value])
const current = computed(() => selected.value.id
  ? all.value.find(s => s.ai === selected.value.ai && s.id === selected.value.id) ?? null : null)
const currentInfo = computed(() => backends.value.find(b => b.id === (current.value?.ai || selected.value.ai || newAi.value))
  ?? backends.value[0])
/** 右侧用哪种视图：终端、自动组镜像进程；其余（网页、历史、新会话、还没刷新到列表里的）都走本机对话。 */
const mirror = computed(() => current.value && (current.value.group === 'terminal' || current.value.group === 'auto'))

// ---------- 分组 ----------

type Key = SessionGroup
const opened = ref(new Set<Key>(['web', 'terminal']))
const groups = computed(() => {
  const list: { key: Key; label: string; items: Session[] }[] = [
    { key: 'web', label: '网页', items: live.value.web },
    ...(terminalLabel.value ? [{ key: 'terminal' as Key, label: terminalLabel.value, items: live.value.terminal }] : []),
    { key: 'auto', label: '自动', items: live.value.auto },
    { key: 'history', label: '历史', items: historyList.value },
  ]
  // 只按用户的展开操作：每次打开时自动、历史都是折叠的，选中的会话在里面也不自动展开。
  return list.map(g => ({ ...g, expanded: opened.value.has(g.key) }))
})
function toggle(key: Key) {
  const next = new Set(opened.value)
  if (!next.delete(key)) { next.add(key); if (key === 'history' && !historyList.value.length) void loadHistory(true) }
  opened.value = next
}

async function refresh() {
  try {
    const view = await api.sessions()
    terminalLabel.value = view.terminal_label
    live.value = { web: view.web, terminal: view.terminal, auto: view.auto }
    historyCounts.value = view.history_counts ?? {}
    // 从活组落入历史的会话：历史已加载过就重拉第一页，保证选中项还在列表里。
    if (selected.value.id && !current.value && historyList.value.length) void loadHistory(true)
  } catch (error) { console.warn(errorMessage(error)) }
}

let historyTicket = 0
async function loadHistory(reset = false) {
  if (historyLoading.value && !reset) return
  if (!reset && !historyMore.value) return
  const ticket = ++historyTicket
  // 两个都关掉就是空列表，不去请求（接口里空表示全部）。
  if (!historyAis.value.length) { historyList.value = []; historyMore.value = false; return }
  historyLoading.value = true
  try {
    const page = await api.sessionHistory(reset ? 0 : historyList.value.length, 30, query.value.trim(), historyAis.value)
    if (ticket !== historyTicket) return
    historyList.value = reset ? page.items : [...historyList.value, ...page.items.filter(s => !historyList.value.some(h => h.ai === s.ai && h.id === s.id))]
    historyMore.value = page.has_more
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { if (ticket === historyTicket) historyLoading.value = false }
}
let searchTimer = 0
function onSearch() { clearTimeout(searchTimer); searchTimer = window.setTimeout(() => loadHistory(true), 250) }
function onListScroll(event: Event) {
  const el = event.target as HTMLElement
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) void loadHistory()
}

// ---------- 条目操作 ----------

/** 普通点击就地切换；⌘/Ctrl/Shift/中键交给浏览器在新标签打开。 */
function onPick(event: MouseEvent, s: Session) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
  event.preventDefault()
  select({ ai: s.ai, id: s.id })
}
function startNew(ai?: string) {
  if (ai) { newAi.value = ai; writeStorage(AI_KEY, ai) }
  select({ ai: newAi.value || backends.value[0]?.id || '', id: '' })
}
/** 新会话拿到 id、或一轮开始结束：刷新列表并选中它。 */
async function onSession(id: string) {
  const ai = currentInfo.value?.id || ''
  select({ ai, id })
  await refresh()
}

async function action(command: string, s: Session) {
  if (command === 'copy-id') {
    try {
      await navigator.clipboard.writeText(s.id)
      ElMessage.success('已复制会话 ID')
    } catch { ElMessage.error('复制失败，请检查浏览器剪贴板权限') }
  } else if (command === 'rename') void startRename(s)
  else if (command === 'close') {
    try {
      await api.closeSession(s.ai, s.id)
      await refresh()
      if (opened.value.has('history') || historyList.value.length) await loadHistory(true)
    } catch (error) { ElMessage.error(errorMessage(error)) }
  }
}

const renaming = ref('')
const renameDraft = ref('')
const renameInput = ref<HTMLInputElement>()
const keyOf = (s: Session) => `${s.ai}/${s.id}`
async function startRename(s: Session) {
  renaming.value = keyOf(s)
  renameDraft.value = s.name
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
}
function onRenameKey(event: KeyboardEvent, s: Session) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') { event.preventDefault(); void saveName(s) }
  else if (event.key === 'Escape') { event.preventDefault(); renaming.value = '' }
}
async function saveName(s: Session) {
  if (renaming.value !== keyOf(s)) return
  const name = renameDraft.value.trim()
  renaming.value = ''
  if (!name || name === s.name) return
  try {
    const result = await api.renameSession(s.ai, s.id, name)
    s.name = result.name
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** 网页组拖动排序。行本身是链接：拖动时只放自定义数据、清掉链接地址，
 *  否则浏览器当成拖链接（Chrome 会缩小整页、弹出分屏放置区）。 */
const DRAG_TYPE = 'application/x-lingnet-session'
const dragging = ref('')
const dragOver = ref('')
function onDragStart(event: DragEvent, s: Session) {
  dragging.value = keyOf(s)
  const data = event.dataTransfer
  if (!data) return
  data.clearData()
  data.setData(DRAG_TYPE, keyOf(s))
  data.effectAllowed = 'move'
}
function onDragOver(event: DragEvent, s: Session) {
  if (!dragging.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dragOver.value = keyOf(s)
}
function onDragEnd() { dragging.value = ''; dragOver.value = '' }
function onDrop(target: Session) {
  const from = live.value.web.findIndex(s => keyOf(s) === dragging.value)
  const to = live.value.web.findIndex(s => keyOf(s) === keyOf(target))
  onDragEnd()
  if (from < 0 || to < 0 || from === to) return
  const list = [...live.value.web]
  list.splice(to, 0, ...list.splice(from, 1))
  live.value = { ...live.value, web: list }
  api.orderWebSessions(list.map(s => s.id)).catch(error => ElMessage.error(errorMessage(error)))
}

const STATUS: Record<string, string> = { busy: '工作中', idle: '空闲', waiting: '等你确认', shell: '在跑命令', closed: '已结束' }
const title = (s: Session) => s.name || s.id.slice(0, 8)
const AI_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
/** 右侧状态列：运行中转圈、等审批亮点，其余显示最后活动时间：今天 时:分，本周内 周一16:40，更早 月-日 时:分，跨年再加年。 */
const running = (s: Session) => s.status === 'busy' || s.status === 'shell'
function shortStamp(ms: number) {
  if (!ms) return ''
  const d = new Date(ms), now = new Date(), pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return time
  // 本周（周一到周日）内的写星期几，更早的写日期，免得上周一和本周一混淆
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7)
  if (d >= monday) return `周${'日一二三四五六'[d.getDay()]}${time}`
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`
  return d.getFullYear() === now.getFullYear() ? day : `${String(d.getFullYear()).slice(2)}-${day}`
}
const rowTip = (s: Session) => [AI_LABEL[s.ai] || s.ai, STATUS[s.status], s.updated_at ? formatStamp(s.updated_at) : '', s.cwd].filter(Boolean).join('\n')

/** 手机下拉：value 用 ai/id。 */
const mobileValue = computed(() => selected.value.id ? `${selected.value.ai}/${selected.value.id}` : '')
function onMobilePick(value: string) {
  const [ai = '', ...rest] = value.split('/')
  select({ ai, id: rest.join('/') })
}

const narrow = ref(false)
let media: MediaQueryList | undefined
const syncNarrow = () => { narrow.value = !!media?.matches }
let timer = 0
function onHash() {
  const next = parseHash()
  if (window.location.hash.startsWith('#sessions')) selected.value = next
}

onMounted(async () => {
  media = window.matchMedia('(max-width: 768px)')
  syncNarrow()
  media.addEventListener('change', syncNarrow)
  window.addEventListener('hashchange', onHash)
  try { backends.value = await api.chatBackends() } catch (error) { ElMessage.error(errorMessage(error)) }
  if (!backends.value.some(b => b.id === newAi.value)) newAi.value = backends.value[0]?.id || ''
  await refresh()
  // 地址里选中的是历史会话：先把历史拉出来，列表里才找得到它。
  if (selected.value.id && !current.value) await loadHistory(true)
  if (!selected.value.ai) {
    const first = live.value.web[0] ?? live.value.terminal[0]
    if (first) select({ ai: first.ai, id: first.id })
    else startNew()
  }
  timer = window.setInterval(refresh, 3000)
})
onBeforeUnmount(() => {
  clearInterval(timer)
  media?.removeEventListener('change', syncNarrow)
  window.removeEventListener('hashchange', onHash)
})
</script>

<template>
  <div class="sessions-panel" :class="{ narrow }">
    <aside v-if="!narrow" class="side">
      <!-- 每组一节：组标题固定，组内各自滚动；活组按内容撑开，历史占满剩下的高度 -->
      <div class="list">
        <section v-for="g in groups" :key="g.key" class="group" :class="[g.key, { expanded: g.expanded }]">
          <div class="group-head" @click="toggle(g.key)">
            {{ g.label }}<span v-if="g.key !== 'history'" class="count">{{ g.items.length }}</span>
            <!-- 历史按 AI 各一个标签：显示条目数，点击开关这个来源 -->
            <button
              v-for="b in (g.key === 'history' ? backends : [])" :key="b.id" class="chip"
              :class="[`ai-${b.id}`, { on: historyAis.includes(b.id) }]" :title="b.label" @click.stop="toggleAi(b.id)"
            >{{ AI_SHORT[b.id] ?? b.label }} {{ historyCounts[b.id] ?? 0 }}</button>
            <!-- 新会话只属于网页组：标题右边按 AI 各一个 -->
            <span v-if="g.key === 'web'" class="adds">
              <button
                v-for="b in backends" :key="b.id" class="add" :class="[`ai-${b.id}`, { on: !selected.id && currentInfo?.id === b.id }]"
                :disabled="!b.available" :title="`新建 ${b.label} 会话`" @click.stop="startNew(b.id)"
              >{{ (AI_SHORT[b.id] ?? b.label).toLowerCase() }}</button>
            </span>
            <span class="chevron">{{ g.expanded ? '⌄' : '›' }}</span>
          </div>
          <div v-if="g.expanded && g.key === 'history'" class="filter">
              <input v-model="query" class="search" placeholder="搜索名称、目录" @input="onSearch">
          </div>
          <div v-if="g.expanded" class="group-body" @scroll.passive="g.key === 'history' && onListScroll($event)">
            <el-dropdown
              v-for="s in g.items" :key="keyOf(s)" trigger="contextmenu" class="row-menu"
              @command="(c: string) => action(c, s)"
            >
              <a
                :href="hrefOf(s)" class="row"
                :class="[`ai-${s.ai}`, { active: current === s, drop: g.key === 'web' && dragging && dragging !== keyOf(s) && dragOver === keyOf(s) }]"
                :title="rowTip(s)"
                :draggable="g.key === 'web'"
                @click="onPick($event, s)" @dblclick.prevent="startRename(s)"
                @dragstart="onDragStart($event, s)" @dragover="onDragOver($event, s)" @drop.prevent="onDrop(s)" @dragend="onDragEnd"
              >
                <input
                  v-if="renaming === keyOf(s)" :ref="(el: unknown) => { renameInput = el as HTMLInputElement }"
                  v-model="renameDraft" class="rename" maxlength="200"
                  @click.prevent.stop @keydown="onRenameKey($event, s)" @blur="saveName(s)"
                >
                <span v-else class="name">{{ title(s) }}</span>
                <span class="state" :class="s.status">
                  <span v-if="running(s)" class="spin" />
                  <span v-else-if="s.status === 'waiting'" class="ask" />
                  <template v-else>{{ shortStamp(s.updated_at) }}</template>
                </span>
              </a>
              <template #dropdown>
                <el-dropdown-menu class="sessions-context-menu">
                  <el-dropdown-item command="rename">重命名</el-dropdown-item>
                  <el-dropdown-item command="copy-id">复制会话 ID</el-dropdown-item>
                  <el-dropdown-item v-if="g.key === 'web'" command="close" divided :disabled="!!s.run_id">关闭（移入历史）</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <p v-if="g.key === 'history' && historyLoading" class="hint">加载中…</p>
          </div>
        </section>
      </div>
    </aside>

    <section class="main">
      <div v-if="narrow" class="picker">
        <el-select :model-value="mobileValue" placeholder="新会话" class="picker-select" filterable @update:model-value="onMobilePick" @visible-change="(v: boolean) => v && !historyList.length && loadHistory(true)">
          <el-option-group v-for="g in groups" :key="g.key" :label="g.label">
            <el-option v-for="s in g.items" :key="keyOf(s)" :value="keyOf(s)" :label="title(s)">
              <span class="option" :class="`ai-${s.ai}`"><span class="name">{{ title(s) }}</span><span class="state" :class="s.status"><span v-if="running(s)" class="spin" /><span v-else-if="s.status === 'waiting'" class="ask" /><template v-else>{{ shortStamp(s.updated_at) }}</template></span></span>
            </el-option>
          </el-option-group>
        </el-select>
        <!-- 与侧栏一致：按 AI 各一个新建按钮 -->
        <button
          v-for="b in backends" :key="b.id" class="new-ai" :class="[`ai-${b.id}`, { on: !selected.id && currentInfo?.id === b.id }]"
          :disabled="!b.available" :title="`新建 ${b.label} 会话`" @click="startNew(b.id)"
        >{{ (AI_SHORT[b.id] ?? b.label).toLowerCase() }}</button>
      </div>
      <TerminalView v-if="mirror && current" :session="current" />
      <ChatView
        v-else-if="currentInfo" :key="currentInfo.id" :info="currentInfo"
        :session-id="selected.id || null" :run-id="current?.run_id ?? null" :cwd="current?.cwd ?? ''"
        @session="onSession" @changed="refresh"
      />
    </section>
  </div>
</template>

<style scoped>
.sessions-panel { flex: 1; min-height: 0; display: flex; background: #fff; }
.side { width: 230px; flex: none; display: flex; flex-direction: column; border-right: 1px solid #e4e7ed; background: #fafbfc; min-height: 0; }
.list { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 4px 0 8px 8px; }
.group { flex: none; display: flex; flex-direction: column; min-height: 0; }
/* 活组按内容撑开，空间不够时收缩、组内滚动；历史展开时占满剩下的高度 */
.group.expanded { flex: 0 1 auto; }
.group.history.expanded { flex: 1 1 0; min-height: 120px; }
.group-head, .filter { flex: none; margin-right: 8px; }
/* 滚动条出现时不盖住右侧的时间：预留滚动条位置 */
.group-body { flex: 0 1 auto; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; padding-right: 2px; }
.group.history .group-body { flex: 1 1 0; }
.group-head { box-sizing: border-box; display: flex; align-items: center; gap: 6px; margin-top: 6px; padding: 5px 8px; border: 0; border-top: 1px solid #ebeef5; background: none; color: #909399; font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
.group-head:hover { color: #606266; }
.count { color: #c0c4cc; }
.chevron { flex: none; width: 12px; margin-left: auto; text-align: center; }
.adds + .chevron { margin-left: 4px; }
.adds { margin-left: auto; display: flex; gap: 2px; }
.add { padding: 0 5px; border: 0; border-radius: 4px; background: none; font: inherit; font-size: 12px; cursor: pointer; }
.add { color: var(--ai, #909399); }
.add:hover { background: color-mix(in srgb, var(--ai, #409eff) 10%, transparent); }
.add.on { font-weight: 600; background: color-mix(in srgb, var(--ai, #409eff) 10%, transparent); }
.add:disabled { color: #dcdfe6; cursor: default; background: none; }
.filter { display: flex; align-items: center; gap: 4px; margin: 2px 4px 4px 0; }
.chip { flex: none; padding: 0 5px; border: 1px solid color-mix(in srgb, var(--ai, #909399) 25%, #fff); border-radius: 4px; background: #fff; color: color-mix(in srgb, var(--ai, #909399) 45%, #fff); font: inherit; font-size: 11px; line-height: 16px; cursor: pointer; }
.chip.on { border-color: var(--ai, #409eff); color: var(--ai, #409eff); background: color-mix(in srgb, var(--ai, #409eff) 8%, #fff); }
.search { flex: 1; min-width: 0; box-sizing: border-box; padding: 3px 8px; border: 1px solid #dcdfe6; border-radius: 4px; font: inherit; font-size: 12px; outline: none; }
.search:focus { border-color: #409eff; }
.row-menu { display: block; }
:global(.sessions-context-menu) { width: max-content; }
.row { display: flex; align-items: center; gap: 6px; padding: 3px 6px 3px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; color: #303133; text-decoration: none; }
.row:hover { background: #f0f2f5; }
.row.active { background: #e8f1fd; }
.row.drop { outline: 1px dashed #c0c4cc; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rename { flex: 1; min-width: 0; width: 0; font: inherit; border: 1px solid #409eff; border-radius: 3px; padding: 0 3px; outline: none; }
/* 右侧状态列定宽右对齐：时间、转圈、等审批共用一格；颜色区分 AI，标题保持黑色留给以后的业务分类。 */
.state { flex: none; min-width: 34px; white-space: nowrap; display: flex; justify-content: flex-end; align-items: center; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--ai, #a8abb2); }
.ai-claude-code { --ai: #d97757; }
.ai-codex { --ai: #4a7fd1; }
.state.closed { opacity: .55; }
.spin { width: 9px; height: 9px; border: 1.5px solid transparent; border-top-color: var(--ai, #409eff); border-right-color: var(--ai, #409eff); border-radius: 50%; animation: spin .8s linear infinite; }
.ask { width: 7px; height: 7px; border-radius: 50%; background: #f56c6c; animation: pulse 1.2s ease-in-out infinite; }
.hint { color: #909399; font-size: 12px; padding: 4px 8px; margin: 0; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.main > :last-child { flex: 1; min-height: 0; }
.picker { flex: none; display: flex; gap: 6px; padding: 8px 12px 0; }
.picker-select { flex: 1; min-width: 0; }
.new-ai { flex: none; padding: 0 10px; border: 1px solid color-mix(in srgb, var(--ai, #909399) 35%, #fff); border-radius: 4px; background: #fff; color: var(--ai, #606266); font: inherit; font-size: 13px; cursor: pointer; }
.new-ai.on { background: color-mix(in srgb, var(--ai, #409eff) 10%, #fff); font-weight: 600; }
.new-ai:disabled { color: #dcdfe6; border-color: #ebeef5; cursor: default; }
.option { display: flex; align-items: center; gap: 6px; }
@keyframes pulse { 50% { opacity: .35 } }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
