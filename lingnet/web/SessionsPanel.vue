<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type ChatInfo, type Conversation, type NodeConfig, type Session, type SpanKind, type WebFolder, type FolderSort } from './api'
import ChatView from './chat/ChatView.vue'
import { formatStamp } from './chat/time'
import BtwPanel from './chat/BtwPanel.vue'
import MessagesPanel from './MessagesPanel.vue'
import TerminalView from './TerminalView.vue'
import { useLongPress } from './longPress'

/** 「会话」：本机 AI 会话分网页 / 终端 / 自动 / 历史四组，一个会话只在一组里，最终都归入历史。
 *  网页组、历史组和新会话用本机对话（SDK）显示；终端组、自动组镜像本机 CC 进程。选中项记在地址 #sessions/<ai>/<id>。
 *  其他设备发来的 AI 请求在本机就是 CC 进程，自然落在自动组；不经 AI 的设备间消息与文件是「工程」，
 *  每台设备一条，和 CC、CX 一样是历史里的一个来源开关（ai 记作 device，id 是对端节点 id）。 */
const api = useApi()
const AI_KEY = 'lingnet:sessions:ai'

const backends = ref<ChatInfo[]>([])
const terminalLabel = ref('')
const folders = ref<WebFolder[]>([])
/** 网页各分组的排序方式（键为分组 id，默认组为空串）；没有的按创建顺序 */
const folderSorts = ref<Record<string, FolderSort>>({})
const live = ref<Record<'web' | 'terminal' | 'auto', Session[]>>({ web: [], terminal: [], auto: [] })
const historyList = ref<Session[]>([])
const historyMore = ref(true)
const historyLoading = ref(false)
/** 各 AI 的历史条目数，随会话概览一起刷新，不用展开历史。 */
const historyCounts = ref<Record<string, number>>({})
const query = ref('')
/** 历史按来源开关：CC、CX 各一个，默认只看 CC；记住选择。 */
const AI_SHORT: Record<string, string> = { 'claude-code': 'CC', codex: 'CX' }
const DEVICE = 'device' as const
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

// ---------- 工程：设备间消息与文件 ----------

const conversations = ref<Conversation[]>([])
const deviceUnread = computed(() => conversations.value.reduce((n, c) => n + (c.unread || 0), 0))
const deviceItems = computed<Session[]>(() => conversations.value.map(c => ({
  ai: DEVICE, id: c.key, group: 'history', name: c.name, cwd: '',
  updated_at: (c.last_at ?? 0) * 1000, status: 'closed', run_id: null, pid: null, control: false, unread: c.unread,
})))
/** 历史列表：CC、CX 按页从后端拉，工程条目（每台设备一条，很少）全部按时间并进去，没拉到的更早条目以后再往下补。 */
const historyShown = computed(() => {
  if (!historyAis.value.includes(DEVICE)) return historyList.value
  const q = query.value.trim().toLowerCase()
  const devices = deviceItems.value.filter(d => !q || d.name.toLowerCase().includes(q))
  return [...historyList.value, ...devices].sort((a, b) => b.updated_at - a.updated_at)
})

const all = computed(() => [...live.value.web, ...live.value.terminal, ...live.value.auto, ...historyList.value, ...deviceItems.value])
const current = computed(() => selected.value.id
  ? all.value.find(s => s.ai === selected.value.ai && s.id === selected.value.id) ?? null : null)
/** 正在看的会话（页面在前台）有待阅读的回复：标成已读，蓝点去掉。 */
function markSeen() {
  const s = current.value
  if (!s?.unseen || document.visibilityState !== 'visible') return
  s.unseen = false
  api.readSession(s.ai, s.id).catch(() => { /* 下次刷新再标 */ })
}
watch(current, markSeen)
const currentInfo = computed(() => backends.value.find(b => b.id === (current.value?.ai || selected.value.ai || newAi.value))
  ?? backends.value[0])
/** 右侧用哪种视图：终端、自动组镜像进程；其余（网页、历史、新会话、还没刷新到列表里的）都走本机对话。 */
const mirror = computed(() => current.value && (current.value.group === 'terminal' || current.value.group === 'auto'))

// ---------- 分组 ----------

/** 组的 key：网页、终端、自动、历史，自定义分组为 f:<分组 id>。自定义分组本质都是网页组，folder 记分组 id（默认网页组为空）。 */
type Key = string
const OPENED_KEY = 'lingnet:sessions:closed-folders'
const closedFolders = ref(new Set<string>((() => { try { return JSON.parse(readStorage(OPENED_KEY) || '[]') as string[] } catch { return [] } })()))
const opened = ref(new Set<Key>(['web', 'terminal']))
const isWeb = (key: Key) => key === 'web' || key.startsWith('f:')
const folderOfKey = (key: Key) => key.startsWith('f:') ? key.slice(2) : ''
const groups = computed(() => {
  const known = new Set(folders.value.map(f => f.id))
  const sorted = (folder: string, items: Session[]) => folderSorts.value[folder] === 'updated'
    ? [...items].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)) : items
  const list: { key: Key; label: string; items: Session[]; folder?: string }[] = [
    { key: 'web', label: '网页', items: sorted('', live.value.web.filter(s => !s.folder || !known.has(s.folder))), folder: '' },
    ...folders.value.map(f => ({ key: `f:${f.id}`, label: f.name, items: sorted(f.id, live.value.web.filter(s => s.folder === f.id)), folder: f.id })),
    ...(terminalLabel.value ? [{ key: 'terminal' as Key, label: terminalLabel.value, items: live.value.terminal }] : []),
    { key: 'auto', label: '自动', items: live.value.auto },
    { key: 'history', label: '历史', items: historyShown.value },
  ]
  // 只按用户的展开操作：每次打开时自动、历史都是折叠的，选中的会话在里面也不自动展开。
  return list.map(g => ({ ...g, expanded: g.key.startsWith('f:') ? !closedFolders.value.has(g.key) : opened.value.has(g.key), axis: g.key === 'history' ? null : axisOf(g.items) }))
})
function toggle(key: Key) {
  if (key.startsWith('f:')) {
    // 自定义分组默认展开，记住折叠了哪些
    const next = new Set(closedFolders.value)
    if (!next.delete(key)) next.add(key)
    closedFolders.value = next
    writeStorage(OPENED_KEY, JSON.stringify([...next]))
    return
  }
  const next = new Set(opened.value)
  if (!next.delete(key)) { next.add(key); if (key === 'history' && !historyList.value.length) void loadHistory(true) }
  opened.value = next
}

/** 刷新是增量合并，不整表替换：已有的会话留在原位、原地更新字段，新会话按后端给的位置插入，消失的移除。
 *  行不会被挪动或重建，正在重命名、悬停、拖动的那一行不受每 3 秒刷新的打扰。 */
function merge(old: Session[], next: Session[]): Session[] {
  const fresh = new Map(next.map(item => [keyOf(item), item]))
  const result = old.filter(item => fresh.has(keyOf(item))).map(item => Object.assign(item, fresh.get(keyOf(item))))
  const kept = new Set(result.map(keyOf))
  next.forEach((item, index) => { if (!kept.has(keyOf(item))) result.splice(Math.min(index, result.length), 0, item) })
  return result
}

/** 正看着的会话被续流接替、换新（旧会话退出活组）：跟到接替它的新会话，终端会话的草稿也跟着带过去。 */
let droppedId = ''
function followReplacement(wasLive: boolean) {
  const { ai, id } = selected.value
  const items = [...live.value.web, ...live.value.terminal, ...live.value.auto]
  if (!id || items.some(s => s.ai === ai && s.id === id)) { droppedId = ''; return }
  // 只跟刚从活组掉出去的（新会话可能晚几秒才认出是接替）；从历史里点开的旧会话不跳走
  if (wasLive) droppedId = id
  if (droppedId !== id) return
  const next = items.find(s => s.ai === ai && s.replaces?.includes(id))
  if (next) { droppedId = ''; select({ ai: next.ai, id: next.id }) }
}

async function refresh() {
  try {
    const view = await api.sessions(spanKind.value)
    const wasLive = [...live.value.web, ...live.value.terminal, ...live.value.auto]
      .some(s => s.ai === selected.value.ai && s.id === selected.value.id)
    terminalLabel.value = view.terminal_label
    folders.value = view.folders ?? []
    folderSorts.value = view.folder_sorts ?? {}
    live.value = { web: merge(live.value.web, view.web), terminal: merge(live.value.terminal, view.terminal),
      auto: merge(live.value.auto, view.auto) }
    historyCounts.value = view.history_counts ?? {}
    followReplacement(wasLive)
    markSeen()
    conversations.value = await api.conversations().catch(() => conversations.value)
    // 从活组落入历史的会话：历史已加载过就重拉第一页，保证选中项还在列表里。
    if (selected.value.id && !current.value && historyList.value.length) void loadHistory(true)
  } catch (error) { console.warn(errorMessage(error)) }
}

let historyTicket = 0
async function loadHistory(reset = false) {
  if (historyLoading.value && !reset) return
  if (!reset && !historyMore.value) return
  const ticket = ++historyTicket
  // CC、CX 都关掉就是空列表，不去请求（接口里空表示全部）；工程条目不走这个接口。
  const ais = historyAis.value.filter(a => a !== DEVICE)
  if (!ais.length) { historyList.value = []; historyMore.value = false; return }
  historyLoading.value = true
  try {
    const page = await api.sessionHistory(reset ? 0 : historyList.value.length, 30, query.value.trim(), ais)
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
/** 新会话建在哪个网页分组（空为默认「网页」组）：从哪组标题上点的新建就进哪组。 */
const newFolder = ref('')
function startNew(ai?: string, folder = '') {
  newFolder.value = folder
  if (ai) { newAi.value = ai; writeStorage(AI_KEY, ai) }
  select({ ai: newAi.value || backends.value[0]?.id || '', id: '' })
}
/** 新会话拿到 id、或一轮开始结束：刷新列表并选中它。 */
async function onSession(id: string) {
  const ai = currentInfo.value?.id || ''
  const fresh = !selected.value.id
  select({ ai, id })
  if (fresh && newFolder.value) {
    const folder = newFolder.value
    newFolder.value = ''
    await api.moveSession(ai, id, folder).catch(error => ElMessage.error(errorMessage(error)))
  }
  await refresh()
}

async function action(command: string, s: Session) {
  if (command === 'copy-id') {
    try {
      await navigator.clipboard.writeText(s.id)
      ElMessage.success('已复制会话 ID')
    } catch { ElMessage.error('复制失败，请检查浏览器剪贴板权限') }
  } else if (command === 'rename') void startRename(s)
  else if (command === 'renew') {
    try {
      const result = await api.renewSession(s.ai, s.id)
      if (result.session_id) select({ ai: s.ai, id: result.session_id })
      await refresh()
      ElMessage.success('已换新：新会话正在读交接文件')
    } catch (error) { ElMessage.error(errorMessage(error)) }
  }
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
/** 终端组的名字以 iTerm2 标签为准，不能在灵网改。 */
/** 「换新」：上下文太长或反复报错时，开新会话带上原会话的背景和设置接着做，逻辑上还是同一个会话。目前只支持 CC。 */
const canRenew = (s: Session, key: string) => s.ai === 'claude-code' && (isWeb(key) || key === 'terminal')
const renewTip = (key: string) => [
  '开一个新会话接着这个会话做：',
  '· 自动写交接文件（首条提问、最近的对话、原始记录位置），新会话先读它接上背景',
  key === 'terminal' ? '· 在同一个 iTerm2 标签里 /clear 后接上，模型、权限等设置不变' : '· 模型、思考强度、权限模式、工作目录全部照搬原会话',
  key === 'terminal' ? '· 标签名不变' : '· 名字、分组、位置不变，原会话移入历史',
  '上下文太长、变慢或反复报错时用；运行中不能换新',
].join('\n')
const canRename = (s: Session) => s.ai !== DEVICE && s.group !== 'terminal'
async function startRename(s: Session) {
  if (!canRename(s)) return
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
/** 放到别的分组的行上：挪进那个分组、排在那一行的位置；放到分组标题上：挪进那个分组、排最后。 */
async function onDrop(target: Session) {
  const from = live.value.web.findIndex(s => keyOf(s) === dragging.value)
  const to = live.value.web.findIndex(s => keyOf(s) === keyOf(target))
  onDragEnd()
  if (from < 0 || to < 0 || from === to) return
  const list = [...live.value.web]
  const [item] = list.splice(from, 1)
  if (!item) return
  const folder = target.folder || ''
  try {
    if ((item.folder || '') !== folder) { await api.moveSession(item.ai, item.id, folder); item.folder = folder }
    list.splice(to, 0, item)
    live.value = { ...live.value, web: list }
    await api.orderWebSessions(list.map(s => s.id))
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
const dragHead = ref('')
function onHeadDragOver(event: DragEvent, key: Key) {
  if (!dragging.value || !isWeb(key)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dragHead.value = key
}
async function onHeadDrop(key: Key) {
  const item = live.value.web.find(s => keyOf(s) === dragging.value)
  onDragEnd()
  dragHead.value = ''
  const folder = folderOfKey(key)
  if (!item || !isWeb(key) || (item.folder || '') === folder) return
  try { await api.moveSession(item.ai, item.id, folder); await refresh() } catch (error) { ElMessage.error(errorMessage(error)) }
}

// ---------- 自定义分组：网页组右键「新建分组」，分组标题双击改名、右键删除 ----------

const folderRenaming = ref('')
const folderDraft = ref('')
const folderInput = ref<HTMLInputElement>()
async function startFolderRename(folder: WebFolder) {
  folderRenaming.value = folder.id
  folderDraft.value = folder.name
  await nextTick()
  folderInput.value?.focus()
  folderInput.value?.select()
}
async function addFolder() {
  try {
    const folder = await api.addWebFolder('新分组')
    folders.value = [...folders.value, folder]
    void startFolderRename(folder)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
function onFolderKey(event: KeyboardEvent, folder: WebFolder) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter') { event.preventDefault(); void saveFolder(folder) }
  else if (event.key === 'Escape') { event.preventDefault(); folderRenaming.value = '' }
}
async function saveFolder(folder: WebFolder) {
  if (folderRenaming.value !== folder.id) return
  const name = folderDraft.value.trim()
  folderRenaming.value = ''
  if (!name || name === folder.name) return
  try { folder.name = (await api.renameWebFolder(folder.id, name)).name } catch (error) { ElMessage.error(errorMessage(error)) }
}
const folderOf = (key: Key) => folders.value.find(f => f.id === folderOfKey(key))
/** 会话栏的设置：侧栏底部（手机在顶部）的「设置」按钮打开，侧栏空白处右键也行。行和网页组标题有自己的右键菜单，不抢。
 *  生命周期范围按浏览器记住；自动继续是本机节点配置，各浏览器共用。 */
const settingsOpen = ref(false)
type ChatSettings = Pick<NodeConfig, 'chat_retry_max'>
const chatSettings = ref<ChatSettings | null>(null)
async function openSettings() {
  settingsOpen.value = true
  try {
    const { config } = await api.getNode()
    chatSettings.value = { chat_retry_max: config.chat_retry_max }
  } catch (error) { ElMessage.error(errorMessage(error)) }
}
async function saveChatSetting<K extends keyof ChatSettings>(key: K, value: ChatSettings[K]) {
  if (!chatSettings.value || value === null || value === undefined) return
  const before = chatSettings.value[key]
  chatSettings.value = { ...chatSettings.value, [key]: value }
  try { await api.updateNode({ [key]: value }) } catch (error) {
    chatSettings.value = { ...chatSettings.value, [key]: before }
    ElMessage.error(errorMessage(error))
  }
}
/** 手机上长按会话行、分组标题、侧栏空白处，同右键 */
const longPress = useLongPress()
function onSideMenu(event: MouseEvent) {
  const target = event.target as Element
  if (target.closest('.row, .group.web .group-head, input')) return
  event.preventDefault()
  void openSettings()
}
async function headAction(command: string, key: Key) {
  const folder = folderOf(key)
  if (command === 'created' || command === 'updated') {
    const id = folderOfKey(key)
    folderSorts.value = { ...folderSorts.value, [id]: command }
    api.sortWebFolder(id, command).catch(error => ElMessage.error(errorMessage(error)))
  } else if (command === 'add-folder') void addFolder()
  else if (command === 'rename-folder' && folder) void startFolderRename(folder)
  else if (command === 'remove-folder' && folder) {
    // 删分组只删界面上的分组，里面的会话回到默认「网页」组
    try { await api.removeWebFolder(folder.id); await refresh() } catch (error) { ElMessage.error(errorMessage(error)) }
  }
}

const STATUS: Record<string, string> = { busy: '工作中', idle: '空闲', waiting: '等你确认', shell: '在跑命令', closed: '已结束' }
const title = (s: Session) => s.name || s.id.slice(0, 8)
const AI_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
/** 右侧状态列：运行中转圈、等审批亮点，其余显示最后活动时间：今天 时:分，本周内 周一16:40，更早 月-日 时:分，跨年再加年。 */
const running = (s: Session) => s.status === 'busy' || s.status === 'shell'
/** 运行中的转圈：固定留白半圈，另外半圈按代理数 n 等分成 n 段弧，弧和间隔一样长、等间距摆开。
 *  1 个是半圈；2 个是两段 1/4、间隔各 1/4；4 个是四段 1/8、间隔各 1/8。
 *  转速按这些代理的平均吐 token 速度，约 10 个 token 转一圈（最快 0.3 秒、最慢 4 秒一圈）。 */
const SPIN_R = 4.25
const SPIN_C = 2 * Math.PI * SPIN_R
function spinDash(s: Session) {
  const n = Math.max(1, s.agents ?? 1)
  const seg = (SPIN_C / (2 * n)).toFixed(2)
  return `${seg} ${seg}`
}
function spinStyle(s: Session) {
  const rate = s.tokens_per_sec ?? 0
  // 最近一分钟没出 token（等工具、等子代理、空转）就停住不转，弧段还在表示仍在运行
  if (rate <= 0) return { animationPlayState: 'paused' }
  return { animationDuration: `${Math.min(4, Math.max(0.3, 10 / rate)).toFixed(2)}s` }
}
/** 生命周期：每组从组里最早的记录到现在共用一条轴，每个会话在工作的时段画细线、颜色随 AI，空闲处不画；
 *  画哪种时间由「统计」决定（默认每次回复从提问到停下一段）。
 *  后端每分钟才更新一次时段，轴的终点也每分钟走一次；正在运行的会话最后一段接到现在。 */
const axisNow = ref(Date.now())
let axisTimer = 0
/** 轴最长回看多久（小时，0 = 不限，从组里最早的记录画起）；在「设置」里改，按浏览器记住。 */
const AXIS_RANGE_KEY = 'lingnet:sessions:axis-hours'
const AXIS_RANGES = [{ hours: 0, label: '不限' }, { hours: 168, label: '最近 7 天' }, { hours: 24, label: '最近 24 小时' }, { hours: 6, label: '最近 6 小时' }]
const axisHours = ref(Number(readStorage(AXIS_RANGE_KEY)) || 0)
function setAxisHours(hours: number) {
  axisHours.value = hours
  writeStorage(AXIS_RANGE_KEY, String(hours))
}
/** 统计口径：回复（提问到这一轮结束，默认）、模型输出（只算模型在生成）；按浏览器记住。 */
const SPAN_KIND_KEY = 'lingnet:sessions:span-kind'
const SPAN_KINDS: { value: SpanKind; label: string; tip: string }[] = [
  { value: 'turn', label: '回复', tip: '每次回复从提问到这一轮结束画一段' },
  { value: 'model', label: '模型输出', tip: '只画模型在生成的时段（含等接口），跑工具的时间不算' },
]
const spanKind = ref<SpanKind>(SPAN_KINDS.some(k => k.value === readStorage(SPAN_KIND_KEY)) ? readStorage(SPAN_KIND_KEY) as SpanKind : 'turn')
function setSpanKind(kind: SpanKind) {
  spanKind.value = kind
  writeStorage(SPAN_KIND_KEY, kind)
  void refresh()
}
type Axis = { from: number; span: number }
function axisOf(items: Session[]): Axis | null {
  const starts = items.flatMap(s => s.spans?.length ? [s.spans[0]![0]!] : [])
  if (!starts.length) return null
  const limit = axisHours.value ? axisNow.value - axisHours.value * 3600_000 : -Infinity
  const from = Math.max(Math.min(...starts), limit)
  return axisNow.value > from ? { from, span: axisNow.value - from } : null
}
const pct = (x: number) => `${Math.round(x * 10000) / 100}%`
/** 每段至少 2px（几分钟的回复放在一天的轴上不到 1px，看不见），相邻两段之间留 1px 缝 */
function segments(s: Session, axis: Axis) {
  const spans = (s.spans ?? []).map(([a = 0, b = 0]) => [a, b] as [number, number])
  const last = spans[spans.length - 1]
  // 正在跑的会话，回复口径的最后一段接到现在（模型、工具口径分不清此刻在哪一段，不接）
  if (last && running(s) && spanKind.value === 'turn') last[1] = axisNow.value
  return spans.filter(([, b]) => b >= axis.from).map(([a, b]) => {
    a = Math.max(a, axis.from)
    return { left: pct((a - axis.from) / axis.span), width: `max(2px, calc(${pct((b - a) / axis.span)} - 1px))` }
  })
}

/** 悬停说明：弧段数 = 并发代理数，转速 ≈ 每 10 个 token 一圈。 */
const spinTip = (s: Session) => [`${s.agents ?? 1} 个代理在跑（${s.agents ?? 1} 段弧）`,
  s.tokens_per_sec ? `平均约 ${s.tokens_per_sec} tokens/秒，约 10 个 token 转一圈` : '最近一分钟没出 token，暂停不转'].join('\n')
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
const rowTip = (s: Session) => s.ai === DEVICE ? `和 ${s.name} 互发的消息与文件（不经 AI）` : [AI_LABEL[s.ai] || s.ai, STATUS[s.status], s.created_at ? `创建 ${formatStamp(s.created_at)}` : '', s.updated_at ? `最近 ${formatStamp(s.updated_at)}` : '', s.cwd].filter(Boolean).join('\n')

/** 手机下拉：value 用 ai/id。 */
const mobileValue = computed(() => selected.value.id ? `${selected.value.ai}/${selected.value.id}` : '')
function onMobilePick(value: string) {
  const [ai = '', ...rest] = value.split('/')
  select({ ai, id: rest.join('/') })
}

const narrow = ref(false)
/** 旁问栏：整页够宽（侧栏 230 + 对话区 952 + 旁问 340）且选中的是 CC 会话时，紧贴对话区右边，余下空白留在最右；窄屏、手机不显示。 */
const BTW_MIN_WIDTH = 1530
const root = ref<HTMLElement>()
const wide = ref(false)
let resize: ResizeObserver | undefined
const btw = computed(() => wide.value && !narrow.value && selected.value.ai === 'claude-code' && selected.value.id
  ? { ai: selected.value.ai, id: selected.value.id, cwd: current.value?.cwd ?? '' } : null)
let media: MediaQueryList | undefined
const syncNarrow = () => { narrow.value = !!media?.matches }
let timer = 0
function onHash() {
  const next = parseHash()
  if (window.location.hash.startsWith('#sessions')) selected.value = next
}

onMounted(async () => {
  resize = new ResizeObserver(([entry]) => { wide.value = (entry?.contentRect.width ?? 0) >= BTW_MIN_WIDTH })
  if (root.value) resize.observe(root.value)
  media = window.matchMedia('(max-width: 768px)')
  syncNarrow()
  media.addEventListener('change', syncNarrow)
  window.addEventListener('hashchange', onHash)
  document.addEventListener('visibilitychange', markSeen)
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
  axisTimer = window.setInterval(() => { axisNow.value = Date.now() }, 60_000)
})
onBeforeUnmount(() => {
  clearInterval(timer)
  clearInterval(axisTimer)
  media?.removeEventListener('change', syncNarrow)
  resize?.disconnect()
  window.removeEventListener('hashchange', onHash)
  document.removeEventListener('visibilitychange', markSeen)
})
</script>

<template>
  <div ref="root" class="sessions-panel" :class="{ narrow, 'with-btw': !!btw }">
    <aside v-if="!narrow" class="side">
      <!-- 每组一节：组标题固定，组内各自滚动；活组按内容撑开，历史占满剩下的高度 -->
      <div class="list" @contextmenu="onSideMenu" @contextmenu.capture="longPress.onContextmenu" @click.capture="longPress.onClickCapture"
        @touchstart.passive="longPress.onTouchstart" @touchmove.passive="longPress.onTouchmove" @touchend="longPress.onTouchend" @touchcancel="longPress.onTouchend">
        <section v-for="g in groups" :key="g.key" class="group" :class="[isWeb(g.key) ? 'web' : g.key, { expanded: g.expanded }]">
          <!-- 右键网页组标题：新建、重命名、删除分组 -->
          <el-dropdown trigger="contextmenu" :trigger-keys="[]" class="row-menu" :disabled="!isWeb(g.key)" @command="(c: string) => headAction(c, g.key)">
          <div
            class="group-head" :class="{ drop: dragHead === g.key, 'has-current': !g.expanded && (current ? g.items.includes(current) : g.key === 'history' && !!selected.id) }" @click="toggle(g.key)"
            @dblclick="g.key.startsWith('f:') && folderOf(g.key) && startFolderRename(folderOf(g.key)!)"
            @dragover="onHeadDragOver($event, g.key)" @dragleave="dragHead = ''" @drop.prevent="onHeadDrop(g.key)"
          >
            <input
              v-if="g.key.startsWith('f:') && folderRenaming === folderOfKey(g.key)" :ref="(el: unknown) => { folderInput = el as HTMLInputElement }"
              v-model="folderDraft" class="rename" maxlength="60"
              @click.stop @keydown="onFolderKey($event, folderOf(g.key)!)" @blur="saveFolder(folderOf(g.key)!)"
            >
            <span v-else class="head-label">{{ g.label }}</span><span v-if="g.key !== 'history'" class="count">{{ g.items.length }}</span>
            <!-- 历史按 AI 各一个标签：显示条目数，点击开关这个来源；放不下时这一段横向滚动，组名和展开箭头不动 -->
            <span v-if="g.key === 'history'" class="chips">
            <button
              v-for="b in (g.key === 'history' ? backends : [])" :key="b.id" class="chip"
              :class="[`ai-${b.id}`, { on: historyAis.includes(b.id) }]" :title="b.label" @click.stop="toggleAi(b.id)"
            >{{ AI_SHORT[b.id] ?? b.label }} {{ historyCounts[b.id] ?? 0 }}</button>
            <button
              v-if="g.key === 'history' && conversations.length" class="chip ai-device" :class="{ on: historyAis.includes(DEVICE) }"
              :title="deviceUnread ? `和其他设备互发的消息与文件，${deviceUnread} 条未读` : '和其他设备互发的消息与文件（不经 AI）'" @click.stop="toggleAi(DEVICE)"
            >工程 {{ conversations.length }}<i v-if="deviceUnread" class="unread" /></button>
            </span>
            <!-- 新会话只属于网页组：标题右边按 AI 各一个 -->
            <span v-if="isWeb(g.key)" class="adds">
              <button
                v-for="b in backends" :key="b.id" class="add" :class="[`ai-${b.id}`, { on: !selected.id && currentInfo?.id === b.id }]"
                :disabled="!b.available" :title="`新建 ${b.label} 会话`" @click.stop="startNew(b.id, folderOfKey(g.key))"
              >{{ (AI_SHORT[b.id] ?? b.label).toLowerCase() }}</button>
            </span>
            <span class="chevron">{{ g.expanded ? '⌄' : '›' }}</span>
          </div>
            <template #dropdown>
              <el-dropdown-menu class="sessions-context-menu">
                <el-dropdown-item command="created">{{ (folderSorts[folderOfKey(g.key)] ?? 'created') === 'created' ? '✓ ' : '' }}按创建顺序</el-dropdown-item>
                <el-dropdown-item command="updated">{{ folderSorts[folderOfKey(g.key)] === 'updated' ? '✓ ' : '' }}按更新时间</el-dropdown-item>
                <el-dropdown-item v-if="g.key === 'web'" command="add-folder" divided>新建分组</el-dropdown-item>
                <template v-if="g.key.startsWith('f:')">
                  <el-dropdown-item command="rename-folder" divided>重命名分组</el-dropdown-item>
                  <el-dropdown-item command="remove-folder">删除分组（会话回到网页组）</el-dropdown-item>
                </template>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <div v-if="g.expanded && g.key === 'history'" class="filter">
              <input v-model="query" class="search" placeholder="搜索名称、目录" @input="onSearch">
          </div>
          <div v-if="g.expanded" class="group-body" @scroll.passive="g.key === 'history' && onListScroll($event)">
            <el-dropdown
              v-for="s in g.items" :key="keyOf(s)" trigger="contextmenu" :trigger-keys="[]" class="row-menu" :disabled="s.ai === DEVICE"
              @command="(c: string) => action(c, s)"
            >
              <a
                :href="hrefOf(s)" class="row"
                :class="[`ai-${s.ai}`, { active: current === s, drop: isWeb(g.key) && dragging && dragging !== keyOf(s) && dragOver === keyOf(s) }]"
                :title="rowTip(s)"
                :draggable="isWeb(g.key)"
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
                  <svg v-if="running(s)" class="spin" viewBox="0 0 12 12" :style="spinStyle(s)"><title>{{ spinTip(s) }}</title><circle cx="6" cy="6" :r="SPIN_R" :stroke-dasharray="spinDash(s)" /></svg>
                  <span v-else-if="s.status === 'waiting'" class="ask" />
                  <span v-else-if="s.unread" class="badge">{{ s.unread }}</span>
                  <template v-else><span v-if="s.failed" class="failed" title="最近一轮因 API 报错中断，等「继续」" /><span v-else-if="s.unseen" class="unseen" title="跑完了还没看" />{{ shortStamp(s.updated_at) }}</template>
                </span>
                <span v-if="g.axis && s.spans?.length" class="timeline">
                  <i v-for="(seg, n) in segments(s, g.axis)" :key="n" :style="seg" />
                </span>
              </a>
              <template #dropdown>
                <el-dropdown-menu class="sessions-context-menu">
                  <el-dropdown-item v-if="canRename(s)" command="rename">重命名</el-dropdown-item>
                  <el-dropdown-item
                    v-if="canRenew(s, g.key)" command="renew" :disabled="running(s) || !!s.run_id || s.status === 'waiting'" :title="renewTip(g.key)"
                  >换新</el-dropdown-item>
                  <el-dropdown-item command="copy-id">复制会话 ID</el-dropdown-item>
                  <el-dropdown-item v-if="isWeb(g.key)" command="close" divided :disabled="!!s.run_id">关闭（移入历史）</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <p v-if="g.key === 'history' && historyLoading" class="hint">加载中…</p>
          </div>
        </section>
      </div>
      <button class="side-settings" title="会话栏设置（侧栏空白处右键也能打开）" @click="openSettings">
        <svg class="gear-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>设置
      </button>
    </aside>
    <el-dialog v-model="settingsOpen" title="会话栏设置" width="min(360px, 92vw)" append-to-body>
      <div class="setting">
        <span class="setting-label" title="每组的生命周期从多久以前画起：取组里最早创建的会话，但最多回看到这里；不限 = 从最早创建的会话画起">生命周期</span>
        <el-radio-group :model-value="axisHours" size="small" @update:model-value="(v) => setAxisHours(Number(v))">
          <el-radio-button v-for="r in AXIS_RANGES" :key="r.hours" :value="r.hours">{{ r.label.replace('最近 ', '') }}</el-radio-button>
        </el-radio-group>
      </div>
      <div class="setting">
        <span class="setting-label" title="生命周期每段画的是什么时间">统计</span>
        <el-radio-group :model-value="spanKind" size="small" @update:model-value="(v) => setSpanKind(v as SpanKind)">
          <el-radio-button v-for="k in SPAN_KINDS" :key="k.value" :value="k.value" :title="k.tip">{{ k.label }}</el-radio-button>
        </el-radio-group>
      </div>
      <template v-if="chatSettings">
        <div class="setting">
          <span class="setting-label" title="Claude Code 会话（网页和 iTerm2 终端里的都算）中途 API 报错时，在同一会话自动发「继续」，最多连续几次；用完仍失败就写交接文件、新开会话接着做，接替不限次数">自动继续</span>
          <el-input-number :model-value="chatSettings.chat_retry_max" :min="0" :max="20" size="small" controls-position="right"
                           @change="(v: number | undefined) => saveChatSetting('chat_retry_max', v ?? 0)" />
          <span class="unit">次</span>
        </div>
      </template>
    </el-dialog>

    <section class="main">
      <div v-if="narrow" class="picker">
        <el-select :model-value="mobileValue" placeholder="新会话" class="picker-select" popper-class="sessions-picker" fit-input-width filterable @update:model-value="onMobilePick" @visible-change="(v: boolean) => v && !historyList.length && loadHistory(true)">
          <el-option-group v-for="g in groups" :key="g.key" :label="g.label">
            <el-option v-for="s in g.items" :key="keyOf(s)" :value="keyOf(s)" :label="title(s)">
              <span class="option" :class="`ai-${s.ai}`"><span class="name">{{ title(s) }}</span><span class="state" :class="s.status"><svg v-if="running(s)" class="spin" viewBox="0 0 12 12" :style="spinStyle(s)"><title>{{ spinTip(s) }}</title><circle cx="6" cy="6" :r="SPIN_R" :stroke-dasharray="spinDash(s)" /></svg><span v-else-if="s.status === 'waiting'" class="ask" /><span v-else-if="s.unread" class="badge">{{ s.unread }}</span><template v-else><span v-if="s.failed" class="failed" /><span v-else-if="s.unseen" class="unseen" />{{ shortStamp(s.updated_at) }}</template></span></span>
            </el-option>
          </el-option-group>
        </el-select>
        <!-- 与侧栏一致：按 AI 各一个新建按钮 -->
        <button
          v-for="b in backends" :key="b.id" class="new-ai" :class="[`ai-${b.id}`, { on: !selected.id && currentInfo?.id === b.id }]"
          :disabled="!b.available" :title="`新建 ${b.label} 会话`" @click="startNew(b.id)"
        >{{ (AI_SHORT[b.id] ?? b.label).toLowerCase() }}</button>
        <button class="new-ai gear" title="会话栏设置" @click="openSettings"><svg class="gear-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg></button>
      </div>
      <MessagesPanel v-if="selected.ai === DEVICE && selected.id" :peer="selected.id" />
      <TerminalView v-else-if="mirror && current" :session="current" />
      <ChatView
        v-else-if="currentInfo" :key="currentInfo.id" :info="currentInfo"
        :session-id="selected.id || null" :run-id="current?.run_id ?? null" :cwd="current?.cwd ?? ''"
        @session="onSession" @changed="refresh"
      />
    </section>
    <BtwPanel v-if="btw" :ai="btw.ai" :session-id="btw.id" :cwd="btw.cwd" />
  </div>
</template>

<style scoped>
/* 手机长按当右键：不弹系统的链接菜单、不选中文字 */
@media (hover: none) { .list { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; } .list input { -webkit-user-select: text; user-select: text; } }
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
.head-label, .count { flex: none; white-space: nowrap; }
.count { color: #c0c4cc; }
.chips { flex: 1 1 auto; min-width: 0; display: flex; gap: 4px; overflow-x: auto; scrollbar-width: thin; }
.chevron { flex: none; width: 12px; margin-left: auto; text-align: center; }
.adds + .chevron { margin-left: 4px; }
.adds { margin-left: auto; display: flex; gap: 2px; }
.add { padding: 0 5px; border: 0; border-radius: 4px; background: none; font: inherit; font-size: 12px; cursor: pointer; }
.add { color: var(--ai, #909399); }
.add:hover { background: color-mix(in srgb, var(--ai, #409eff) 10%, transparent); }
.add.on { font-weight: 600; background: color-mix(in srgb, var(--ai, #409eff) 10%, transparent); }
.add:disabled { color: #dcdfe6; cursor: default; background: none; }
.filter { display: flex; align-items: center; gap: 4px; margin: 2px 4px 4px 0; }
.chip { flex: none; padding: 0 5px; border: 1px solid color-mix(in srgb, var(--ai, #909399) 25%, #fff); border-radius: 4px; background: #fff; color: color-mix(in srgb, var(--ai, #909399) 45%, #fff); font: inherit; font-size: 10px; line-height: 15px; white-space: nowrap; cursor: pointer; }
.chip.on { border-color: var(--ai, #409eff); color: var(--ai, #409eff); background: color-mix(in srgb, var(--ai, #409eff) 8%, #fff); }
.search { flex: 1; min-width: 0; box-sizing: border-box; padding: 3px 8px; border: 1px solid #dcdfe6; border-radius: 4px; font: inherit; font-size: 12px; outline: none; }
.search:focus { border-color: #409eff; }
.row-menu { display: block; }
.group > .row-menu { flex: none; }
.setting { display: flex; align-items: center; gap: 12px; }
.setting + .setting { margin-top: 12px; }
.setting-label { width: 72px; flex: none; color: #606266; font-size: 13px; cursor: help; }
.setting .el-input-number { width: 96px; }
.unit { margin-left: -6px; color: #909399; font-size: 12px; }
.side-settings { flex: none; align-self: flex-start; display: inline-flex; align-items: center; gap: 5px; margin: 0 0 8px 6px; padding: 5px 10px; border: 0; border-radius: 6px; background: transparent; color: #909399; font: inherit; font-size: 13px; cursor: pointer; }
.gear-icon { width: 16px; height: 16px; flex: none; }
.side-settings:hover { background: #f0f2f5; color: #606266; }
:global(.sessions-context-menu) { width: max-content; }
.timeline { position: absolute; left: 8px; right: 6px; bottom: 0; height: 1.5px; pointer-events: none; }
.timeline i { position: absolute; top: 0; bottom: 0; background: var(--ai, #909399); opacity: .7; border-radius: 1px; }
.row { position: relative; display: flex; align-items: center; gap: 6px; padding: 3px 6px 3px 8px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; color: #303133; text-decoration: none; }
.row:hover { background: #f0f2f5; }
.row.active { background: #e8f1fd; }
/* 选中的会话在折叠的组里：组标题标成选中色，知道它在哪 */
.group-head.has-current { background: #e8f1fd; }
.row.drop, .group-head.drop { outline: 1px dashed #c0c4cc; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rename { flex: 1; min-width: 0; width: 0; font: inherit; border: 1px solid #409eff; border-radius: 3px; padding: 0 3px; outline: none; }
/* 右侧状态列定宽右对齐：时间、转圈、等审批共用一格；颜色区分 AI，标题保持黑色留给以后的业务分类。 */
.state { flex: none; min-width: 34px; white-space: nowrap; display: flex; justify-content: flex-end; align-items: center; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--ai, #a8abb2); }
.ai-claude-code { --ai: #d97757; }
.ai-codex { --ai: #4a7fd1; }
.ai-device { --ai: #529b2e; }
.unread { display: inline-block; width: 6px; height: 6px; margin: 0 0 1px 3px; border-radius: 50%; background: #f56c6c; vertical-align: middle; }
.unseen { flex: none; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: #409eff; }
.failed { flex: none; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: #f56c6c; }
.badge { min-width: 14px; padding: 0 4px; border-radius: 7px; background: #f56c6c; color: #fff; font-size: 10px; line-height: 14px; text-align: center; }
.state.closed { opacity: .55; }
.spin { width: 11px; height: 11px; animation: spin 4s linear infinite; }
.spin circle { fill: none; stroke: var(--ai, #409eff); stroke-width: 1.5; }
.ask { width: 7px; height: 7px; border-radius: 50%; background: #f56c6c; animation: pulse 1.2s ease-in-out infinite; }
.hint { color: #909399; font-size: 12px; padding: 4px 8px; margin: 0; }
.with-btw .main { flex: 0 1 952px; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.main > :last-child { flex: 1; min-height: 0; }
.picker { flex: none; display: flex; gap: 6px; padding: 8px 12px 0; }
.picker-select { flex: 1; min-width: 0; }
.new-ai { flex: none; padding: 0 10px; border: 1px solid color-mix(in srgb, var(--ai, #909399) 35%, #fff); border-radius: 4px; background: #fff; color: var(--ai, #606266); font: inherit; font-size: 13px; cursor: pointer; }
.new-ai.on { background: color-mix(in srgb, var(--ai, #409eff) 10%, #fff); font-weight: 600; }
.new-ai:disabled { color: #dcdfe6; border-color: #ebeef5; cursor: default; }
.new-ai.gear { display: inline-flex; align-items: center; padding: 0 8px; color: #909399; }
/* 手机下拉：弹层与选择框同宽，长名省略，右侧状态列和电脑侧栏一致（时间 / 转圈 / 等审批 / 未读 / 待阅读蓝点）。 */
.option { display: flex; align-items: center; gap: 6px; width: 100%; }
@keyframes pulse { 50% { opacity: .35 } }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
