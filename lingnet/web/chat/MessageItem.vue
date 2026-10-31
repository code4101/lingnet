<script setup lang="ts">
import { computed } from 'vue'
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

const meta = computed(() => {
  const item = props.item
  if (item.kind !== 'user' && item.kind !== 'text') return ''
  return [item.ts ? formatStamp(item.ts) : '', item.kind === 'text' ? item.usage : ''].filter(Boolean).join(' · ')
})
</script>

<template>
  <div v-if="item.kind === 'user'" class="msg user-msg">
    <Bubble placement="end" shape="corner" max-width="80%" class="user-bubble">
      <template #content><div class="user-text">{{ item.text }}</div></template>
    </Bubble>
    <div class="foot end">
      <FeedbackBar v-if="mid" :mid="mid" align="end" />
      <span class="meta">{{ meta }}</span>
    </div>
  </div>
  <el-image
    v-else-if="item.kind === 'image'" :src="item.src" :preview-src-list="[item.src]" fit="contain"
    class="user-image" preview-teleported hide-on-click-modal
  />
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
.user-image { align-self: flex-end; max-width: min(360px, 60%); max-height: 240px; border-radius: 8px; border: 1px solid #e4e7ed; cursor: zoom-in; }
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
