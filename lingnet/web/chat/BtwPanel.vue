<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { MarkdownRenderer } from 'x-markdown-vue'
import { fixCjkEmphasis } from './cjkEmphasis'
import './markdown.css'

import { errorMessage, useApi } from '../api'

/** 旁问（同 Claude Code 的 /btw）：宽屏时放在会话右侧的空白里，带着当前会话的上下文问题外话，
 *  不打断正在跑的任务、不写进原会话。问答按会话记在本浏览器里，可以同时问好几条。 */
const props = defineProps<{ ai: string; sessionId: string; cwd: string }>()
const api = useApi()

type Entry = { id: number; question: string; answer: string; error: string; pending: boolean; seconds: number }
const STORE_KEY = 'lingnet:btw'
const MAX_PER_SESSION = 30
/** 会话 id → 问答；跨会话切换保留，写进 localStorage 以便刷新后还在。 */
const all = ref<Record<string, Entry[]>>(load())
let seq = Date.now()

function load(): Record<string, Entry[]> {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    return saved && typeof saved === 'object' ? saved : {}
  } catch { return {} }
}
function save() {
  // 只存答完的；最近 50 个会话
  const done = Object.entries(all.value).map(([k, list]) => [k, list.filter(e => !e.pending)] as const).filter(([, l]) => l.length).slice(-50)
  try { localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(done))) } catch { /* 隐私模式或满了 */ }
}

const entries = computed(() => all.value[props.sessionId] ?? [])
const draft = ref('')
const list = ref<HTMLElement>()

async function scrollToEnd() {
  await nextTick()
  list.value?.scrollTo({ top: list.value.scrollHeight })
}
watch(() => props.sessionId, () => { draft.value = ''; void scrollToEnd() }, { immediate: true })

async function ask() {
  const question = draft.value.trim()
  if (!question) return
  draft.value = ''
  const sid = props.sessionId
  const entry: Entry = { id: ++seq, question, answer: '', error: '', pending: true, seconds: 0 }
  all.value = { ...all.value, [sid]: [...(all.value[sid] ?? []), entry].slice(-MAX_PER_SESSION) }
  void scrollToEnd()
  const started = Date.now()
  const target = () => all.value[sid]?.find(e => e.id === entry.id)
  try {
    const result = await api.askBtw(props.ai, sid, question, props.cwd)
    Object.assign(target() ?? {}, { answer: result.answer || '（没有回答）', seconds: Math.round(result.duration_ms / 1000) })
  } catch (error) {
    Object.assign(target() ?? {}, { error: errorMessage(error), seconds: Math.round((Date.now() - started) / 1000) })
  } finally {
    const t = target()
    if (t) t.pending = false
    all.value = { ...all.value }
    save()
    if (sid === props.sessionId) void scrollToEnd()
  }
}
function remove(entry: Entry) {
  all.value = { ...all.value, [props.sessionId]: entries.value.filter(e => e !== entry) }
  save()
}
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void ask()
}
</script>

<template>
  <aside class="btw">
    <div class="head" title="带着这个会话的上下文问题外话：不打断正在跑的任务、不写进会话，也不能调用工具">旁问 /btw</div>
    <div ref="list" class="list">
      <div v-for="e in entries" :key="e.id" class="entry">
        <div class="q"><span class="text">{{ e.question }}</span><button v-if="!e.pending" class="x" title="删除" @click="remove(e)">×</button></div>
        <div v-if="e.pending" class="wait"><span class="spinner" />在读会话上下文…</div>
        <div v-else-if="e.error" class="error">{{ e.error }}</div>
        <MarkdownRenderer v-else class="x-md-renderer lingnet-markdown a" :markdown="fixCjkEmphasis(e.answer)" />
        <div v-if="!e.pending && e.seconds" class="meta">用时 {{ e.seconds }} 秒</div>
      </div>
    </div>
    <textarea
      v-model="draft" class="input" rows="3" placeholder="顺便问一句（Enter 发送）"
      @keydown="onKeydown"
    />
  </aside>
</template>

<style scoped>
.btw { width: 340px; flex: none; display: flex; flex-direction: column; min-height: 0; border-left: 1px solid #ebeef5; background: #fafbfc; }
.head { flex: none; padding: 10px 14px 6px; font-size: 12px; color: #909399; cursor: help; }
.list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 14px 8px; display: flex; flex-direction: column; gap: 14px; overflow-wrap: anywhere; }
.entry { display: flex; flex-direction: column; gap: 4px; }
.q { display: flex; gap: 6px; align-items: flex-start; padding: 6px 8px; border-radius: 6px; background: #eef1f5; font-size: 13px; color: #303133; }
.q .text { flex: 1; min-width: 0; white-space: pre-wrap; word-break: break-word; }
.x { flex: none; border: 0; background: none; padding: 0 2px; color: #c0c4cc; cursor: pointer; font-size: 14px; line-height: 18px; visibility: hidden; }
.entry:hover .x { visibility: visible; }
.x:hover { color: #f56c6c; }
.a { font-size: 13px; }
.a :deep(.x-md-renderer), .a:deep(.x-md-renderer) { padding: 0 !important; }
.wait { display: flex; align-items: center; gap: 6px; color: #909399; font-size: 12px; }
.spinner { width: 10px; height: 10px; border: 2px solid #dcdfe6; border-top-color: #409eff; border-radius: 50%; animation: spin .8s linear infinite; }
.error { color: #f56c6c; font-size: 12px; white-space: pre-wrap; }
.meta { color: #c0c4cc; font-size: 11px; }
.input { flex: none; margin: 0 10px 10px; padding: 6px 8px; border: 1px solid #dcdfe6; border-radius: 6px; resize: none; font: inherit; font-size: 13px; outline: none; background: #fff; }
.input:focus { border-color: #409eff; }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
