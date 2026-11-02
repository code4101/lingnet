<script setup lang="ts">
import { computed, ref } from 'vue'
import { Bubble } from 'vue-element-plus-x'
import { MarkdownRenderer } from 'x-markdown-vue'
import './markdown.css'

import type { DisplayItem } from './display'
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

/** 提问的文字和图片是一条消息：文中 [Image #n] 是图片的入口，桌面悬停预览，点一下在气泡里展开、再点收起（手机没有悬停，只靠点）。 */
const user = computed(() => {
  const item = props.item
  if (item.kind === 'user') return { text: item.text, images: item.images ?? [] }
  return item.kind === 'image' ? { text: '', images: [item.src] } : undefined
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
  // 文中没写标签的图片（网页上直接发的）排在开头。
  const rest: Piece[] = images.slice(used).map((_, k) => ({ image: used + k, label: `[Image #${used + k + 1}]` }))
  return rest.length && pieces.length ? [...rest, { text: ' ' }, ...pieces] : [...rest, ...pieces]
})
const open = ref<number[]>([])
const toggle = (i: number) => {
  open.value = open.value.includes(i) ? open.value.filter(n => n !== i) : [...open.value, i].sort((a, b) => a - b)
}
const canHover = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover)').matches

const meta = computed(() => {
  const item = props.item
  if (item.kind !== 'user' && item.kind !== 'text') return ''
  return [item.ts ? formatStamp(item.ts) : '', item.kind === 'text' ? item.usage : ''].filter(Boolean).join(' · ')
})
</script>

<template>
  <div v-if="user" class="msg user-msg">
    <Bubble placement="end" shape="corner" max-width="80%" class="user-bubble">
      <template #content>
        <div class="user-text">
          <template v-for="(piece, n) in pieces" :key="n">
            <el-popover
              v-if="'image' in piece" :disabled="!canHover || open.includes(piece.image)"
              trigger="hover" placement="top" width="auto" :show-after="150" :persistent="false"
              :popper-style="{ padding: '3px' }"
            >
              <template #reference>
                <button type="button" class="image-tag" :class="{ open: open.includes(piece.image) }" @click="toggle(piece.image)">
                  {{ piece.label }}
                </button>
              </template>
              <img :src="user.images[piece.image]" alt="" class="peek" />
            </el-popover>
            <template v-else>{{ piece.text }}</template>
          </template>
        </div>
        <div v-if="open.length" class="opened">
          <el-image
            v-for="i in open" :key="i" :src="user.images[i]" :preview-src-list="user.images" :initial-index="i"
            fit="contain" class="opened-image" preview-teleported hide-on-click-modal
          />
        </div>
      </template>
    </Bubble>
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
  <el-alert v-else-if="item.kind === 'error'" :title="item.text" type="error" :closable="false" show-icon />
</template>

<style scoped>
.image-tag {
  display: inline; padding: 0 4px; margin: 0 1px; border: none; border-radius: 4px; font: inherit;
  color: #409eff; background: rgba(64, 158, 255, .1); cursor: pointer;
}
.image-tag:hover, .image-tag.open { background: rgba(64, 158, 255, .2); }
.peek { display: block; max-width: min(480px, 70vw); max-height: 360px; border-radius: 3px; }
.opened { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.opened-image { max-width: 100%; max-height: 360px; border-radius: 6px; cursor: zoom-in; }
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
.msg:hover .meta, .msg:hover .foot > .feedback, .foot > .feedback.rated, .foot > .feedback:has(.editor) { opacity: 1; }
.result-line { align-self: center; font-size: 12px; color: #909399; }
.result-line.error { color: #f56c6c; }
</style>
