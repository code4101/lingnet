<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import {
  errorMessage, formatSize, formatTime, useApi, type Conversation, type DeviceMessage, type SpeedTest,
} from './api'

/** 消息与文件：和其他设备互发消息、收发文件、测链路。文件分块并行传输，可随时取消。 */
const api = useApi()

const conversations = ref<Conversation[]>([])
/** 窄屏（手机）：会话列表收成顶部下拉，消息占满整宽。 */
const narrow = ref(false)
let media: MediaQueryList | undefined
const syncNarrow = () => { narrow.value = !!media?.matches }
const currentKey = ref('')
const items = ref<DeviceMessage[]>([])
const draft = ref(''), sending = ref(false), dragging = ref(false)
const speed = ref<SpeedTest | null>(null), testing = ref(false)
/** 正在从浏览器传到本机的文件（之后才发给对方）。 */
const uploads = reactive<{ id: number; name: string; size: number; loaded: number }[]>([])
const rates = reactive<Record<string, number>>({})
const checked = new Set<string>()
const stream = ref<HTMLElement>()
let timer: ReturnType<typeof setTimeout> | undefined
let lastSample: Record<string, { bytes: number; at: number }> = {}
let uploadSeq = 0

const current = computed(() => conversations.value.find(c => c.key === currentKey.value))
const active = computed(() => items.value.some(m => m.status === 'sending' || m.status === 'receiving') || uploads.length > 0)
const reachable = computed(() => !!current.value?.peer_id)
const outdated = computed(() => !!current.value?.peer_id && current.value.status !== 'error' && current.value.status !== 'unknown' && !current.value.capabilities.includes('messages'))

const STATUS_LABEL: Record<string, string> = {
  sending: '发送中', sent: '已送达', receiving: '接收中', received: '已收到', failed: '失败', cancelled: '已取消',
}

async function loadConversations() {
  try {
    conversations.value = await api.conversations()
    if (!currentKey.value && conversations.value.length) await open(conversations.value[0].key)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function open(key: string) {
  currentKey.value = key
  speed.value = null
  items.value = []
  lastSample = {}
  await refresh(true)
  const peerId = current.value?.peer_id
  // 打开时顺手检查一次对端，刷新它支持的功能（旧版本不支持消息与文件）。
  if (peerId && !checked.has(peerId)) {
    checked.add(peerId)
    api.checkPeer(peerId).then(() => loadConversations()).catch(() => {})
  }
}

async function refresh(scroll = false) {
  const key = currentKey.value
  if (!key) return
  try {
    const list = await api.messages(key)
    if (currentKey.value !== key) return
    const nearBottom = !stream.value || stream.value.scrollHeight - stream.value.scrollTop - stream.value.clientHeight < 80
    const grew = list.length !== items.value.length
    sampleRates(list)
    items.value = list
    if (list.some(m => m.direction === 'in' && !m.read_at && m.status === 'received')) {
      await api.markRead(key)
      const conv = conversations.value.find(c => c.key === key)
      if (conv) conv.unread = 0
    }
    if (scroll || (grew && nearBottom)) await scrollToBottom()
  } catch (error) { if (scroll) ElMessage.error(errorMessage(error)) }
}

/** 由前后两次轮询的已传字节估算速率。 */
function sampleRates(list: DeviceMessage[]) {
  const now = Date.now()
  const next: typeof lastSample = {}
  for (const m of list) {
    if (m.status !== 'sending' && m.status !== 'receiving') continue
    const prev = lastSample[m.id]
    if (prev && now > prev.at) rates[m.id] = ((m.done_bytes - prev.bytes) * 1000) / (now - prev.at)
    next[m.id] = { bytes: m.done_bytes, at: now }
  }
  lastSample = next
}

async function scrollToBottom() {
  await nextTick()
  if (stream.value) stream.value.scrollTop = stream.value.scrollHeight
}

function schedule() {
  clearTimeout(timer)
  timer = setTimeout(async () => {
    await Promise.all([refresh(), api.conversations().then(list => { conversations.value = list }).catch(() => {})])
    schedule()
  }, active.value ? 1000 : 4000)
}

async function sendText() {
  const text = draft.value.trim()
  if (!text || sending.value || !currentKey.value) return
  sending.value = true
  try {
    const message = await api.sendText(currentKey.value, text)
    draft.value = ''
    if (message.status === 'failed') ElMessage.error(`发送失败：${message.error}`)
    await refresh(true)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { sending.value = false }
}

function onKeydown(event: Event) {
  if (!(event instanceof KeyboardEvent) || event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void sendText()
}

async function sendBrowserFiles(files: File[]) {
  const key = currentKey.value
  if (!key || !files.length) return
  for (const file of files) {
    const entry = reactive({ id: ++uploadSeq, name: file.name, size: file.size, loaded: 0 })
    uploads.push(entry)
    schedule()
    try {
      const local = await api.uploadLocal(file, loaded => { entry.loaded = loaded })
      await api.sendFile(key, local.path)
    } catch (error) {
      ElMessage.error(`${file.name}：${errorMessage(error)}`)
    } finally {
      uploads.splice(uploads.indexOf(entry), 1)
    }
    await refresh(true)
  }
}

function pickFiles() {
  const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true })
  input.onchange = () => void sendBrowserFiles(Array.from(input.files ?? []))
  input.click()
}

async function askPath(title: string, placeholder: string) {
  try {
    const { value } = await ElMessageBox.prompt('', title, { inputPlaceholder: placeholder, confirmButtonText: '确定', cancelButtonText: '取消' })
    return String(value || '').trim()
  } catch { return '' }
}

async function onMenu(command: string) {
  if (command === 'files') return pickFiles()
  const key = currentKey.value
  if (!key) return
  const local = command === 'path'
  const path = await askPath(local ? '发送本机文件或目录' : `从 ${current.value?.name} 取回`,
    local ? '本机绝对路径，目录会打包成 zip' : '对方设备上的绝对路径，目录会打包成 zip')
  if (!path) return
  try {
    await (local ? api.sendFile(key, path) : api.fetchFile(key, path))
    await refresh(true)
    schedule()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function cancel(message: DeviceMessage) {
  try { await api.cancelTransfer(message.id); await refresh() } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function download(message: DeviceMessage) {
  try { await api.downloadFile(message.id, message.file_name) } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function reveal(message: DeviceMessage) {
  try { await api.revealFile(message.id) } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function runSpeedtest() {
  if (!currentKey.value) return
  testing.value = true
  speed.value = null
  try { speed.value = await api.speedtest(currentKey.value) } catch (error) { ElMessage.error(errorMessage(error)) } finally { testing.value = false }
}

function onDrop(event: DragEvent) {
  dragging.value = false
  if (!reachable.value) return
  void sendBrowserFiles(Array.from(event.dataTransfer?.files ?? []))
}

function onPaste(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files ?? [])
  if (!files.length || !reachable.value) return
  event.preventDefault()
  void sendBrowserFiles(files)
}

const percent = (m: DeviceMessage) => m.file_size ? Math.min(100, Math.round((m.done_bytes / m.file_size) * 100)) : 0
const rate = (m: DeviceMessage) => rates[m.id] ? `${formatSize(Math.max(0, rates[m.id]))}/s` : ''
const canOpen = (m: DeviceMessage) => (m.status === 'received' || m.status === 'sent') && !!m.file_path
const who = (m: DeviceMessage) => m.direction === 'out' ? '我' : (m.peer_name || m.sender.display_name || '对方')

onMounted(async () => {
  media = window.matchMedia('(max-width: 768px)')
  syncNarrow()
  media.addEventListener('change', syncNarrow)
  await loadConversations()
  schedule()
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  media?.removeEventListener('change', syncNarrow)
})
defineExpose({ reload: loadConversations })
</script>

<template>
  <div class="messages" :class="{ narrow }">
    <aside v-if="!narrow">
      <div v-for="c in conversations" :key="c.key" class="conv" :class="{ active: c.key === currentKey }" @click="open(c.key)">
        <span class="dot" :class="c.status" />
        <span class="name">{{ c.name }}</span>
        <span v-if="c.unread" class="badge">{{ c.unread }}</span>
        <span v-else-if="c.last_at" class="meta">{{ formatTime(c.last_at) }}</span>
      </div>
      <p v-if="!conversations.length" class="empty">还没有连接其他设备，先到“节点与设备”导入对方配置。</p>
    </aside>

    <section class="main" :class="{ dragging }" @dragover.prevent="dragging = reachable" @dragleave.self="dragging = false" @drop.prevent="onDrop">
      <header v-if="current">
        <el-select v-if="narrow" :model-value="currentKey" class="picker" @update:model-value="(key: string) => open(key)">
          <el-option v-for="c in conversations" :key="c.key" :value="c.key" :label="c.name">
            <span class="option"><span class="dot" :class="c.status" />{{ c.name }}<span v-if="c.unread" class="badge">{{ c.unread }}</span></span>
          </el-option>
        </el-select>
        <strong v-else>{{ current.name }}</strong>
        <span v-if="speed && narrow" class="muted">{{ speed.rtt_ms.min }}ms</span>
        <span v-else-if="speed" class="muted speed">
          延迟 {{ speed.rtt_ms.min }}ms · 下行 {{ speed.download_mbps.single }} / {{ speed.download_mbps.parallel }} Mbps（单流 / {{ speed.streams.download }} 路）· 上行 {{ speed.upload_mbps.single }} / {{ speed.upload_mbps.parallel }} Mbps（单流 / {{ speed.streams.upload }} 路）
        </span>
        <span class="spacer" />
        <el-button v-if="reachable" size="small" text :loading="testing" @click="runSpeedtest">{{ testing ? '测速中' : '测速' }}</el-button>
      </header>
      <div v-if="outdated" class="notice">对方的灵网版本较旧，还不支持消息与文件，需要先更新对方。</div>
      <div ref="stream" class="stream">
        <div v-for="m in items" :key="m.id" class="row" :class="m.direction">
          <div class="bubble" :class="[m.kind, m.status]">
            <div class="head"><span>{{ who(m) }}</span><span>{{ formatTime(m.created_at) }}</span>
              <span v-if="m.status !== 'received' && m.status !== 'sent'" class="state">{{ STATUS_LABEL[m.status] }}</span></div>
            <div v-if="m.kind === 'text'" class="text">{{ m.text }}</div>
            <template v-else>
              <div class="file-row">
                <span class="icon">📄</span>
                <span class="fname" :title="m.file_path || m.file_name">{{ m.file_name }}</span>
                <span class="muted">{{ m.file_size ? formatSize(m.file_size) : '' }}</span>
              </div>
              <div v-if="m.text" class="note">{{ m.text }}</div>
              <div v-if="m.status === 'sending' || m.status === 'receiving'" class="progress">
                <el-progress :percentage="percent(m)" :stroke-width="6" :show-text="false" />
                <span class="muted">{{ percent(m) }}% {{ rate(m) }}</span>
                <button class="link danger" @click="cancel(m)">取消</button>
              </div>
              <div v-else-if="canOpen(m)" class="ops">
                <button class="link" @click="download(m)">下载</button>
                <button class="link" @click="reveal(m)">在文件夹中显示</button>
              </div>
            </template>
            <div v-if="m.error" class="error">{{ m.error }}</div>
          </div>
        </div>
        <div v-for="u in uploads" :key="u.id" class="row out">
          <div class="bubble file sending">
            <div class="file-row"><span class="icon">📄</span><span class="fname">{{ u.name }}</span><span class="muted">{{ formatSize(u.size) }}</span></div>
            <div class="progress"><el-progress :percentage="u.size ? Math.round(u.loaded / u.size * 100) : 0" :stroke-width="6" :show-text="false" /><span class="muted">读入本机</span></div>
          </div>
        </div>
        <p v-if="current && !items.length && !uploads.length" class="welcome">
          给 <strong>{{ current.name }}</strong> 发消息或文件（可拖入、粘贴），也可以从对方取回文件。
        </p>
      </div>
      <footer v-if="current">
        <el-input v-model="draft" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" :disabled="!reachable"
          :placeholder="reachable ? '消息（Enter 发送，Shift+Enter 换行）' : '对方不在本机的设备名录里，无法回复'" @keydown="onKeydown" @paste="onPaste" />
        <el-dropdown trigger="click" :disabled="!reachable" @command="onMenu">
          <el-button :disabled="!reachable">文件 ▾</el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="files">选择文件发送…</el-dropdown-item>
              <el-dropdown-item command="path">发送本机路径…</el-dropdown-item>
              <el-dropdown-item command="fetch" divided>从对方取回…</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button type="primary" :loading="sending" :disabled="!reachable || !draft.trim()" @click="sendText">发送</el-button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.messages { flex: 1; min-height: 0; display: flex; background: #fff; }
aside { width: 220px; flex: none; padding: 8px; border-right: 1px solid #e4e7ed; background: #fafbfc; overflow-y: auto; }
.conv { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; cursor: pointer; font-size: 13px; }
.conv:hover { background: #f0f2f5; }
.conv.active { background: #e6f0fc; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.meta { font-size: 11px; color: #909399; }
.badge { min-width: 16px; padding: 0 5px; border-radius: 8px; background: #f56c6c; color: #fff; font-size: 11px; line-height: 16px; text-align: center; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #c0c4cc; flex: none; }
.dot.available { background: #67c23a; }
.dot.degraded, .dot.disabled { background: #e6a23c; }
.dot.error { background: #f56c6c; }
.empty { color: #909399; font-size: 12px; padding: 8px; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; position: relative; }
.main.dragging::after { content: '松开发送给对方'; position: absolute; inset: 8px; border: 2px dashed #409eff; border-radius: 10px; background: rgba(236, 245, 255, .85); display: flex; align-items: center; justify-content: center; color: #409eff; font-size: 15px; pointer-events: none; }
header { display: flex; align-items: center; gap: 10px; height: 44px; flex: none; padding: 0 16px; border-bottom: 1px solid #ebeef5; }
.spacer { flex: 1; }
.muted { color: #909399; font-size: 12px; }
.speed { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.notice { padding: 6px 16px; background: #fdf6ec; color: #b88230; font-size: 12px; }
.stream { flex: 1; min-height: 0; overflow-y: auto; padding: 16px max(16px, calc((100% - 880px) / 2)); display: flex; flex-direction: column; gap: 10px; }
.row { display: flex; }
.row.out { justify-content: flex-end; }
.bubble { max-width: 75%; border-radius: 10px; padding: 6px 12px 8px; background: #f4f4f5; font-size: 14px; }
.row.out .bubble { background: #ecf5ff; }
.bubble.failed { background: #fef0f0; }
.bubble.file { min-width: 260px; }
.head { display: flex; gap: 8px; font-size: 11px; color: #909399; margin-bottom: 2px; }
.state { color: #e6a23c; }
.bubble.failed .state { color: #f56c6c; }
.text, .note { white-space: pre-wrap; word-break: break-word; }
.note { font-size: 13px; color: #606266; margin-top: 2px; }
/* 文件名那一行；不能叫 .file——文件消息的气泡本身带 file 类（m.kind），会被一起改成横排 */
.file-row { display: flex; align-items: center; gap: 6px; }
.fname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.progress { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.progress .el-progress { flex: 1; }
.ops { display: flex; gap: 12px; margin-top: 2px; }
.link { border: 0; background: none; padding: 0; color: #409eff; font-size: 12px; cursor: pointer; }
.link.danger { color: #f56c6c; }
.error { color: #f56c6c; font-size: 12px; margin-top: 2px; word-break: break-word; }
.welcome { margin: auto; color: #606266; text-align: center; }
footer { flex: none; display: flex; align-items: flex-end; gap: 8px; padding: 10px max(16px, calc((100% - 880px) / 2)) 16px; border-top: 1px solid #f0f2f5; }
.picker { flex: 1; min-width: 0; width: 100%; }
.narrow .spacer { display: none; }
.option { display: flex; align-items: center; gap: 6px; }
.narrow header { padding: 0 12px; gap: 6px; }
.narrow .stream { padding: 12px; }
.narrow .bubble { max-width: 90%; }
.narrow .bubble.file { min-width: 0; }
/* 手机：输入框占满一行，文件、发送按钮放到下一行靠右 */
.narrow footer { flex-wrap: wrap; justify-content: flex-end; padding: 8px 12px 12px; }
.narrow footer > .el-textarea { flex: 1 0 100%; }
</style>
