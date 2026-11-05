<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Bubble } from 'vue-element-plus-x'
import { MarkdownRenderer } from 'x-markdown-vue'
import { fixCjkEmphasis } from './cjkEmphasis'
import './markdown.css'

import { errorMessage, formatSize, useApi } from '../api'
import type { DisplayItem, FileRef } from './display'
import { fileName, isImage, localImageUrl, localPath, openBlob, previewType, sameSite, saveHref } from './localFiles'
import FeedbackBar from './FeedbackBar.vue'
import { useFeedback } from './feedback'
import ThinkingBlock from './ThinkingBlock.vue'
import { formatStamp } from './time'
import { inlineSrc } from './inlineImages'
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
  // 内嵌大图是占位串，inlineSrc 换成取回的地址（没取回时为空串，取回后自动刷新）
  if (item.kind === 'user') return { text: item.text, images: (item.images ?? []).map(inlineSrc), files: item.files ?? [] }
  return item.kind === 'image' ? { text: '', images: [inlineSrc(item.src)], files: [] as FileRef[] } : undefined
})
/** 提问时间（毫秒）：写在气泡上，右侧提问导航悬停时显示 */
const userTs = computed(() => (props.item.kind === 'user' && props.item.ts) || undefined)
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

/** 大图查看：用户消息看随消息发的图片，AI 回复看正文里内嵌的本机图片。 */
const viewerUrls = ref<string[]>([])
const viewerNames = ref<string[]>([])
const viewing = ref(-1)
const viewIndex = ref(0)
function openViewer(urls: string[], names: string[], i: number) {
  viewerUrls.value = urls
  viewerNames.value = names
  viewing.value = i
  viewIndex.value = i
}
function view(i: number) {
  const images = user.value?.images ?? []
  openViewer(images, images.map((src, k) => `image-${k + 1}.${/^data:image\/(\w+)/.exec(src)?.[1]?.replace('jpeg', 'jpg') ?? 'png'}`), i)
}
function saveImage(i: number) {
  const src = viewerUrls.value[i]
  if (src) saveHref(src, viewerNames.value[i] ?? `image-${i + 1}.png`)
}

const api = useApi()
async function openFile(file: FileRef, download = false) {
  try { await openBlob(() => api.chatUploadBlob(file.path), file.name, download) } catch (error) { ElMessage.error(errorMessage(error)) }
}

/** AI 回复里的本机文件（同 Codex）：![](/abs/a.png) 经灵网取回内嵌显示、点开看大图；[a.pdf](/abs/a.pdf) 点开预览或下载。
 *  正文是逐字渲染的，用 MutationObserver 处理新出现的图片和链接。 */
const answerEl = ref<HTMLElement>()
let observer: MutationObserver | null = null
function linkLocalFiles(root: HTMLElement) {
  // AI 给的 localhost 链接、图片：页面在本机打开就照用，经公网域名打开就换成当前域名下的同一路径
  for (const el of root.querySelectorAll<HTMLImageElement | HTMLAnchorElement>('img[src]:not([data-host]), a[href]:not([data-host])')) {
    const attr = el instanceof HTMLImageElement ? 'src' : 'href'
    const moved = sameSite(el.getAttribute(attr), location)
    el.dataset.host = '1'
    if (moved) el.setAttribute(attr, moved)
  }
  // 行内代码里的本机路径（`/tmp/a.png`）：点开预览或下载，同 [a.png](/tmp/a.png)
  for (const code of root.querySelectorAll<HTMLElement>(':not(pre) > code:not([data-local])')) {
    const path = localPath(code.textContent)
    if (!path || !/\.[A-Za-z0-9]{1,8}$/.test(path) || code.closest('a')) continue // 只认带扩展名的文件，目录点开没东西可看
    code.dataset.local = path
    const link = Object.assign(document.createElement('a'), { href: '#', title: previewType(fileName(path)) === undefined ? `下载 ${path}` : `预览 ${path}` })
    link.dataset.local = path
    code.replaceWith(link)
    link.append(code)
  }
  for (const img of root.querySelectorAll<HTMLImageElement>('img:not([data-local])')) {
    const path = localPath(img.getAttribute('src'))
    if (!path) continue
    img.dataset.local = path
    img.removeAttribute('src')
    img.classList.add('local-image')
    localImageUrl(api, path).then(url => { img.src = url }).catch(error => {
      img.replaceWith(Object.assign(document.createElement('span'), { className: 'local-missing', textContent: `［图片取不回：${errorMessage(error)}］` }))
    })
  }
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a:not([data-local])')) {
    const path = localPath(link.getAttribute('href'))
    if (!path) continue
    link.dataset.local = path
    link.removeAttribute('target')
    link.href = '#'
    link.title = previewType(fileName(path)) === undefined ? `下载 ${path}` : `预览 ${path}`
  }
}
async function onAnswerClick(event: MouseEvent) {
  const target = event.target as HTMLElement
  const img = target.closest<HTMLImageElement>('img[data-local]')
  if (img?.src) {
    event.preventDefault()
    const imgs = [...(answerEl.value?.querySelectorAll<HTMLImageElement>('img[data-local]') ?? [])].filter(i => i.src)
    openViewer(imgs.map(i => i.src), imgs.map(i => fileName(i.dataset.local!)), Math.max(0, imgs.indexOf(img)))
    return
  }
  const link = target.closest<HTMLAnchorElement>('a[data-local]')
  if (!link) return
  event.preventDefault()
  const path = link.dataset.local!
  if (isImage(path)) {
    try { openViewer([await localImageUrl(api, path)], [fileName(path)], 0) } catch (error) { ElMessage.error(errorMessage(error)) }
    return
  }
  try { await openBlob(() => api.chatLocalBlob(path), fileName(path), event.altKey) } catch (error) { ElMessage.error(errorMessage(error)) }
}
onMounted(() => {
  const el = answerEl.value
  if (!el) return
  linkLocalFiles(el)
  observer = new MutationObserver(() => linkLocalFiles(el))
  observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href'] })
})
onBeforeUnmount(() => observer?.disconnect())

const meta = computed(() => {
  const item = props.item
  if (item.kind !== 'user' && item.kind !== 'text') return ''
  return [item.ts ? formatStamp(item.ts) : '', item.kind === 'text' ? item.usage : ''].filter(Boolean).join(' · ')
})
</script>

<template>
  <div v-if="user" class="msg user-msg" :data-at="userTs">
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
    <!-- 提问和它下面的评论、图标同宽：评论左边与气泡左边对齐，不往左铺满整行 -->
    <div class="user-col">
    <Bubble v-if="user.text" placement="end" shape="corner" max-width="100%" class="user-bubble" :data-ts="userTs">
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
    <div class="foot end">
      <span v-if="item.kind === 'user' && item.steered" class="steered" title="运行中引导进这一轮的消息">↳ 引导</span>
      <FeedbackBar v-if="mid" :mid="mid" align="end"><span class="meta">{{ meta }}</span></FeedbackBar>
      <span v-else class="meta">{{ meta }}</span>
    </div>
    </div>
  </div>
  <div v-else-if="item.kind === 'text'" class="assistant" :class="{ msg: turnEnd }" :data-at="item.ts || undefined">
    <div ref="answerEl" @click="onAnswerClick"><MarkdownRenderer class="x-md-renderer lingnet-markdown" :markdown="fixCjkEmphasis(item.text)" :enable-animate="!!item.live" /></div>
    <div v-if="turnEnd" class="foot">
      <FeedbackBar v-if="mid" :mid="mid"><span class="meta">{{ meta }}</span></FeedbackBar>
      <span v-else class="meta">{{ meta }}</span>
    </div>
  </div>
  <ThinkingBlock
    v-else-if="item.kind === 'thinking'" :text="item.text" :live="item.live" :started-at="item.startedAt"
  />
  <ToolCard v-else-if="item.kind === 'tool'" :name="item.name" :input="item.input" :result="item.result" :running="running" />
  <div v-else-if="item.kind === 'result'" class="result-line" :class="{ error: item.error }">{{ item.text }}</div>
  <div v-else-if="item.kind === 'note'" class="retry-line" :class="{ 'api-retry': item.retry, 'retry-failed': item.gaveUp }" :role="item.gaveUp ? 'alert' : undefined">{{ item.text }}</div>
  <div v-else-if="item.kind === 'error' && item.retry" class="retry-line" :title="item.text">↻ {{ item.text }}</div>
  <div v-else-if="item.kind === 'error' && item.notice" class="retry-line">{{ item.text }}</div>
  <el-alert v-else-if="item.kind === 'error'" :title="item.text" type="error" :closable="false" show-icon />
  <el-image-viewer
    v-if="viewing >= 0" :url-list="viewerUrls" :initial-index="viewing" teleported hide-on-click-modal
    @switch="(i: number) => (viewIndex = i)" @close="viewing = -1"
  >
    <button type="button" class="viewer-save" title="下载" @click="saveImage(viewIndex)">⤓</button>
  </el-image-viewer>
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
.user-col { display: flex; flex-direction: column; align-items: flex-end; width: fit-content; max-width: 80%; margin-left: auto; }
.user-col > .foot { align-self: stretch; }
.user-col > .foot > .feedback.end { flex: 1 1 0; }
/* 评论照旧靠右；只是不撑宽这一列，长评论在气泡左边处截断 */
.user-col :deep(.feedback .line) { contain: inline-size; align-self: stretch; justify-content: flex-end; }
.assistant :deep(img.local-image) { display: block; max-width: min(100%, 480px); max-height: 360px; margin: 4px 0; border: 1px solid #ebeef5; border-radius: 8px; cursor: zoom-in; }
.assistant :deep(img.local-image:not([src])) { width: 120px; height: 80px; background: #f5f7fa; }
.assistant :deep(.local-missing) { color: #909399; font-size: 12px; }
.assistant { min-width: 0; font-size: 14px; line-height: 1.7; color: #303133; }
/* 渲染器把四周 16px 内边距写死在行内样式里，正文会比工具行、思考行缩进一截；去掉，并去掉首尾段落的外边距。 */
.assistant :deep(.x-md-renderer) { padding: 0 !important; }
.assistant :deep(.x-md-core > :first-child) { margin-top: 0; }
.assistant :deep(.x-md-core > :last-child) { margin-bottom: 0; }
/* 悬停显示时间、评论和收藏：给发送的消息和一轮的最终回复留一行，平时透明；已评价、正在评论的一直显示。 */
.foot { display: flex; align-items: flex-start; gap: 8px; min-height: 22px; margin-top: 2px; }
.foot.end { flex-direction: row-reverse; }
.steered { flex: none; font-size: 11px; line-height: 22px; color: #8c9bb0; }
.meta { flex: none; font-size: 11px; line-height: 22px; color: #a8abb2; opacity: 0; transition: opacity .15s; }
.foot > .feedback { min-width: 0; opacity: 0; transition: opacity .15s; }
.foot > .feedback.end { flex: 0 1 auto; }
/* 点开了评论框：鼠标移开也一直显示，不留一块透明的空位 */
.msg:hover .meta, .msg:hover .foot > .feedback, .foot > .feedback.rated, .foot > .feedback.open, .foot:has(> .feedback.open) .meta { opacity: 1; }
/* 手机等不能悬停的设备：时间、评论、收藏一直显示，和电脑悬停看到的一样 */
@media (hover: none) { .meta, .foot > .feedback { opacity: 1; } }
.result-line { align-self: center; font-size: 12px; color: #909399; }
.result-line.error { color: #f56c6c; }
.retry-line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #b1b3b8; font-size: 12px; }
.retry-line.api-retry { white-space: pre-wrap; overflow-wrap: anywhere; color: #8a6d3b; }
.retry-line.retry-failed { color: #c45656; }
</style>
