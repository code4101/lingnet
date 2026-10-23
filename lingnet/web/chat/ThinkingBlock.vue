<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { formatDuration } from './time'

/** 思考过程：一行灰字标题（思考中计时 / 已思考用时），思考时展开逐字显示，结束后自动收起，点击展开。 */
const props = defineProps<{ text: string; live?: boolean; durationMs?: number; startedAt?: number }>()

const open = ref(!!props.live)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined

function tick(live: boolean | undefined) {
  clearInterval(timer)
  timer = live ? setInterval(() => { now.value = Date.now() }, 1000) : undefined
}
tick(props.live)
watch(() => props.live, (live, was) => {
  tick(live)
  if (was && !live) open.value = false
})
onBeforeUnmount(() => clearInterval(timer))

const label = computed(() => {
  if (props.live) return props.startedAt ? `思考中 ${formatDuration(now.value - props.startedAt)}` : '思考中'
  return props.durationMs !== undefined ? `已思考 ${formatDuration(props.durationMs)}` : '已思考'
})
</script>

<template>
  <div class="thinking-block">
    <button class="head" :class="{ live }" @click="open = !open">
      <span>{{ label }}</span><span class="chevron">{{ open ? '▾' : '▸' }}</span>
    </button>
    <div v-if="open" class="body">{{ text }}</div>
  </div>
</template>

<style scoped>
.thinking-block { min-width: 0; }
.head { display: inline-flex; align-items: center; gap: 4px; padding: 2px 0; border: 0; background: none; color: #909399; font: inherit; font-size: 13px; cursor: pointer; }
.head:hover { color: #606266; }
.head.live span:first-child { animation: breathe 1.4s ease-in-out infinite; }
.chevron { font-size: 11px; }
.body { margin-top: 4px; padding: 2px 0 2px 12px; border-left: 2px solid #ebeef5; color: #909399; font-size: 13px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
@keyframes breathe { 50% { opacity: .45 } }
</style>
