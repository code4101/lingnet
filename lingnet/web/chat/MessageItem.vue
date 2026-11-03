<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Bubble } from 'vue-element-plus-x'
import { MarkdownRenderer } from 'x-markdown-vue'
import './markdown.css'

import { errorMessage, formatSize, useApi } from '../api'
import type { DisplayItem, FileRef } from './display'
import FeedbackBar from './FeedbackBar.vue'
import { useFeedback } from './feedback'
import ThinkingBlock from './ThinkingBlock.vue'
import { formatStamp } from './time'
import ToolCard from './ToolCard.vue'

/** 一条消息；turnEnd 表示一轮的最终回复，悬停显示完成时间。 */
const props = defineProps<{ item: DisplayItem; turnEnd?: boolean; running?: boolean }>()

/** 有消息 id、外层提供了反馈上下文时，用户消息和一轮的最终回复下可以点赞点踩。 */
const feedback = useFeedback()
const mid = computed(() => feedback && (props.item.kind === 'user' || props.item.kind === 'text') ? props.item.mid : undefined)

/** 提问的文字、图片和文件是一条消息：文中 [Image #n] 悬停预览、点一下打开大图（可缩放、下载）；
 *  正文里没有标签对应的图片才显示缩略图，不重复列出；缩略图和文件卡片排在气泡上方（同 Codex）。
 *  文件显示成卡片，浏览器能直接看的（图片、PDF、文本）点开在新标签预览，其余点开即下载；右侧按钮总是下载原件。 */
const user = computed(() => {
  const item = props.item
  if (item.kind === 'user') return { text: item.text, images: item.images ?? [], files: item.files ?? [] }
  return item.kind === 'image' ? { text: '', images: [item.src], files: [] as FileRef[] } : undefined
})
type Piece = { text: string } | { image: number; label: string }
const pieces = computed<Piece[]>(() => {
  if (!user.value) return []
  const { text, images } = user.value
  const pieces: Piece[] = []
  let used = 0
  for (const part of text.split(/(\[Image #\d+\])/)) {
    if (/^\[Image #\d+\]$/.test(part) && used < images.length) pieces.push({ image: used++, label: part })
    else if (part) pieces.push({ text: part })
  }
  return pieces
})
/** 正文里没有 [Image #n] 标签对应的图片（按下标），只有这些显示缩略图。 */
const looseImages = computed(() => {
  const tagged = new Set(pieces.value.flatMap(piece => 'image' in piece ? [piece.image] : []))
  return (user.value?.images ?? []).map((src, i) => ({ src, i })).filter(({ i }) => !tagged.has(i))
})
const canHover = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches

const viewing = ref(-1)
const viewIndex = ref(0)
function view(i: number) { viewing.value = i; viewIndex.value = i }
function save(href: string, name: string) {
  Object.assign(document.createElement('a'), { href, download: name }).click()
}
function saveImage(i: number) {
  const src = user.value?.images[i]
  if (!src) return
  const ext = /^data:image\/(\w+)/.exec(src)?.[1]?.replace('jpeg', 'jpg') ?? 'png'
  save(src, `image-${i + 1}.${ext}`)
}

// 浏览器能安全直接打开的类型；html、svg 等会执行脚本的一律当纯文本看。
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i
const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|log|py|js|mjs|ts|vue|ya?ml|toml|ini|cfg|conf|sh|bat|ps1|xml|html?|svg|sql|go|rs|java|kt|c|cc|cpp|h|hpp|css|scss|diff|patch)$/i
const previewType = (name: string) =>
  /\.pdf$/i.test(name) ? 'application/pdf'
    : IMAGE_EXT.test(name) ? '' // 保留原类型
      : TEXT_EXT.test(name) ? 'text/plain;charset=utf-8' : undefined
const api = useApi()
async function openFile(file: FileRef, download = false) {
  const type = download ? undefined : previewType(file.name)
  // 新标签要在点击当下打开，等取回文件再填地址，不会被拦截弹窗。
  const tab = type === undefined ? null : window.open('', '_blank')
  try {
    const blob = await api.chatUploadBlob(file.path)
    const url = URL.createObjectURL(type ? new Blob([blob], { type }) : blob)
    if (tab) tab.location.href = url
    else save(url, file.name)
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (error) {
    tab?.close()
    ElMessage.error(errorMessage(error))
  }
}

const meta = computed(() => {
  const item = props.item
  if (item.kind !== 'user' && item.kind !== 'text') return ''
  return [item.ts ? formatStamp(item.ts) : '', item.kind === 'text' ? item.usage : ''].filter(Boolean).join(' · ')
})
</script>

<template>
  <div v-if="user" class="msg user-msg">
    <div v-if="looseImages.length || user.files.length" class="attachments">
      <div v-if="looseImages.length" class="thumbs">
        <img v-for="{ src, i } in looseImages" :key="i" :src="src" alt="" class="thumb" :title="`[Image #${i + 1}]`" @click="view(i)" />
      </div>
      <div v-if="user.files.length" class="files">
        <div v-for="file in user.files" :key="file.path" class="file-card">
          <button type="button" class="file-open" :title="previewType(file.name) !== undefined ? '预览' : '下载'" @click="openFile(file)">
            <span class="file-icon">📄</span>
            <span class="file-name">{{ file.name }}</span>
            <span class="file-size">{{ formatSize(file.size) }}</span>
          </button>
          <button type="button" class="file-save" title="下载" @click="openFile(file, true)">⤓</button>
        </div>
      </div>
    </div>
    <Bubble v-if="user.text" placement="end" shape="corner" max-width="80%" class="user-bubble">
      <template #content>
        <div class="user-text">
          <template v-for="(piece, n) in pieces" :key="n">
            <el-popover
              v-if="'image' in piece" :disabled="!canHover"
              trigger="hover" placement="top" width="auto" :show-after="150" :persistent="false"
              :popper-style="{ padding: '3px' }"
            >
              <template #reference>
                <button type="button" class="image-tag" @click="view(piece.image)">{{ piece.label }}</button>
              </template>
              <img :src="user.images[piece.image]" alt="" class="peek" />
            </el-popover>
            <template v-else>{{ piece.text }}</template>
          </template>
        </div>
      </template>
    </Bubble>
    <el-image-viewer
      v-if="viewing >= 0" :url-list="user.images" :initial-index="viewing" teleported hide-on-click-modal
      @switch="(i: number) => (viewIndex = i)" @close="viewing = -1"
    >
      <button type="button" class="viewer-save" title="下载" @click="saveImage(viewIndex)">⤓</button>
    </el-image-viewer>
    <div class="foot end">
      <FeedbackBar v-if="mid" :mid="mid" align="end" />
      <span class="meta">{{ meta }}</span>
    </div>
  </div>
  <div v-else-if="item.kind === 'text'" class="assistant" :class="{ msg: turnEnd }">
    <MarkdownRenderer class="x-md-renderer lingnet-markdown" :markdown="item.text" :enable-animate="!!item.live" />
    <div v-if="turnEnd" class="foot">
      <FeedbackBar v-if="mid" :mid="mid" />
      <span class="meta">{{ meta }}</span>
    </div>
  </div>
  <ThinkingBlock
    v-else-if="item.kind === 'thinking'" :text="item.text" :live="item.live" :started-at="item.startedAt"
  />
  <ToolCard v-else-if="item.kind === 'tool'" :name="item.name" :input="item.input" :result="item.result" :running="running" />
  <div v-else-if="item.kind === 'result'" class="result-line" :class="{ error: item.error }">{{ item.text }}</div>
  <div v-else-if="item.kind === 'note'" class="retry-line">{{ item.text }}</div>
  <div v-else-if="item.kind === 'error' && item.retry" class="retry-line" :title="item.text">↻ {{ item.text }}</div>
  <el-alert v-else-if="item.kind === 'error'" :title="item.text" type="error" :closable="false" show-icon />
</template>

<style scoped>
.image-tag {
  display: inline; padding: 0 4px; margin: 0 1px; border: none; border-radius: 4px; font: inherit;
  color: #409eff; background: rgba(64, 158, 255, .1); cursor: pointer;
}
.image-tag:hover { background: rgba(64, 158, 255, .2); }
.peek { display: block; max-width: min(480px, 70vw); max-height: 360px; border-radius: 3px; }
.attachments { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; margin-bottom: 4px; }
.thumbs, .files { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; max-width: 80%; }
.thumb { display: block; width: 64px; height: 64px; object-fit: cover; border: 1px solid #ebeef5; border-radius: 8px; cursor: zoom-in; background: #fff; }
.file-card { display: flex; align-items: stretch; max-width: 240px; border: 1px solid #ebeef5; border-radius: 8px; background: #fff; overflow: hidden; font-size: 13px; }
.file-card button { border: 0; background: transparent; font: inherit; color: #303133; cursor: pointer; }
.file-card button:hover { background: #f0f5ff; color: #409eff; }
.file-open { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 4px 8px; }
.file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-size { flex: none; font-size: 12px; color: #909399; }
.file-save { flex: none; padding: 0 8px; border-left: 1px solid #ebeef5 !important; font-size: 15px; }
.viewer-save {
  position: absolute; z-index: 1; top: 40px; right: 96px; width: 44px; height: 44px; border: 0; border-radius: 50%;
  background: #606266; color: #fff; font-size: 22px; cursor: pointer; opacity: .8;
}
.viewer-save:hover { opacity: 1; }
.user-text { white-space: pre-wrap; word-break: break-word; }
.assistant { min-width: 0; font-size: 14px; line-height: 1.7; color: #303133; }
/* 渲染器把四周 16px 内边距写死在行内样式里，正文会比工具行、思考行缩进一截；去掉，并去掉首尾段落的外边距。 */
.assistant :deep(.x-md-renderer) { padding: 0 !important; }
.assistant :deep(.x-md-core > :first-child) { margin-top: 0; }
.assistant :deep(.x-md-core > :last-child) { margin-bottom: 0; }
/* 悬停显示时间和点赞点踩：给发送的消息和一轮的最终回复留一行，平时透明；已评价、正在点评的一直显示。 */
.foot { display: flex; align-items: flex-start; gap: 8px; min-height: 22px; margin-top: 2px; }
.foot.end { flex-direction: row-reverse; }
.meta { flex: none; font-size: 11px; line-height: 22px; color: #a8abb2; opacity: 0; transition: opacity .15s; }
.foot > .feedback { min-width: 0; opacity: 0; transition: opacity .15s; }
.foot > .feedback.end { flex: 0 1 auto; }
/* 点开了点评框：鼠标移开也一直显示，不留一块透明的空位 */
.msg:hover .meta, .msg:hover .foot > .feedback, .foot > .feedback.rated, .foot > .feedback.open, .foot:has(> .feedback.open) > .meta { opacity: 1; }
.result-line { align-self: center; font-size: 12px; color: #909399; }
.result-line.error { color: #f56c6c; }
.retry-line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #b1b3b8; font-size: 12px; }
</style>
