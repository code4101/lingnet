<script setup lang="ts">
import { computed, h, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { XSender } from 'vue-element-plus-x'
import 'vue-element-plus-x/styles/index.css'
import 'x-markdown-vue/style'

import {
  errorMessage, useApi,
  type Attachment, type ChatInfo, type ChatItem, type PermissionAnswer, type PermissionMode, type PermissionRequest,
  type Goal, type OutboxAttachment, type OutboxItem, type OutboxResult, type QueuePlan as QueuePlanState, type RunEvent, type RunSummary, type SessionChannel,
} from '../api'
import type { DisplayItem } from './display'
import MessageItem from './MessageItem.vue'
import PromptRail from './PromptRail.vue'
import QueuedImage from './QueuedImage.vue'
import StickyPrompt from './StickyPrompt.vue'
import ChannelPicker from './ChannelPicker.vue'
import PermissionCard from './PermissionCard.vue'
import ToolGroup from './ToolGroup.vue'
import { adoptMessageIds } from './messageIds'
import { buildBlocks, pushImage, pushUser, turnEndKeys, type Block } from './transcript'
import { provideFeedback } from './feedback'
import { formatChineseCompactNumber } from '../numberFormat'
import { currentStep, formatElapsed } from './progress'
import { ComposerDraft } from './composerDraft'
import { useQueueDrag } from './queueDrag'
import { useStickToBottom } from './stickToBottom'
import { keepVisualLineArrows } from './visualLines'
import { usePriorityShrink } from './composerShrink'
import QueuePlan from './QueuePlan.vue'
import QueuedComments from './QueuedComments.vue'
import { useLongPress } from '../longPress'
import { queuedAt, queuedTip } from './time'
import { localImageUrl } from './localFiles'
import { claim, drop, isRestarting, localItems, sameSession, stash } from './localOutbox'

/** 一个 AI 的本机对话；会话列表由外层「会话」栏管理，这里只显示 sessionId 指定的会话（null 为新会话）。
 *  runId：外层列表里这个会话正在跑的 run，别处（其他标签页）发起的运行据此接上。 */
export interface Quote { text: string; source?: string }
/** embedded：嵌在宿主页面里的会话栏（如读论文的讨论），发起的会话不进灵网会话页的网页组，留在历史。 */
const props = defineProps<{ info: ChatInfo; sessionId: string | null; runId?: string | null; cwd?: string; embedded?: boolean }>()
/** session：新会话拿到 id（外层刷新列表并选中它）；changed：一轮开始或结束，外层可提前刷新状态。 */
const emit = defineEmits<{ session: [id: string]; changed: [] }>()
const api = useApi()
const ai = props.info.id

const MODE_KEY = `lingnet:chat:${ai}:permission-mode`
const MODEL_KEY = `lingnet:chat:${ai}:model`
/** 显式选的供应（AI 搭配的资源 id），按 AI 记住；空为按搭配表自动选 */
const RESOURCE_KEY = `lingnet:chat:${ai}:resource`
const EFFORT_KEY = `lingnet:chat:${ai}:effort`
const CWD_KEY = `lingnet:chat:${ai}:cwd`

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
/** 手机上占位文字只留一句，按键说明放不下。 */
const narrow = typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 768px)').matches

// ---------- 目标（/goal）与「猜你下一句」 ----------

/** Codex 目标没完成时灵网自动续跑，续跑提示以这句开头，列表里显示成一行灰字。 */
const GOAL_CONTINUE_HEAD = 'Continue working toward the active thread goal.'
const GOAL_STATUS: Record<string, string> = {
  active: '进行中', paused: '已暂停', blocked: '受阻', usage_limited: '额度用完', budget_limited: '预算用完', complete: '已完成',
}
const goal = ref<Goal | null>(null)
const goalTip = computed(() => {
  const g = goal.value
  if (!g) return ''
  const used = g.tokens_used ? `已用 ${formatChineseCompactNumber(g.tokens_used)} tokens` : ''
  const budget = g.token_budget ? ` / 预算 ${formatChineseCompactNumber(g.token_budget)}` : ''
  const rounds = g.rounds ? `第 ${g.rounds} 轮` : ''
  return [used && used + budget, rounds, g.reason].filter(Boolean).join(' · ')
})
async function loadGoal(id: string) {
  try {
    const found = (await api.chatGoal(ai, id)).goal
    if (sessionId.value === id) goal.value = found
  } catch { /* 读不到目标不影响聊天 */ }
}
/** 这一轮结束后 AI 猜的用户下一句：输入框空着时显示在占位文字里，按 Tab 填入。 */
const suggestion = ref('')
function acceptSuggestion(event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.shiftKey || !suggestion.value || draft.value) return
  event.preventDefault()
  void fillSuggestion()
}
/** 把建议放进输入框（电脑按 Tab，手机点提示条）。 */
async function fillSuggestion() {
  const editor = sender.value?.getSender()
  if (!editor) return
  const text = suggestion.value
  suggestion.value = ''
  await editor.reset()
  await editor.setChatNode(text.split('\n').map(line => [{ type: 'Write' as const, text: line }]))
  editor.focus('last')
  onDraftChange()
}

/** 外层往输入框追加一段文字（如读论文时引用选中的原文），接在已有内容后面。 */
async function appendText(text: string) {
  const editor = sender.value?.getSender()
  if (!editor) return
  const old = (sender.value?.getModelValue().text ?? '').replace(/\s+$/, '')
  await editor.reset()
  await editor.setChatNode(((old ? `${old}\n` : '') + text).split('\n').map(line => [{ type: 'Write' as const, text: line }]))
  editor.focus('last')
  onDraftChange()
}
/** 引用：宿主（如读论文时选中的原文）挂到输入框上方，可挂多条、可删；发送时以引用块拼在消息前面。
 *  挂上后光标进输入框末尾，接着就能打问题。 */
const quotes = ref<Quote[]>([])
async function addQuote(q: Quote) {
  const text = q.text.trim()
  if (text && !quotes.value.some(x => x.text === text)) quotes.value = [...quotes.value, { ...q, text }]
  await nextTick()
  sender.value?.getSender()?.focus('last')
}
const quoteBlock = () => quotes.value.map(q => [
  ...q.text.split('\n').map(line => `> ${line}`), ...(q.source ? [`> —— ${q.source}`] : []),
].join('\n')).join('\n\n')
defineExpose({ appendText, addQuote })

/** 下拉框按选中的文字定宽，箭头紧跟文字：中文按 12px、其他字符按 7px 估算，再加左右留白和箭头。 */
/** 下拉框按文字定宽；arrow 为假时不留箭头的位置（底栏只在最后的强度后面留一个箭头，同 Codex） */
function fitWidth(text: string, arrow = true) {
  const width = [...text].reduce((sum, ch) => sum + (/[\u2E80-\uFFFF]/.test(ch) ? 12 : 7), 0)
  return { width: `${width + (arrow ? 34 : 18)}px` }
}
/** 不用审批、完全访问这类权限标成橙色提醒（同 Codex 的「完全访问」） */
const DANGER_MODES = new Set(['bypassPermissions', 'danger-full-access'])

// ---------- 工作目录：底栏只显示最后一层，点开看全称、改目录 ----------

/** 新会话用外层指定的目录（如读论文时的论文目录），没指定就用上次选的（按 AI 记住）；已有会话用它原来的目录；chosenCwd 是这次在页面上改的。 */
const chosenCwd = ref('')
const workdir = computed(() => chosenCwd.value
  || (sessionId.value ? props.cwd || props.info.cwd : props.cwd || readStorage(CWD_KEY) || props.info.cwd))
const workdirName = computed(() => workdir.value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || workdir.value)
/** Claude Code 的会话按目录存放，已有会话只能在原目录里接着聊。 */
const cwdLocked = computed(() => !!sessionId.value && !!props.info.cwd_fixed)
const cwdOpen = ref(false)
const cwdDraft = ref('')
function openCwd() { cwdDraft.value = workdir.value; cwdOpen.value = true }
function applyCwd() {
  const next = cwdDraft.value.trim()
  cwdOpen.value = false
  if (!next || next === workdir.value) return
  chosenCwd.value = next
  if (!sessionId.value) writeStorage(CWD_KEY, next)
}
/** 发给后端的目录：只有页面上改过、或新会话用了记住的目录时才带上，其余交给后端按会话决定。 */
const runCwd = () => chosenCwd.value || (sessionId.value ? '' : props.cwd || readStorage(CWD_KEY))
const modeOptions = computed(() => Object.entries(props.info.permission_modes))

// ---------- 模型与思考强度：选择按 AI 记住；模型不支持记住的强度时回到该模型的默认 ----------

const EFFORT_LABELS: Record<string, string> = {
  none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极限',
}
const effortLabel = (effort: string) => effort ? EFFORT_LABELS[effort] ?? effort : '默认强度'
const models = computed(() => props.info.models ?? [])
const storedModel = readStorage(MODEL_KEY)
const resource = ref(readStorage(RESOURCE_KEY))
// 选过供应时，模型以那个供应的清单为准（可能不在 AI 自带的模型列表里，账号的「默认」是空串）
const model = ref(resource.value ? storedModel : models.value.some(m => m.id === storedModel) ? storedModel
  : models.value.some(m => m.id === props.info.default_model) ? props.info.default_model : models.value[0]?.id ?? '')
const currentModel = computed(() => models.value.find(m => m.id === model.value))
const modelLabels = computed(() => Object.fromEntries(models.value.map(m => [m.id, m.label])))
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
/** 「供应 / 家族 / 模型」的选项，来自 AI 搭配表；没配过（为空）时仍用 AI 自带的模型下拉。 */
const channels = ref<SessionChannel[]>([])
const autoChannels = ref<Record<string, string>>({})
api.chatChannels(ai).then(({ channels: list, auto }) => {
  channels.value = list
  autoChannels.value = auto
  // 记住的供应已不在搭配表里：回到自动
  if (resource.value && !list.some(c => c.resource === resource.value)) pickChannel('', models.value.some(m => m.id === model.value) ? model.value : props.info.default_model)
}).catch(() => {})
function pickChannel(value: string, picked: string) {
  resource.value = value
  writeStorage(RESOURCE_KEY, value)
  changeModel(picked)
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
      if (tool && tool.kind === 'tool') tool.result = { content: item.content, is_error: item.is_error, truncated: item.truncated, more: item.more }
      continue
    }
    if (item.kind === 'tool') items.value.push({ key: nextKey(), ...item })
    else if (item.kind === 'image') pushImage(items.value, item.src, nextKey)
    else if (item.kind === 'user' && item.text.startsWith(GOAL_CONTINUE_HEAD)) items.value.push({ key: nextKey(), kind: 'note', text: '↻ 目标还没完成，自动继续推进', ts })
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

/** 「工作中」那行：当前步骤（思考 / 回复 / 正在运行哪个工具）、已用时间、已输出 tokens。 */
const outputTokens = ref(0)
const now = ref(Date.now())
let clock = 0
watch(() => !!run.value, active => {
  clearInterval(clock)
  if (!active) return
  now.value = Date.now()
  clock = window.setInterval(() => { now.value = Date.now() }, 1000)
}, { immediate: true })
const step = computed(() => currentStep(items.value) || '工作中')
const progressLine = computed(() => {
  const started = run.value?.started_at
  const parts = [started ? formatElapsed((now.value - started) / 1000) : '',
    outputTokens.value ? `↓ ${formatChineseCompactNumber(outputTokens.value)} tokens` : '']
  return [step.value, ...parts].filter(Boolean).join(' · ')
})


/** 跟随到底部：往上滚就停止跟随，滚回底部恢复（见 stickToBottom） */
const { following: nearBottom, toBottom: scrollToBottom, hold: holdScroll } = useStickToBottom(scroller)
/** 底栏宽度不够时依次截短：权限（审批）→ 供应 → 工作目录 → 思考强度 → 模型 */
usePriorityShrink(() => (sender.value?.$el as HTMLElement | undefined)?.querySelector<HTMLElement>('.elx-x-sender__prefix'), [
  { selector: '.mode', min: 44 },
  { selector: '.channel .provider', min: 18 },
  { selector: '.cwd', min: 36 },
  { selector: '.effort', min: 44 },
  { selector: '.channel .model-name, .model', min: 36 },
])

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
  awaitingInput.value = null
  queued.value = []
  queuePaused.value = false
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
        savedDraft.move(ai, event.session_id)
        sessionId.value = event.session_id
        emit('session', event.session_id)
      }
      if (run.value) run.value.session_id = event.session_id
      if (awaitingInput.value) {
        acknowledgeInput(awaitingInput.value.snapshot, awaitingInput.value.ready)
        awaitingInput.value = null
      }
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
        : event.tokens?.input ? ` · 输入 ${formatChineseCompactNumber(event.tokens.input)} / 输出 ${formatChineseCompactNumber(event.tokens.output ?? 0)} tokens` : ''
      if (event.is_error) items.value.push({ key: nextKey(), kind: 'result', error: true, text: `${event.result || event.subtype}（${seconds}s）` })
      else {
        // 成功时不单独占一行：轮数、费用并入最终回复的悬停信息。
        const last = [...items.value].reverse().find(entry => entry.kind === 'text' || entry.kind === 'user')
        if (last?.kind === 'text') last.usage = usage.replace(/^ · /, '')
      }
      break
    }
    case 'retry': {
      settleLive()
      const text = event.handoff
        ? `⇢ 同一会话连续 ${event.max} 次失败，已把对话摘录写成交接文件，新开会话接替（旧会话移入历史）：${event.reason}`
        : event.gave_up
        ? `API 连续失败 ${event.max} 次，无法换新会话接替，已停止自动重试${event.handoffs ? `（已换过 ${event.handoffs} 次新会话）` : ''}：${event.reason}`
        : `↻ API 请求失败，${event.delay} 秒后自动继续（第 ${event.attempt}/${event.max} 次）：${event.reason}`
      const last = items.value[items.value.length - 1]
      if (last?.kind === 'note' && last.retry) Object.assign(last, { text, ts: event.ts, gaveUp: !!event.gave_up })
      else items.value.push({ key: nextKey(), kind: 'note', ts: event.ts, text, retry: true, gaveUp: !!event.gave_up })
      break
    }
    case 'usage':
      outputTokens.value = event.output_tokens
      break
    case 'goal':
      goal.value = event.goal
      break
    case 'suggestion':
      suggestion.value = event.text
      break
    case 'error': {
      const retry = /^\s*(Reconnecting|Retrying)\b/i.test(event.message)
      const last = items.value[items.value.length - 1]
      if (retry && last?.kind === 'error' && last.retry) last.text = event.message
      else items.value.push({ key: nextKey(), kind: 'error', text: event.message, retry, notice: event.notice })
      break
    }
    case 'settled':
    case 'done':
      // settled 之后同一条事件流还会来 suggestion 和 done，done 时不再重复收尾
      if (event.type === 'done' && !run.value) break
      // SDK 尚未给新会话分配 ID 就失败：原文进队列，标成未能发送。
      // SDK 尚未给新会话分配 ID 就失败：原文还留在输入框里，没有清掉
      awaitingInput.value = null
      run.value = null
      settleLive()
      permissions.value = []
      emit('changed')
      void adoptIds(event.session_id || sessionId.value)
      // 排着的下一条由灵网发件箱派发，这里只取一下最新队列、接上它开起的一轮
      void pullOutbox()
      break
    case 'queued_prompt':
      echoOutbox(event)
      break
    case 'steered':
      echoOutbox(event, true)
      break
  }
  lastActivity = event.ts
  if (follow) void scrollToBottom()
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
  outputTokens.value = 0
  const current = new AbortController()
  controller = current
  attachedRun = summary.run_id
  run.value = summary
  permissions.value = [...summary.pending_permissions]
  api.streamRun(ai, summary.run_id, after, onEvent, current.signal).catch(error => {
    if (controller !== current) return
    awaitingInput.value = null
    run.value = null
    // 404：服务重启后这一轮已不在（嵌入 CodeYun 时随宿主重启）；会话记录还在，接着发消息就能续上。
    const lost = errorMessage(error) === 'HTTP 404'
    items.value.push({ key: nextKey(), kind: 'error', text: lost ? '灵网服务重启，这一轮中断了；会话记录还在，接着发消息即可继续' : `连接中断：${errorMessage(error)}` })
  })
}

/** reopen：同一会话重新加载（别处开始或结束了一轮）。用户正往上翻着看的，加载完回到原位置、不拽到底部。 */
async function openSession(id: string | null, reopen = false) {
  const keep = reopen && id === sessionId.value && !nearBottom() ? scroller.value?.scrollTop : undefined
  detach()
  sessionId.value = id
  chosenCwd.value = ''
  goal.value = null
  suggestion.value = ''
  items.value = []
  historyStart.value = 0
  await restoreDraft(id)
  if (sessionId.value !== id || !id) return
  loadingHistory.value = true
  void loadGoal(id)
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
  if (keep !== undefined && sessionId.value === id) void holdScroll(keep)
  else void scrollToBottom(true)
}

// ---------- 附件：粘贴、拖入或选择文件，先上传，发送时随消息带上 ----------

/** file：原文件，上传失败时点卡片重传用。 */
interface Pending { key: string; name: string; kind: 'image' | 'file'; preview?: string; uploaded?: Attachment; failed?: boolean; file?: File }
const pending = ref<Pending[]>([])
const fileInput = ref<HTMLInputElement>()
const dragging = ref(false)
const uploading = computed(() => pending.value.some(p => !p.uploaded && !p.failed))
const imageIndex = (item: Pending) => pending.value.filter(p => p.kind === 'image').indexOf(item) + 1

async function addFiles(files: File[]) {
  const fresh = files.filter(f => f.size > 0).map(file => ({
    key: nextKey(), name: file.name || '粘贴的图片', kind: file.type.startsWith('image/') ? 'image' : 'file',
    preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined, file,
  }) as Pending)
  if (!fresh.length) return
  pending.value.push(...fresh)
  await upload(fresh)
}

async function upload(items: Pending[]) {
  // 从数组里取响应式代理再改，界面才会更新。
  const live = (item: Pending) => pending.value.find(p => p.key === item.key)
  items.forEach(item => { const p = live(item); if (p) p.failed = false })
  try {
    const saved = await api.uploadFiles(items.map(item => item.file!))
    items.forEach((item, i) => { const p = live(item); if (p) p.uploaded = saved[i] })
  } catch (error) {
    items.forEach(item => { const p = live(item); if (p) p.failed = true })
    ElMessage.error(`${errorMessage(error)}，点附件重传`)
  }
}
/** 上传失败的附件点一下重传。 */
function retryUpload(item: Pending) {
  if (item.failed && item.file) void upload([item])
}

function removePending(item: Pending) {
  if (item.file && item.preview) URL.revokeObjectURL(item.preview)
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

/** 发消息一律先进灵网发件箱（见 lingnet/outbox.py，所有会话、所有 AI 同一套）：存在灵网库里，刷新页面、灵网重启都不丢；
 *  灵网后台一条一条发，这一轮跑完才发下一条，每条各成一轮。没发出去的留在原位标「未能发送」，可就地改、重发。
 *  手动停止后队列暂停，点「继续」才往下发。「引导」：能执行中追加的（Claude Code）并入正在跑的这一轮，
 *  不能的先打断这一轮再发这条；输入框里 ⌘/Ctrl+回车 同样是引导。还没有会话 id 的新会话，第一条直接开一轮。 */
const queued = ref<OutboxItem[]>([])
const queuePaused = ref(false)
const queueHolding = ref(false)
/** 红灯：这一轮因 API 报错停着，排队的等续流「继续」或接替跑完再发 */
const queueFailedTurn = ref(false)
/** 报错停下时只在队首（下一条要发的）标出来，后面的照常显示排队中 */
const heldId = computed(() => queueFailedTurn.value ? queued.value.find(item => item.state === 'pending' && !item.steer)?.id : undefined)
let outboxTicket = 0
/** AI 排程：右键排队列表发起，跟这个会话同一个模型和供应 */
const queuePlan = ref<QueuePlanState | null>(null)
const startPlan = () => outboxAction(async () => {
  queuePlan.value = await api.planOutbox(ai, sessionId.value!, { model: model.value, resource: resource.value, effort: effort.value })
})
const dismissPlan = () => outboxAction(() => api.dismissPlan(ai, sessionId.value!))
const autoplan = ref(false)
const setAutoplan = (on: boolean) => outboxAction(async () => {
  autoplan.value = (await api.setAutoplan(ai, sessionId.value!, on, { model: model.value, resource: resource.value, effort: effort.value })).autoplan
})
/** 排队消息的悬停提示：原文，排过程的再附上为什么排在这 */
const planTip = (item: OutboxItem) => {
  const reason = queuePlan.value?.reasons?.[item.id]
  return reason ? `${item.text}\n\nAI 排程：${reason}` : item.text
}
async function pullOutbox() {
  const id = sessionId.value
  if (!id) { queued.value = []; queuePaused.value = false; queueFailedTurn.value = false; return }
  const ticket = ++outboxTicket
  try {
    const view = await api.outbox(ai, id)
    if (ticket !== outboxTicket || sessionId.value !== id) return
    // 已开起一轮、等 AI 确认收到的那条已经显示在对话里，不在队列里重复
    queued.value = view.items.filter(item => item.state !== 'sent')
    queuePaused.value = view.paused
    queueHolding.value = !!view.holding
    queueFailedTurn.value = !!view.failed_turn
    queuePlan.value = view.plan ?? null
    autoplan.value = !!view.autoplan
    // 发件箱在后台开起了下一轮：接上它（从头读事件，第一条就是发的那条消息）
    if (!run.value && !starting.value) {
      const active = (await api.listRuns(ai)).find(r => r.session_id === id && !r.done)
      if (active && !run.value && sessionId.value === id && attachedRun !== active.run_id) attach(active, 0)
    }
  } catch { /* 下次轮询再取 */ }
}
const canSteer = computed(() => !!props.info.steerable && !!run.value)
const draft = ref(false)
const savedDraft = new ComposerDraft({
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: key => localStorage.removeItem(key),
})
const awaitingInput = shallowRef<{ snapshot: ReturnType<ComposerDraft['snapshot']>; text: string; ready: Pending[] } | null>(null)
let restoringDraft = false
function onDraftChange() {
  if (restoringDraft) return
  const text = sender.value?.getModelValue().text ?? ''
  draft.value = !!text.trim()
  savedDraft.update(text)
}
// 已上传的附件跟着草稿存（刷新、切回会话放回输入框）；还在上传、传失败的不存
watch(pending, list => { if (!restoringDraft) savedDraft.setFiles(list.flatMap(p => p.uploaded ? [p.uploaded] : [])) }, { deep: true })
async function restoreDraft(id: string | null) {
  const text = savedDraft.activate(ai, id)
  // 换成这个会话草稿里的附件：图片预览从灵网重新取
  for (const p of pending.value) if (p.file && p.preview) URL.revokeObjectURL(p.preview)  // 取回的预览在缓存里共用，不收
  pending.value = savedDraft.files.map(asPending)
  for (const p of pending.value) {
    if (p.kind === 'image') localImageUrl(api, p.uploaded!.path).then(url => { const hit = pending.value.find(q => q.key === p.key); if (hit) hit.preview = url }).catch(() => {})
  }
  const snapshot = savedDraft.snapshot()
  restoringDraft = true
  draft.value = !!text.trim()
  try {
    await nextTick()
    if (!savedDraft.isCurrent(snapshot)) return
    const editor = sender.value?.getSender()
    if (!editor) return
    await editor.reset()
    if (savedDraft.isCurrent(snapshot) && text) {
      await editor.setChatNode(text.split('\n').map(line => [{ type: 'Write' as const, text: line }]))
    }
  } finally {
    if (savedDraft.isCurrent(snapshot)) restoringDraft = false
  }
}

/** 输入框里的文字和已上传附件；附件还在上传或有失败的不收。 */
function takeInput() {
  const typed = sender.value?.getModelValue().text.trim() ?? ''
  const text = quotes.value.length ? `${quoteBlock()}\n\n${typed}`.trim() : typed
  if (uploading.value) { ElMessage.warning('附件还在上传'); return null }
  if (pending.value.some(p => p.failed)) { ElMessage.warning('有附件上传失败：点它重传，或移除后再发'); return null }
  const ready = pending.value.filter(p => p.uploaded)
  if (!text && !ready.length) return null
  return { text, ready }
}
async function submit() {
  // 请求在途时输入框还保留原文，重复点击不能把同一份文字再排队、再清空。
  if (starting.value || awaitingInput.value || restoringDraft || loadingHistory.value) return
  const input = takeInput()
  if (!input) return
  if (!sessionId.value) { await send(input.text, input.ready, true); return }
  await enqueue(input)
}

/** ⌘/Ctrl+回车：运行中直接引导，不进队列。 */
async function steerInput() {
  if (starting.value || awaitingInput.value || restoringDraft || loadingHistory.value || !sessionId.value) return
  const input = takeInput()
  if (input) await enqueue(input, true)
}

/** 存进发件箱；存进去才清输入框，存不进去原文留在输入框里。 */
async function enqueue(input: { text: string; ready: Pending[] }, steer = false) {
  const id = sessionId.value!
  onDraftChange()
  const snapshot = savedDraft.snapshot()
  starting.value = true
  const item = {
    id: crypto.randomUUID().replace(/-/g, ''), channel: 'chat' as const, text: input.text, steer,
    attachments: input.ready.map(p => p.uploaded!), options: runOptions(),
  }
  try {
    const result = await api.addOutbox(ai, id, item)
    acknowledgeInput(snapshot, input.ready)
    adoptOutbox(id, result)
  } catch (error) {
    // 灵网在重启：先存在浏览器里排着，回来后补发
    if (isRestarting(error)) { stash({ ...item, ai, session_id: id }); acknowledgeInput(snapshot, input.ready); return }
    ElMessage.error(errorMessage(error))
  } finally {
    starting.value = false
  }
}

/** 改动发件箱后的结果：开起了新的一轮就接上，队列重新取。 */
function adoptOutbox(id: string, result: OutboxResult | { run: RunSummary | null }) {
  if (sessionId.value !== id) return
  if (result.run && attachedRun !== result.run.run_id) { attach(result.run, 0); emit('changed') }
  void pullOutbox()
}
function onComposerKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing && canSteer.value) {
    event.preventDefault()
    event.stopPropagation()
    void steerInput()
    return
  }
  acceptSuggestion(event)
}

/** 这一轮的设置（发件箱条目、浏览器暂存都用） */
const runOptions = () => ({ permission_mode: permissionMode.value, model: model.value, effort: effort.value, cwd: runCwd(), resource: resource.value, embedded: props.embedded ? '1' : '' })
/** 灵网重启期间存在浏览器里的（localOutbox.ts）：这个会话的照样排在队列里；新对话的只在发起它的页面显示 */
const mine = new Set<string>()
const localQueued = computed(() => localItems.value.filter(item => sameSession(item, ai, sessionId.value) && (item.session_id || mine.has(item.id))))
let flushing = false
/** 灵网回来后按顺序补发；还在重启就等下一次（约 3 秒一次） */
async function flushLocal() {
  if (flushing) return
  flushing = true
  try {
    for (const id of mine) claim(id, true)  // 这个页面还开着：续上认领，别的页面别接手
    for (const item of localItems.value.filter(i => i.ai === ai)) {
      try {
        if (item.session_id) {
          const result = await api.addOutbox(ai, item.session_id, { id: item.id, channel: 'chat', text: item.text, steer: item.steer, attachments: item.attachments, options: item.options })
          drop(item.id)
          adoptOutbox(item.session_id, result)
        } else {
          if (!claim(item.id, mine.has(item.id))) continue
          const o = item.options
          const summary = await api.startRun(ai, item.text, null, o.permission_mode as PermissionMode, item.attachments, o.model, o.effort, o.cwd, o.resource, !!o.embedded)
          drop(item.id)
          if (mine.delete(item.id) && !sessionId.value && !attachedRun) { echoSent(item.text, []); attach(summary, 0) }
          emit('changed')
        }
      } catch (error) {
        if (isRestarting(error)) return
        drop(item.id)  // 别的错误：不再重试，原文放进提示里
        ElMessage.error(`暂存的消息没能发出（${errorMessage(error)}）：${item.text.slice(0, 40)}`)
      }
    }
  } finally {
    flushing = false
  }
}
const removeLocal = (id: string) => { drop(id); mine.delete(id) }

/** 开始新的一轮；fromInput：确认接收后，仅清理提交时的那一版草稿。 */
async function send(text: string, ready: Pending[], fromInput = false) {
  onDraftChange()
  const snapshot = savedDraft.snapshot()
  const newSession = !sessionId.value
  starting.value = true
  suggestion.value = ''
  try {
    const summary = await api.startRun(ai, text, sessionId.value, permissionMode.value, ready.map(p => p.uploaded!),
      model.value, effort.value, runCwd(), resource.value, props.embedded)
    if (!savedDraft.isCurrent(snapshot)) return true
    // 新会话的 HTTP 成功只代表任务已排上；SDK 初始化失败时仍要保留原文。
    echoSent(text, ready)
    if (fromInput) {
      if (newSession) awaitingInput.value = { snapshot, text, ready }
      else acknowledgeInput(snapshot, ready)
    }
    attach(summary, 0)
    emit('changed')
    return true
  } catch (error) {
    // 灵网在重启：新对话也先存在浏览器里，回来后开起来
    if (fromInput && isRestarting(error)) {
      const id = crypto.randomUUID().replace(/-/g, '')
      mine.add(id)  // 先记下再存：存进去时队列就要显示它
      stash({ id, ai, session_id: null, text, attachments: ready.map(p => p.uploaded!), steer: false, options: runOptions() })
      acknowledgeInput(snapshot, ready)
      return true
    }
    // 没发出去：原文和附件还在输入框里，改了再发
    ElMessage.error(errorMessage(error))
    return false
  } finally {
    starting.value = false
  }
}

/** 只确认此次发送的草稿与附件，不覆盖等待期间新写的内容。 */
function acknowledgeInput(snapshot: ReturnType<ComposerDraft['snapshot']>, ready: Pending[]) {
  onDraftChange()
  if (savedDraft.acknowledge(snapshot)) {
    sender.value?.clear()
    draft.value = false
  }
  pending.value = pending.value.filter(p => !ready.includes(p))
  quotes.value = []
}

/** 发出的消息显示在列表里；steered 表示引导进当前这一轮。 */
function echoSent(text: string, ready: Pending[], steered = false) {
  lastActivity = Date.now()
  const images = ready.flatMap(p => p.kind === 'image' && p.preview ? [p.preview] : [])
  const files = ready.flatMap(p => p.kind === 'file' && p.uploaded ? [{ path: p.uploaded.path, name: p.uploaded.name, size: p.uploaded.size }] : [])
  if (text || files.length || images.length) {
    items.value.push({ key: nextKey(), kind: 'user', text, ts: lastActivity, images, files, steered })
  }
  void scrollToBottom(true)
}

/** 发件箱开起或引导进去的消息：显示在列表里（图片、文件都按附件列出，这一轮结束后按会话记录补全）。 */
function echoOutbox(event: { text: string; attachments: OutboxAttachment[] }, steered = false) {
  lastActivity = Date.now()
  const files = (event.attachments || []).map(a => ({ path: a.path, name: a.name, size: a.size || 0 }))
  if (event.text || files.length) items.value.push({ key: nextKey(), kind: 'user', text: event.text, ts: lastActivity, files, steered })
  void scrollToBottom() // 排队的消息自动发出不是用户此刻的动作：正往上翻着看就不拽下去
}

async function outboxAction(action: () => Promise<OutboxResult | { run: RunSummary | null } | unknown>) {
  const id = sessionId.value
  if (!id) return
  try {
    const result = await action()
    if (result && typeof result === 'object' && 'run' in result) adoptOutbox(id, result as OutboxResult)
    else void pullOutbox()
  } catch (error) {
    ElMessage.error(errorMessage(error))
    void pullOutbox()
  }
}
/** 拖动调整排队顺序 */
const queueDrag = useQueueDrag(queued, ids => outboxAction(() => api.reorderOutbox(ai, sessionId.value!, ids)))
const resumeQueue = () => outboxAction(() => api.pauseOutbox(ai, sessionId.value!, false))
/** 引导；未能发送的「重试」就是重发。 */
function steerQueued(item: OutboxItem) {
  if (editingQueued.value === item.id) void saveQueuedEdit(item)
  if (item.state === 'failed') return outboxAction(() => api.resendOutbox(ai, item.session_id, item.id))
  return outboxAction(() => api.editOutbox(ai, item.session_id, item.id, { steer: true }))
}

/** 未能发送的消息就地修改，原位不动，改完点重试。 */
const editingQueued = ref('')
const queuedDraft = ref('')
function startQueuedEdit(item: OutboxItem) {
  editingQueued.value = item.id
  queuedDraft.value = item.text
}
async function saveQueuedEdit(item: OutboxItem) {
  if (editingQueued.value !== item.id) return
  editingQueued.value = ''
  const text = queuedDraft.value.trim()
  if (text && text !== item.text) await outboxAction(() => api.editOutbox(ai, item.session_id, item.id, { text }))
}
function onQueuedEditKey(event: KeyboardEvent, item: OutboxItem) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void saveQueuedEdit(item) }
  else if (event.key === 'Escape') { event.preventDefault(); editingQueued.value = '' }
}

const asPending = (a: OutboxAttachment): Pending => ({ key: nextKey(), name: a.name, kind: a.kind === 'image' ? 'image' : 'file', uploaded: a as Attachment })
/** 编辑：从队列里取回输入框（连同附件），改完再发就重新排到队尾。 */
async function editQueued(item: OutboxItem) {
  try { await api.removeOutbox(ai, item.session_id, item.id) } catch (error) { ElMessage.error(errorMessage(error)); return }
  queued.value = queued.value.filter(q => q.id !== item.id)
  pending.value = [...pending.value, ...item.attachments.map(asPending)]
  // 外层的 clear / setText 不等编辑器完成，连着调会互相覆盖；直接用编辑器实例按顺序 await，按行放回文字
  const editor = sender.value?.getSender()
  if (!editor) return
  await editor.reset()
  if (item.text) await editor.setChatNode(item.text.split('\n').map(line => [{ type: 'Write' as const, text: line }]))
  editor.focus('last')
  onDraftChange()
}
/** 删除可撤销：几秒内点「撤销」重新放回队列。 */
async function removeQueued(item: OutboxItem) {
  const id = sessionId.value
  if (!id) return
  try { await api.removeOutbox(ai, item.session_id, item.id) } catch (error) { ElMessage.error(errorMessage(error)); return }
  queued.value = queued.value.filter(q => q.id !== item.id)
  const toast = ElMessage({
    duration: 5000,
    message: h('span', { class: 'queue-undo' }, ['已删除排队的消息', h('button', {
      class: 'queue-undo-btn',
      onClick: () => {
        toast.close()
        void outboxAction(() => api.addOutbox(ai, id, { id: crypto.randomUUID().replace(/-/g, ''), channel: 'chat', text: item.text, attachments: item.attachments }))
      },
    }, '撤销')]),
  })
}

/** 手动停止：灵网把这个会话排着的消息暂停，点「继续」才往下发。 */
async function stop() {
  if (!run.value) return
  try { await api.interruptRun(ai, run.value.run_id) } catch (error) { ElMessage.error(errorMessage(error)) }
  void pullOutbox()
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
  if (next && !run.value) void openSession(sessionId.value, true)
  else if (!next && previous && previous !== attachedRun && !run.value) void openSession(sessionId.value, true)
})

// 发件箱按会话从灵网取：切会话、新会话拿到 id 时取一次，之后定时取（后台派发、别的页面改动都跟得上）
watch(sessionId, () => { queued.value = []; queuePaused.value = false; void pullOutbox() })
let outboxTimer = 0
let localTimer = 0
onMounted(() => {
  // 上下键按屏幕上折出来的行移动光标（XSender 自带的是按段落跳）
  ;(sender.value?.$el as HTMLElement | undefined)?.addEventListener('keydown', keepVisualLineArrows, true)
  void openSession(sessionId.value)
  void pullOutbox()
  outboxTimer = window.setInterval(() => { if (document.visibilityState === 'visible') void pullOutbox() }, 1500)
  localTimer = window.setInterval(() => { if (localItems.value.some(i => i.ai === ai)) void flushLocal() }, 3000)
  // 不用输入框自带的自动聚焦：切换会话时本组件会重建，自带的聚焦会抢走侧栏重命名框等别处的焦点。
  // 等编辑器就绪后，只在页面上没有别的焦点时才聚焦输入框。
  let tries = 0
  const focusWhenReady = () => {
    const editor = sender.value?.getSender()
    if (!editor) { if (++tries < 30) setTimeout(focusWhenReady, 100); return }
    const active = document.activeElement
    if (!active || active === document.body) editor.focus('last')
  }
  setTimeout(focusWhenReady, 100)
})
onBeforeUnmount(() => { controller?.abort(); clearInterval(clock); clearInterval(outboxTimer); clearInterval(localTimer) })
</script>

<template>
  <div class="lingnet-chat">
    <section class="chat">
      <div ref="scroller" v-loading="loadingHistory" class="messages">
        <StickyPrompt :scroller="scroller" />
        <PromptRail :scroller="scroller" />
        <div v-if="historyStart > 0" class="earlier">
          <el-button link size="small" :loading="loadingEarlier" @click="loadEarlier">加载更早的消息（还有 {{ historyStart }} 条）</el-button>
        </div>
        <div v-if="!sessionId && !items.length && !running" class="welcome">
          <h2>本机 {{ info.label }}</h2>
          <p v-if="ai === 'codex'">工作目录 <code>{{ workdir }}</code>。与 Codex 桌面应用共用会话：那边的会话在这里能看到、能接着聊；另外可以用灵网工具直接联系其他设备。</p>
          <p v-else-if="ai === 'dsh'">工作目录 <code>{{ workdir }}</code>。与 dsh 网页版共用会话（<code>~/.dsh/sessions</code>），权限、技能按 dsh 自己的设置；另外可以用灵网工具直接联系其他设备。</p>
          <p v-else>工作目录 <code>{{ workdir }}</code>，加载本机的 CLAUDE.md、设置、技能与 MCP，与在终端中运行 <code>claude</code> 一致；另外可以用灵网工具直接联系其他设备。</p>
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
          <ToolGroup v-else-if="'run' in block" :steps="block.run" />
          <MessageItem v-else :item="block.item" :turn-end="turnEnds.has(block.item.key)" :running="running" />
        </template>
        <div v-if="running && !permissions.length" class="working"><span class="spinner" /><span class="progress">{{ progressLine }}</span></div>
      </div>

      <footer
        class="composer" :class="{ dragging }" @keydown.capture="onComposerKeydown"
        @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="onDrop"
      >
        <PermissionCard
          v-for="request in permissions" :key="request.request_id"
          :request="request" :busy="answering" @answer="reply => answer(request, reply)"
        />
        <div v-if="goal" class="goal" :class="goal.status" :title="goalTip">
          <span class="goal-status">目标 · {{ GOAL_STATUS[goal.status] ?? goal.status }}</span>
          <span class="goal-text">{{ goal.objective }}</span>
          <span v-if="goal.tokens_used" class="goal-used">{{ formatChineseCompactNumber(goal.tokens_used) }} tokens</span>
        </div>
        <!-- 手机键盘没有 Tab：建议显示成一条，点一下填进输入框 -->
        <button v-if="narrow && suggestion && !draft && !running" class="suggestion" @click="fillSuggestion">{{ suggestion }}</button>
        <div v-if="quotes.length" class="quotes">
          <div v-for="(q, i) in quotes" :key="q.text" class="quote-item" :title="q.text">
            <span class="quote-text">{{ q.text }}</span>
            <span v-if="q.source" class="quote-src">{{ q.source }}</span>
            <button class="remove" title="移除这条引用" @click="quotes.splice(i, 1)">✕</button>
          </div>
        </div>
        <div v-if="pending.length" class="pending-files">
          <div
            v-for="item in pending" :key="item.key" class="pending-item" :class="{ failed: item.failed }"
            :title="item.failed ? `${item.name}：上传失败，点击重传` : item.name" @click="retryUpload(item)"
          >
            <img v-if="item.preview" :src="item.preview" alt="" />
            <span v-else class="file-name">📎 {{ item.name }}</span>
            <span class="tag">{{ item.failed ? '上传失败，点击重传' : !item.uploaded ? '上传中…' : item.kind === 'image' ? `[Image #${imageIndex(item)}]` : '' }}</span>
            <button class="remove" title="移除" @click.stop="removePending(item)">✕</button>
          </div>
        </div>
        <input ref="fileInput" type="file" multiple hidden @change="onPickFiles" />
        <div v-if="queued.length || localQueued.length" class="queue">
          <div v-if="queuePaused && !running" class="queue-paused">
            <span>{{ queued.some(item => item.state === 'failed') ? '有消息未能发送，队列已暂停' : '这一轮没正常跑完，队列已暂停' }}</span>
            <button class="queue-resume" @click="resumeQueue">继续</button>
          </div>
          <QueuePlan :plan="queuePlan" :movable="queued.filter(queueDrag.movable).length" :auto="autoplan" @start="startPlan" @dismiss="dismissPlan" @auto="setAutoplan">
          <div class="queue-list">
            <div
              v-for="item in queued" :key="item.id" class="queued"
              @contextmenu="openComments($event, item)" @touchstart.passive="queueLongPress.onTouchstart" @touchmove.passive="queueLongPress.onTouchmove"
              @touchend="queueLongPress.onTouchend" @click.capture="queueLongPress.onClickCapture"
              :class="[item.state, { editing: editingQueued === item.id, movable: queueDrag.movable(item) && queued.length > 1, lifted: queueDrag.dragging.value === item.id }, queueDrag.side(item) && `drop-${queueDrag.side(item)}`]"
              :draggable="queueDrag.movable(item) && queued.length > 1 && editingQueued !== item.id"
              @dragstart="queueDrag.start($event, item)" @dragover="queueDrag.enter($event, item)"
              @drop="queueDrag.drop($event, item)" @dragend="queueDrag.end"
            >
              <span class="queued-state" :class="[item.state, { held: item.id === heldId || (queueHolding && item.state === 'pending') }]" :title="item.error || (item.state !== 'pending' ? '' : item.id === heldId ? '这一轮因 API 报错停下，等续流「继续」或接替正常跑完再发' : queueHolding ? '灵网更新完要重启，重启会打断正在跑的一轮，所以这条等重启后再发' : queuedTip(item))">{{ item.state === 'sending' ? '正在发送…' : item.state === 'failed' ? '未能发送' : queuePaused ? '已暂停' : item.id === heldId ? '报错停下，等继续' : queueHolding ? '更新中，重启后发' : queuedAt(item) }}</span>
              <textarea
                v-if="editingQueued === item.id" v-model="queuedDraft" class="queued-edit" rows="3"
                :ref="(el: unknown) => (el as HTMLTextAreaElement | null)?.focus()"
                @keydown="onQueuedEditKey($event, item)" @blur="saveQueuedEdit(item)"
              />
              <span
                v-else class="queued-text" :title="item.state === 'failed' ? '点击修改' : planTip(item)"
                @click="item.state === 'failed' && startQueuedEdit(item)"
              >{{ item.text || (item.attachments.length ? '' : '（空）') }}</span>
              <span v-if="item.attachments.length" class="queued-files">
                <QueuedImage v-for="p in item.attachments" :key="p.path" :attachment="p" />
              </span>
              <span class="queued-tools">
                <QueuedComments :ref="el => setCommentsRef(item.id, el)" :item="item" @changed="pullOutbox" />
                <button
                  class="queued-icon" :title="item.state === 'failed' ? '就地修改，改完点重新发送' : '编辑：取回输入框修改，再发重新排队'"
                  @click="item.state === 'failed' ? startQueuedEdit(item) : editQueued(item)"
                >
                  <svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4" /></svg>
                </button>
                <button class="queued-icon" title="删除排队的消息" @click="removeQueued(item)">
                  <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg>
                </button>
              </span>
              <button
                v-if="item.state === 'failed'" class="queued-steer" title="重新发送" @click="steerQueued(item)"
              >重试</button>
              <button
                v-else-if="canSteer" class="queued-steer" :disabled="item.state === 'sending'"
                title="引导：不等这一轮结束，立刻插进去" @click="steerQueued(item)"
              >引导</button>
              <button
                v-else-if="run" class="queued-steer" :disabled="item.state === 'sending'"
                title="引导：这个 AI 不能插进正在跑的一轮，先打断它再发这条" @click="steerQueued(item)"
              >引导</button>
            </div>
          </div>
          </QueuePlan>
          <div v-if="localQueued.length" class="queue-list">
            <div v-for="item in localQueued" :key="item.id" class="queued local">
              <span class="queued-state held" title="灵网正在重启，这条先存在浏览器里，回来后自动发出">等灵网重启</span>
              <span class="queued-text" :title="item.text">{{ item.text || (item.attachments.length ? '' : '（空）') }}</span>
              <span v-if="item.attachments.length" class="queued-files">
                <QueuedImage v-for="p in item.attachments" :key="p.path" :attachment="p" />
              </span>
              <span class="queued-tools">
                <button class="queued-icon" title="删除这条（不再发）" @click="removeLocal(item.id)">
                  <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg>
                </button>
              </span>
            </div>
          </div>
        </div>
        <XSender
          ref="sender" variant="updown" :submit-type="narrow ? 'shiftEnter' : 'enter'" :loading="starting || !!awaitingInput || (running && !draft && !pending.length)" :auto-focus="false"
          :placeholder="running ? (narrow ? '运行中发的消息会排队' : canSteer ? '运行中发的消息会排队；⌘ 回车直接引导进这一轮' : '运行中发的消息会排队，这一轮结束后自动发出') : suggestion && !narrow ? `${suggestion}（Tab 填入）` : narrow ? `给 ${info.label} 发消息` : `给 ${info.label} 发消息（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片、文件）`"
          @submit="submit" @cancel="stop" @change="onDraftChange" @paste-file="onPasteFile"
        >
          <template #prefix>
            <el-button size="small" class="attach" title="添加图片或文件" @click="fileInput?.click()">＋</el-button>
            <el-select :model-value="permissionMode" size="small" class="mode" :class="{ danger: DANGER_MODES.has(permissionMode) }" :style="fitWidth(info.permission_modes[permissionMode] ?? '', false)" @update:model-value="changeMode">
              <el-option v-for="[mode, label] in modeOptions" :key="mode" :value="mode" :label="label" />
            </el-select>
            <el-popover :visible="cwdOpen" placement="top-start" :width="420" @update:visible="(v: boolean) => !v && applyCwd()">
              <template #reference>
                <button class="cwd" :title="workdir" @click="cwdOpen ? applyCwd() : openCwd()">{{ workdirName }}</button>
              </template>
              <div class="cwd-edit">
                <el-input
                  v-model="cwdDraft" size="small" :readonly="cwdLocked || running" placeholder="本机目录的完整路径，回车生效"
                  @keydown.enter.prevent="applyCwd" @keydown.esc="cwdDraft = workdir; cwdOpen = false"
                />
                <p v-if="cwdLocked" class="cwd-note">{{ info.label }} 的会话按目录存放，换目录请新建会话</p>
              </div>
            </el-popover>
            <div v-if="models.length || channels.length" class="model-picks">
              <ChannelPicker
                v-if="channels.length" :channels="channels" :resource="resource" :auto="autoChannels[model] ?? ''" :model="model" :labels="modelLabels"
                @pick="pickChannel"
              />
              <el-select v-else :model-value="model" size="small" class="model" :style="fitWidth(currentModel?.label ?? model, false)" title="模型" @update:model-value="changeModel">
                <el-option v-for="m in models" :key="m.id" :value="m.id" :label="m.label" />
              </el-select>
              <el-select
                :model-value="effort" size="small" class="effort" :style="fitWidth(effortLabel(effort))" title="思考强度"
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
/* 滚动区撑满到右缘（滚动条、提问竖轴贴着分隔线），里面的消息限宽靠左 */
.messages { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; box-sizing: border-box; }
.messages > :not(.prompt-rail) { max-width: 888px; }
/* 长链接、路径、代码这类断不开的串在窄屏会把整列撑宽、右边被滚动条盖住：允许任意处折行 */
.messages { overflow-wrap: anywhere; }
.messages :deep(pre) { overflow-x: auto; overflow-wrap: normal; }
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
.progress { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.working { display: flex; align-items: center; gap: 8px; color: #909399; font-size: 13px; }
.spinner { width: 12px; height: 12px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
.composer { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 6px 16px 16px; max-width: 920px; box-sizing: border-box; }
/* 输入框与 Codex 一致：大圆角卡片、浅边框和柔和阴影，聚焦时边框略加深，不用蓝色描边。 */
.composer :deep(.elx-x-sender) { position: relative; border-radius: 20px; background: #fff; box-shadow: 0 0 0 1px #e5e6eb, 0 4px 16px rgba(15, 23, 42, .06); transition: box-shadow .15s; }
.composer :deep(.elx-x-sender:focus-within) { box-shadow: 0 0 0 1px #c9cdd4, 0 6px 20px rgba(15, 23, 42, .09); }
/* 组件用 ::after 画边框，聚焦时变成主题蓝，边框已由上面的阴影代替。 */
.composer :deep(.elx-x-sender::after) { display: none; }
/* 组件自带内边距只有 4px，配 20px 圆角时底栏贴着边：四周加宽 */
.composer :deep(.elx-x-sender__content) { padding: 8px 12px 10px 10px; }
/* 窄了一行放不下（手机、嵌在侧栏时）：权限、目录一行，模型、强度换到下一行靠右，底栏跟着长高 */
.composer :deep(.elx-x-sender__updown-action-list),
.composer :deep(.elx-x-sender__content--variant-updown) { height: auto !important; }
.composer :deep(.elx-x-sender__prefix) { row-gap: 4px; height: auto !important; }
/* 底栏左边是附件和权限，模型与思考强度靠右、挨着发送按钮（组件自己的选择器层级很深，只能用 !important 撑开）。 */
.composer :deep(.elx-x-sender__prefix) { flex: 1 !important; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
.model-picks { display: flex; flex: 1 1 auto; min-width: 0; justify-content: flex-end; align-items: center; gap: 2px; }
/* 放不下时按 权限→供应→目录→强度→模型 的顺序截短（composerShrink，悬停看全称），都截到最窄仍放不下才整组换行；发送键贴底，不在两行中间悬着 */
.model-picks > :deep(.channel) { flex: 0 1 auto; min-width: 0; }
.mode, .effort, .model { overflow: hidden; }
/* 同 Codex：权限、供应/模型不画下拉箭头，只在最后的思考强度后面留一个；悬停照样有浅灰底，看得出能点 */
.composer .mode :deep(.el-select__suffix), .composer .model :deep(.el-select__suffix), .composer :deep(.channel .caret) { display: none; }
.composer .mode.danger :deep(.el-select__selected-item) { color: #e6772e; }
.composer :deep(.elx-x-sender__updown-action-list) { align-items: flex-end; }
/* 下拉框去掉边框，平时只是一段灰字，悬停或打开时浅灰底。 */
.composer :deep(.el-select__wrapper) { min-height: 28px; padding: 0 8px; border-radius: 14px; background: transparent; box-shadow: none; }
.composer :deep(.el-select__wrapper:hover), .composer :deep(.el-select__wrapper.is-focused) { background: #f2f3f5; box-shadow: none; }
.composer :deep(.el-select__selected-item), .composer :deep(.el-select__placeholder) { color: #606266; }
/* 发送按钮：深色圆形，不可发送时浅灰。 */
/* 和底栏其余控件一样高（28px）、同一条底边，整行上下对齐，不高出一截 */
.composer :deep(.elx-x-sender__updown-action-list .elx-x-sender__action-list) { height: auto !important; min-height: 0; align-self: flex-end; display: flex; align-items: center; }
.composer :deep(.elx-x-sender__action-list-presets .el-button) { width: 28px; height: 28px; border: 0; background: #1f2329; color: #fff; }
.composer :deep(.elx-x-sender__action-list-presets .el-button:hover) { background: #3a3f47; }
.composer :deep(.elx-x-sender__action-list-presets .el-button.is-disabled) { background: #e5e6eb; color: #fff; }
.composer.dragging { background: #ecf5ff; outline: 2px dashed #409eff; outline-offset: -6px; }
.quotes { display: flex; flex-direction: column; gap: 4px; }
.quote-item { position: relative; display: flex; flex-direction: column; gap: 1px; padding: 4px 26px 4px 8px; border-left: 3px solid #e6a23c; border-radius: 4px; background: #fdf6ec; font-size: 12px; line-height: 1.5; }
.quote-text { display: -webkit-box; overflow: hidden; -webkit-line-clamp: 2; -webkit-box-orient: vertical; color: #606266; }
.quote-src { color: #b88230; font-size: 11.5px; }
.quote-item .remove { top: 4px; right: 4px; }
.pending-files { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-item { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 64px; max-width: 200px; height: 72px; padding: 4px; border: 1px solid #e4e7ed; border-radius: 8px; background: #fafbfc; font-size: 12px; }
.pending-item img { max-width: 120px; max-height: 48px; border-radius: 4px; object-fit: cover; }
.pending-item.failed { border-color: #f56c6c; cursor: pointer; }
.pending-item.failed .tag { color: #f56c6c; }
.file-name { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.tag { color: #909399; font-size: 11px; }
.remove { position: absolute; top: -7px; right: -7px; width: 18px; height: 18px; border-radius: 50%; border: 0; background: #909399; color: #fff; font-size: 10px; line-height: 18px; cursor: pointer; }
.remove:hover { background: #f56c6c; }
.attach.el-button { width: 28px; height: 28px; margin-right: 2px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: #606266; font-size: 18px; font-weight: 400; }
.attach.el-button:hover { background: #f2f3f5; color: #303133; }
.mode, .model, .effort, .cwd { flex: none; }
@media (max-width: 768px) {
  .composer { padding: 6px 12px 12px; }
}
.cwd { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 8px; border: 0; border-radius: 6px; background: none; color: #606266; font: inherit; font-size: 12px; cursor: pointer; }
.cwd:hover { background: #f2f3f5; color: #303133; }
.cwd-edit { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.cwd-edit .el-input { flex: 1; }
.cwd-note { margin: 0; flex-basis: 100%; color: #909399; font-size: 12px; }
.goal { display: flex; align-items: center; gap: 8px; padding: 4px 10px; border-radius: 8px; background: #f0f9eb; font-size: 12px; color: #606266; }
.goal.paused, .goal.blocked, .goal.usage_limited, .goal.budget_limited { background: #fdf6ec; }
.goal.complete { background: #f4f4f5; }
.goal-status { flex: none; color: #67c23a; font-weight: 600; }
.goal.paused .goal-status, .goal.blocked .goal-status, .goal.usage_limited .goal-status, .goal.budget_limited .goal-status { color: #e6a23c; }
.goal.complete .goal-status { color: #909399; }
.goal-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.goal-used { flex: none; color: #909399; }
.suggestion { align-self: flex-start; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 4px 10px; border: 1px dashed #c0c4cc; border-radius: 8px; background: #fff; color: #606266; font: inherit; font-size: 13px; cursor: pointer; }
/* 排队区：贴在输入框顶上的一张卡片，比输入框略窄，下沿压进输入框，看起来是一体的（同 Codex）。 */
.queue { margin: 0 14px -16px; padding: 4px 0 10px; border-radius: 14px 14px 0 0; background: #fff; box-shadow: 0 0 0 1px #e5e6eb; font-size: 13px; color: #303133; }
.queue-list { max-height: 136px; overflow-y: auto; }
.queue-paused { display: flex; align-items: center; gap: 8px; padding: 4px 12px 6px; border-bottom: 1px solid #f0f1f3; color: #909399; font-size: 12px; }
.queue-resume { padding: 0 8px; border: 0; border-radius: 10px; background: #f2f3f5; color: #303133; font: inherit; line-height: 20px; cursor: pointer; }
.queue-resume:hover { background: #e5e6eb; }
.queued { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 8px 0 12px; }
.queued + .queued { border-top: 1px solid #f5f6f7; }
.queued.movable { cursor: grab; }
.queued.lifted { opacity: .4; }
.queued.drop-before { box-shadow: inset 0 2px 0 #409eff; }
.queued.drop-after { box-shadow: inset 0 -2px 0 #409eff; }
.queued.editing { height: auto; align-items: flex-start; padding-top: 6px; padding-bottom: 6px; }
.queued.failed .queued-text { cursor: text; }
.queued-edit { flex: 1; min-width: 0; resize: vertical; font: inherit; line-height: 1.5; padding: 3px 6px; border: 1px solid #409eff; border-radius: 4px; outline: none; }
.queued:hover { background: #fafbfc; }
.queued-text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queued-files { flex: none; display: flex; align-items: center; gap: 3px; max-width: 40%; overflow: hidden; }
.queued-files img { width: 20px; height: 20px; border-radius: 4px; object-fit: cover; border: 1px solid #ebeef5; }
.queued-file { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-radius: 4px; background: #f2f3f5; color: #606266; font-size: 12px; line-height: 20px; }
.queued-state { flex: none; padding: 0 6px; border-radius: 4px; background: #f2f3f5; color: #606266; font-size: 12px; line-height: 20px; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
.queued-state.failed { background: #fde2e2; color: #f56c6c; }
.queued-state.held { background: #fdf6ec; color: #e6a23c; }
.queued.sending .queued-text { color: #a8abb2; }
.queued-tools { flex: none; display: flex; margin-left: auto; gap: 2px; opacity: 0; transition: opacity .12s; }
.queued:hover .queued-tools, .queued:focus-within .queued-tools { opacity: 1; }
@media (hover: none) { .queued-tools { opacity: 1; } }
.queued-icon { display: flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: none; color: #909399; cursor: pointer; }
.queued-icon:hover { background: #f2f3f5; color: #303133; }
.queued-icon svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.queued-steer { flex: none; padding: 0 10px; border: 1px solid #c6dcff; border-radius: 12px; background: #f0f6ff; color: #2f6fd6; font: inherit; font-size: 12px; line-height: 22px; cursor: pointer; }
.queued-steer:hover { background: #e1edff; border-color: #a8c8ff; }
.queued-steer:disabled { opacity: .5; cursor: default; }
.queued.failed .queued-steer { border-color: #fbc4c4; background: #fef0f0; color: #f56c6c; }
@keyframes spin { to { transform: rotate(360deg) } }
</style>

<style>
/* 撤销删除的提示（ElMessage 挂在 body 上，不能用 scoped） */
.queue-undo { display: inline-flex; align-items: center; gap: 10px; }
.queue-undo-btn { padding: 0; border: 0; background: none; color: #409eff; font: inherit; cursor: pointer; }
</style>
