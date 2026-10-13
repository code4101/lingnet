<script setup lang="ts">
import { computed, ref } from 'vue'

import { toolDetail, toolSummary } from './toolSummary'

const props = defineProps<{
  name: string
  input: Record<string, unknown>
  result?: { content: string; is_error: boolean }
  running?: boolean
}>()

const open = ref(false)
const summary = computed(() => toolSummary(props.name, props.input))
const detail = computed(() => toolDetail(props.name, props.input))
const state = computed(() => props.result ? (props.result.is_error ? 'error' : 'ok') : props.running ? 'running' : 'idle')
</script>

<template>
  <div class="tool" :class="state">
    <button class="tool-head" @click="open = !open">
      <span class="dot" />
      <strong>{{ name }}</strong>
      <span class="summary">{{ summary }}</span>
      <span class="chevron">{{ open ? '▾' : '▸' }}</span>
    </button>
    <div v-if="open" class="tool-body">
      <pre>{{ detail }}</pre>
      <pre v-if="result" class="result" :class="{ error: result.is_error }">{{ result.content || '（无输出）' }}</pre>
    </div>
  </div>
</template>

<style scoped>
.tool { border: 1px solid #e4e7ed; border-radius: 8px; background: #fafbfc; font-size: 13px; overflow: hidden; }
.tool-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 10px; border: 0; background: transparent; cursor: pointer; font: inherit; color: #303133; text-align: left; }
.tool-head:hover { background: #f2f4f7; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #c0c4cc; flex: none; }
.running .dot { background: #e6a23c; animation: pulse 1s infinite alternate; }
.ok .dot { background: #67c23a; }
.error .dot { background: #f56c6c; }
.summary { flex: 1; min-width: 0; color: #606266; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
.chevron { color: #909399; }
.tool-body { border-top: 1px solid #ebeef5; }
pre { margin: 0; padding: 8px 10px; max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-all; font: 12px/1.5 ui-monospace, Menlo, monospace; color: #303133; }
.result { border-top: 1px dashed #e4e7ed; background: #fff; color: #606266; }
.result.error { color: #c45656; background: #fef0f0; }
@keyframes pulse { from { opacity: .4 } to { opacity: 1 } }
</style>
