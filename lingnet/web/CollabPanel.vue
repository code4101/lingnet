<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, formatTime, useApi, type AgentSession, type Peer, type RequestType, type Turn } from './api'

const api = useApi()
const SELF = 'self'
const TYPES: { value: RequestType; label: string }[] = [
  { value: 'ask', label: '询问' }, { value: 'diagnose', label: '排查' }, { value: 'delegate', label: '委托' }, { value: 'repair', label: '修复' },
]
const REPORT_LISTS = [
  ['findings', '发现'], ['actions_taken', '已执行'], ['not_verified', '未核实'], ['suggested_next_steps', '建议下一步'],
] as const

const peers = ref<Peer[]>([])
const target = ref(SELF)
const sessions = ref<AgentSession[]>([])
const current = ref<AgentSession | null>(null)
const draft = ref(''), requestType = ref<RequestType>('ask')
const loading = ref(false), sending = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined

const targetName = computed(() => target.value === SELF ? '本机' : peers.value.find(p => p.id === target.value)?.name ?? target.value)
const busy = computed(() => current.value?.turns?.some(t => t.status === 'pending' || t.status === 'running') ?? false)

const selfId = ref('')
/** 发起方：人，或按节点 id 认出的设备名；认不出时只露 id 前 8 位。 */
function deviceName(id: string) {
  if (!id) return '设备'
  if (id === selfId.value) return '本机'
  return peers.value.find(p => p.node_id === id)?.name || `设备 ${id.slice(0, 8)}`
}
function requesterLabel(session: AgentSession) {
  if (session.requester_kind === 'user') return '我'
  // 有的发起方没报名字，名字字段里存的就是节点 id。
  const named = session.peer_name && session.peer_name !== session.peer_device_id
  return named ? session.peer_name : deviceName(session.peer_device_id)
}

async function loadSessions() {
  loading.value = true
  try { sessions.value = await api.targetSessions(target.value) } catch (error) {
    sessions.value = []
    ElMessage.error(errorMessage(error))
  } finally { loading.value = false }
}

async function open(session: AgentSession | null) {
  clearTimeout(timer)
  current.value = session
  if (!session) return
  try { current.value = await api.targetSession(target.value, session.id) } catch (error) { ElMessage.error(errorMessage(error)) }
  schedule()
}

async function cancel(turn: Turn) {
  try {
    await api.cancelTurn(target.value, turn.id)
    if (current.value) current.value = await api.targetSession(target.value, current.value.id)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

function schedule() {
  clearTimeout(timer)
  if (!busy.value) return
  timer = setTimeout(async () => {
    if (!current.value) return
    const id = current.value.id
    try {
      const detail = await api.targetSession(target.value, id)
      if (current.value?.id === id) current.value = detail
      if (!busy.value) void loadSessions()
    } catch { /* 下次再试 */ }
    schedule()
  }, 3000)
}

async function send() {
  const text = draft.value.trim()
  if (!text || sending.value) return
  sending.value = true
  try {
    const turn: Turn = await api.sendMessage(target.value, current.value?.id ?? null, text, requestType.value)
    draft.value = ''
    await loadSessions()
    await open(sessions.value.find(s => s.id === turn.session_id) ?? { id: turn.session_id } as AgentSession)
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { sending.value = false }
}

function onKey(event: Event | KeyboardEvent) {
  if (!(event instanceof KeyboardEvent)) return
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send() }
}

watch(target, () => { void open(null); void loadSessions() })
onMounted(async () => {
  try {
    const [list, node] = await Promise.all([api.listPeers(), api.getNode()])
    peers.value = list
    selfId.value = node.config.node_id
  } catch (error) { ElMessage.error(errorMessage(error)) }
  await loadSessions()
})
onBeforeUnmount(() => clearTimeout(timer))
defineExpose({ reload: async () => { peers.value = await api.listPeers() } })
</script>

<template>
  <div class="collab">
    <aside>
      <el-select v-model="target" class="target">
        <el-option :value="SELF" label="本机（收到的请求）" />
        <el-option v-for="peer in peers" :key="peer.id" :value="peer.id" :label="peer.name" />
      </el-select>
      <el-button plain type="primary" class="new" @click="open(null)">＋ 新会话</el-button>
      <div v-loading="loading" class="list">
        <div v-for="s in sessions" :key="s.id" class="session" :class="{ active: s.id === current?.id }" @click="open(s)">
          <div class="title"><span class="dot" :class="s.status" />{{ s.title }}</div>
          <div class="meta">{{ requesterLabel(s) }} · {{ formatTime(s.updated_at) }}</div>
        </div>
        <p v-if="!sessions.length && !loading" class="empty">暂无会话</p>
      </div>
    </aside>

    <section class="main">
      <header>
        <strong>{{ current?.title || `新会话 · ${targetName}` }}</strong>
        <span v-if="current" class="muted" :title="`会话 ${current.id}`">{{ requesterLabel(current) }} 发起</span>
      </header>
      <div class="turns">
        <div v-if="!current" class="welcome">
          <p>给 <strong>{{ targetName }}</strong> 的 AI 派一件事。</p>
          <p class="muted">它看不到这里的上下文，写清目标、路径和期望结果。左上角切换设备。</p>
        </div>
        <div v-for="turn in current?.turns ?? []" :key="turn.id" class="turn">
          <div class="ask">
            <el-tag size="small" type="info">{{ TYPES.find(t => t.value === turn.request_type)?.label ?? turn.request_type }}</el-tag>
            <span class="who">{{ turn.requester.kind === 'user' ? '我' : (turn.requester.display_name && turn.requester.display_name !== turn.requester.id ? turn.requester.display_name : deviceName(turn.requester.id)) }}</span>
            <span class="muted">{{ formatTime(turn.created_at) }}</span>
            <div class="text">{{ turn.instruction }}</div>
          </div>
          <div v-if="turn.status === 'pending' || turn.status === 'running'" class="working">
            <span class="spinner" />{{ turn.stage_label || '处理中' }}…
            <button class="stop" title="强制打断这一轮" @click="cancel(turn)">停止</button>
          </div>
          <div v-else class="report" :class="turn.status">
            <!-- 原话回复只显示全文；旧格式的结构化报告才有摘要和分项 -->
            <div v-if="!turn.result_report.final_message || REPORT_LISTS.some(([key]) => key in turn.result_report)" class="summary">
              {{ turn.result_report.summary || turn.error_message }}
            </div>
            <template v-for="[key, label] in REPORT_LISTS" :key="key">
              <div v-if="turn.result_report[key]?.length" class="list-block">
                <span class="label">{{ label }}</span>
                <ul><li v-for="(entry, i) in turn.result_report[key]" :key="i">{{ typeof entry === 'string' ? entry : JSON.stringify(entry) }}</li></ul>
              </div>
            </template>
            <div v-if="turn.result_report.final_message && turn.result_report.final_message !== turn.result_report.summary" class="final">
              {{ turn.result_report.final_message }}
            </div>
          </div>
        </div>
      </div>
      <footer>
        <el-input v-model="draft" type="textarea" :autosize="{ minRows: 2, maxRows: 8 }" :disabled="busy"
          :placeholder="busy ? '等待上一轮完成…' : `给 ${targetName} 的指令（⌘/Ctrl+Enter 发送）`" @keydown="onKey" />
        <div class="actions">
          <el-select v-model="requestType" size="small" class="type">
            <el-option v-for="t in TYPES" :key="t.value" :value="t.value" :label="t.label" />
          </el-select>
          <el-button type="primary" :loading="sending" :disabled="busy || !draft.trim()" @click="send">{{ current ? '追问' : '发送' }}</el-button>
        </div>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.collab { flex: 1; min-height: 0; display: flex; background: #fff; }
aside { width: 260px; flex: none; display: flex; flex-direction: column; gap: 8px; padding: 12px; border-right: 1px solid #e4e7ed; background: #fafbfc; min-height: 0; }
.target, .new { width: 100%; margin: 0; }
.list { flex: 1; overflow-y: auto; min-height: 0; }
.session { padding: 8px 10px; border-radius: 6px; cursor: pointer; margin-bottom: 2px; }
.session:hover { background: #f0f2f5; }
.session.active { background: #e6f0fc; }
.title { font-size: 13px; color: #303133; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; align-items: center; gap: 6px; }
.meta { font-size: 11px; color: #909399; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #c0c4cc; flex: none; }
.dot.completed { background: #67c23a; }
.dot.failed { background: #f56c6c; }
.dot.pending, .dot.running { background: #e6a23c; }
.empty { color: #909399; font-size: 12px; text-align: center; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.main header { display: flex; align-items: center; gap: 10px; height: 44px; flex: none; padding: 0 16px; border-bottom: 1px solid #ebeef5; }
.muted { color: #909399; font-size: 12px; }
.turns { flex: 1; min-height: 0; overflow-y: auto; padding: 16px max(16px, calc((100% - 880px) / 2)); display: flex; flex-direction: column; gap: 14px; }
.welcome { margin: auto; color: #606266; max-width: 520px; text-align: center; }
.turn { display: flex; flex-direction: column; gap: 8px; }
.ask { align-self: flex-end; max-width: 80%; background: #ecf5ff; border-radius: 10px; padding: 8px 12px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.who { font-size: 12px; color: #606266; }
.ask .text { flex-basis: 100%; white-space: pre-wrap; word-break: break-word; font-size: 14px; }
.report { border: 1px solid #e4e7ed; border-radius: 10px; padding: 10px 14px; font-size: 14px; line-height: 1.6; }
.report.failed { border-color: #fbc4c4; background: #fef0f0; }
.summary { font-weight: 600; }
.list-block { margin-top: 6px; }
.label { font-size: 12px; color: #909399; }
.list-block ul { margin: 2px 0 0; padding-left: 20px; }
.final { margin-top: 8px; white-space: pre-wrap; color: #303133; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
.working .stop { margin-left: 4px; padding: 0 8px; border: 1px solid #fbc4c4; border-radius: 4px; background: #fef0f0; color: #f56c6c; font-size: 12px; cursor: pointer; }
.spinner { width: 12px; height: 12px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
footer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 10px max(16px, calc((100% - 880px) / 2)) 16px; border-top: 1px solid #f0f2f5; }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
.type { width: 96px; }
@keyframes spin { to { transform: rotate(360deg) } }
@media (max-width: 768px) { aside { display: none; } }
</style>
