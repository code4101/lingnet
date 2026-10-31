<script setup lang="ts">
import { computed } from 'vue'
import { Bubble } from 'vue-element-plus-x'
import { MarkdownRenderer } from 'x-markdown-vue'
import './markdown.css'

import type { DisplayItem } from './display'
import ThinkingBlock from './ThinkingBlock.vue'
import { formatStamp } from './time'
import ToolCard from './ToolCard.vue'

/** 一条消息；turnEnd 表示一轮的最终回复，悬停显示完成时间。 */
const props = defineProps<{ item: DisplayItem; turnEnd?: boolean; running?: boolean }>()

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
    <div class="meta">{{ meta }}</div>
  </div>
  <el-image
    v-else-if="item.kind === 'image'" :src="item.src" :preview-src-list="[item.src]" fit="contain"
    class="user-image" preview-teleported hide-on-click-modal
  />
  <div v-else-if="item.kind === 'text'" class="assistant" :class="{ msg: turnEnd }">
    <MarkdownRenderer class="x-md-renderer lingnet-markdown" :markdown="item.text" :enable-animate="!!item.live" />
    <div v-if="turnEnd" class="meta">{{ meta }}</div>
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
/* 悬停显示时间：给发送的消息和一轮的最终回复留一行，平时透明。 */
.msg .meta { height: 16px; margin-top: 2px; font-size: 11px; line-height: 16px; color: #a8abb2; opacity: 0; transition: opacity .15s; }
.msg:hover .meta { opacity: 1; }
.user-msg .meta { text-align: right; }
.result-line { align-self: center; font-size: 12px; color: #909399; }
.result-line.error { color: #f56c6c; }
</style>
