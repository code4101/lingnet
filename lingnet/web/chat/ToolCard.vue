<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import type { ToolResult } from './display'
import ToolIcon from './ToolIcon.vue'
import { toolDetail, toolSummary, toolVerb } from './toolSummary'

const props = defineProps<{
  name: string
  input: Record<string, unknown>
  result?: ToolResult
  running?: boolean
}>()

const open = ref(false)
/** 列表里只带了开头的长输出，展开时再取全文；取不到就照旧显示开头。 */
const full = ref<string>()
const loadingFull = ref(false)
watch(open, async value => {
  const more = props.result?.more
  if (!value || !more || full.value !== undefined || loadingFull.value) return
  loadingFull.value = true
  try { full.value = await more() } catch (error) { console.warn('取回完整输出失败', error) } finally { loadingFull.value = false }
})
const resultText = computed(() => full.value ?? (props.result?.truncated
  ? `${props.result.content}\n…（共 ${props.result.truncated} 字，${loadingFull.value ? '正在取回全文' : '全文没取回，只显示开头'}）`
  : props.result?.content))
const summary = computed(() => toolSummary(props.name, props.input))
const detail = computed(() => toolDetail(props.name, props.input))
const state = computed(() => props.result ? (props.result.is_error ? 'error' : 'ok') : props.running ? 'running' : 'idle')
/** 一行说明，与 Codex 一致：已运行 / 正在运行 / 运行失败。 */
const action = computed(() => {
  const verb = toolVerb(props.name)
  return state.value === 'error' ? `${verb}失败` : state.value === 'running' ? `正在${verb}` : `已${verb}`
})
</script>

<template>
  <div class="tool" :class="[state, { open }]">
    <button class="tool-head" :title="summary" @click="open = !open">
      <ToolIcon :name="name" />
      <span class="action">{{ action }}</span>
      <span class="summary">{{ summary }}</span>
      <span class="chevron">{{ open ? '▾' : '▸' }}</span>
    </button>
    <div v-if="open" class="tool-body">
      <pre>{{ detail }}</pre>
      <pre v-if="result" class="result" :class="{ error: result.is_error }">{{ resultText || '（无输出）' }}</pre>
    </div>
  </div>
</template>

<style scoped>
/* 与 Codex 一致：一行灰字，不加边框底色；点开后在浅灰圆角框里看命令和输出。 */
.tool { min-width: 0; font-size: 13px; }
.tool-head { display: flex; align-items: center; gap: 6px; max-width: 100%; padding: 2px 0; border: 0; background: none; cursor: pointer; font: inherit; color: #8a8f99; text-align: left; }
.tool-head:hover { color: #4b5058; }
.action { flex: none; }
.summary { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chevron { flex: none; font-size: 11px; opacity: 0; }
.tool-head:hover .chevron, .tool.open .chevron { opacity: 1; }
.running .action { animation: breathe 1.4s ease-in-out infinite; }
.error .action { color: #d4645f; }
.tool-body { margin: 4px 0 6px 20px; border-radius: 8px; background: #f6f7f9; overflow: hidden; }
pre { margin: 0; padding: 8px 12px; max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-all; font: 12px/1.55 ui-monospace, Menlo, monospace; color: #3c4048; }
.result { border-top: 1px solid #eceef2; color: #6b707a; }
.result.error { color: #c45656; background: #fdf3f3; }
@keyframes breathe { 50% { opacity: .45 } }
</style>
