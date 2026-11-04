<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { MarkdownRenderer } from 'x-markdown-vue'
import { fixCjkEmphasis } from './cjkEmphasis'
import './markdown.css'

import { errorMessage, useApi } from '../api'

/** 旁问（同 Claude Code 的 /btw）：宽屏时放在会话右侧的空白里，带着当前会话的上下文问题外话，
 *  不打断正在跑的任务、不写进原会话。问答按会话记在本浏览器里，可以同时问好几条。
 *  可粘贴图片：随问题作为图片内容一起发给 CC（旁问没有工具，不能靠本地路径读图）。 */
const props = defineProps<{ ai: string; sessionId: string; cwd: string }>()
const api = useApi()

/** images 是 dataURL，只在内存里；存进 localStorage 时只留张数，免得撑爆。 */
type Entry = { id: number; question: string; answer: string; error: string; pending: boolean; seconds: number; images?: string[]; imageCount?: number }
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
  const done = Object.entries(all.value)
    .map(([k, list]) => [k, list.filter(e => !e.pending).map(({ images, ...e }) => ({ ...e, imageCount: images?.length ?? e.imageCount }))] as const)
    .filter(([, l]) => l.length).slice(-50)
  try { localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(done))) } catch { /* 隐私模式或满了 */ }
}

const entries = computed(() => all.value[props.sessionId] ?? [])
const draft = ref('')
const pasted = ref<string[]>([])
const list = ref<HTMLElement>()

/** 截图常有几 MB：长边压到 2000、超过 700KB 转 JPEG，请求体要过公网 nginx 的 1MB 上限。 */
const MAX_SIDE = 2000
const MAX_BYTES = 700_000
function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
async function shrink(file: File): Promise<string> {
  const url = await readAsDataUrl(file)
  const img = new Image()
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url })
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height))
  if (scale === 1 && url.length * 0.75 <= MAX_BYTES) return url
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(img.width * scale)
  canvas.height = Math.round(img.height * scale)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const png = canvas.toDataURL('image/png')
  if (png.length * 0.75 <= MAX_BYTES) return png
  for (const quality of [0.9, 0.8, 0.7, 0.6]) {
    const jpeg = canvas.toDataURL('image/jpeg', quality)
    if (jpeg.length * 0.75 <= MAX_BYTES || quality === 0.6) return jpeg
  }
  return png
}
async function onPaste(event: ClipboardEvent) {
  const files = [...(event.clipboardData?.files ?? [])].filter(f => f.type.startsWith('image/'))
  if (!files.length) return
  event.preventDefault()
  for (const file of files) {
    try { pasted.value = [...pasted.value, await shrink(file)] } catch { /* 读不了的图跳过 */ }
  }
}
function toPayload(url: string) {
  const [head, data] = url.split(',', 2)
  return { media_type: head.slice(5, head.indexOf(';')), data }
}

async function scrollToEnd() {
  await nextTick()
  list.value?.scrollTo({ top: list.value.scrollHeight })
}
watch(() => props.sessionId, () => { draft.value = ''; pasted.value = []; void scrollToEnd() }, { immediate: true })

async function ask() {
  const question = draft.value.trim()
  const images = pasted.value
  if (!question && !images.length) return
  draft.value = ''
  pasted.value = []
  const sid = props.sessionId
  const entry: Entry = { id: ++seq, question, answer: '', error: '', pending: true, seconds: 0, images }
  all.value = { ...all.value, [sid]: [...(all.value[sid] ?? []), entry].slice(-MAX_PER_SESSION) }
  void scrollToEnd()
  const started = Date.now()
  const target = () => all.value[sid]?.find(e => e.id === entry.id)
  try {
    const result = await api.askBtw(props.ai, sid, question, props.cwd, images.map(toPayload))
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
        <div class="q">
          <span class="text">
            <span v-if="e.images?.length" class="thumbs"><img v-for="(src, i) in e.images" :key="i" :src="src" class="thumb"></span>
            <span v-else-if="e.imageCount" class="img-tag">[图片 ×{{ e.imageCount }}]</span>
            {{ e.question }}
          </span><button v-if="!e.pending" class="x" title="删除" @click="remove(e)">×</button></div>
        <div v-if="e.pending" class="wait"><span class="spinner" />在读会话上下文…</div>
        <div v-else-if="e.error" class="error">{{ e.error }}</div>
        <MarkdownRenderer v-else class="x-md-renderer lingnet-markdown a" :markdown="fixCjkEmphasis(e.answer)" />
        <div v-if="!e.pending && e.seconds" class="meta">用时 {{ e.seconds }} 秒</div>
      </div>
    </div>
    <div class="composer">
      <div v-if="pasted.length" class="thumbs pending-imgs">
        <span v-for="(src, i) in pasted" :key="i" class="pending-img">
          <img :src="src" class="thumb"><button class="x" title="移除" @click="pasted = pasted.filter((_, j) => j !== i)">×</button>
        </span>
      </div>
      <textarea
        v-model="draft" class="input" rows="3" placeholder="顺便问一句（Enter 发送，可粘贴图片）"
        @keydown="onKeydown" @paste="onPaste"
      />
    </div>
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
.composer { flex: none; margin: 0 10px 10px; border: 1px solid #dcdfe6; border-radius: 6px; background: #fff; display: flex; flex-direction: column; }
.composer:focus-within { border-color: #409eff; }
.input { padding: 6px 8px; border: 0; border-radius: 6px; resize: none; font: inherit; font-size: 13px; outline: none; background: transparent; }
.thumbs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
.thumb { max-width: 96px; max-height: 64px; border-radius: 4px; border: 1px solid #e4e7ed; object-fit: cover; display: block; }
.img-tag { color: #909399; margin-right: 4px; }
.pending-imgs { padding: 6px 8px 0; margin: 0; }
.pending-img { position: relative; }
.pending-img .x { position: absolute; top: -4px; right: -4px; visibility: visible; background: #fff; border-radius: 50%; line-height: 14px; }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
