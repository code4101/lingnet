<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import { errorMessage, useApi, type CodeSyncView } from './api'
import { formatStamp } from './chat/time'

/** 菜单末尾的「同步」：点一下让本机灵网代码与 GitHub 一致且最新（提交、合并、推送、生效都自动做）。 */
const api = useApi()
const view = ref<CodeSyncView | null>(null)
let timer = 0
let wasRunning = false

async function load(refresh = false) {
  try {
    const next = await api.codeSync(refresh)
    if (wasRunning && !next.running && next.last) report(next.last)
    wasRunning = !!next.running
    view.value = next
  } catch { /* 服务重启中，下次再取 */ }
  schedule()
}
function schedule() {
  clearTimeout(timer)
  timer = window.setTimeout(load, view.value?.running ? 2000 : 60000)
}
function report(last: NonNullable<CodeSyncView['last']>) {
  if (last.ok) ElMessage.success([...(last.notes || []), last.effect].filter(Boolean).join('，'))
  else ElMessage.error({ message: `同步没完成（${last.step}）：${last.error}`, duration: 8000 })
}
async function start() {
  if (view.value?.running) return
  try {
    view.value = await api.startCodeSync()
    wasRunning = true
  } catch (error) { ElMessage.error(errorMessage(error)) }
  schedule()
}
onMounted(() => load())
onBeforeUnmount(() => clearTimeout(timer))

const v = computed(() => view.value)
/** 按钮上只放提交数：↑ 待上传（工作区有改动算一个提交）、↓ 待拉取；都没有就是「已同步」。 */
const up = computed(() => (v.value?.ahead || 0) + (v.value?.changed ? 1 : 0))
const label = computed(() => {
  const s = v.value
  if (!s) return '同步'
  if (s.running) return s.step || '同步中'
  const parts = [up.value ? `↑${up.value}` : '', s.behind ? `↓${s.behind}` : ''].filter(Boolean)
  return parts.length ? parts.join(' ') : '已同步'
})
const tone = computed(() => {
  const s = v.value
  if (!s || s.running) return ''
  if (s.last && !s.last.ok) return 'bad'
  if (s.fetch_error || s.error) return 'warn'
  return up.value || s.behind ? 'todo' : 'ok'
})
const tip = computed(() => {
  const s = v.value
  if (!s) return '与 GitHub 同步灵网代码'
  const lines = ['点一下：提交本机改动、合入 GitHub 的更新、推回 GitHub，并让新代码生效']
  if (up.value) lines.push(`↑${up.value}：本机有 ${up.value} 个提交待上传${s.changed ? '（含工作区改动，同步时自动提交）' : ''}`)
  if (s.behind) lines.push(`↓${s.behind}：GitHub 有 ${s.behind} 个新提交待拉取`)
  if (s.fetch_error) lines.push(s.fetch_error)
  if (s.error) lines.push(s.error)
  if (s.fetched_at) lines.push(`上次查看 GitHub：${formatStamp(s.fetched_at * 1000)}`)
  if (s.last) lines.push(`上次同步：${formatStamp(s.last.at * 1000)} ${s.last.ok ? [...(s.last.notes || []), s.last.effect].filter(Boolean).join('，') : `失败（${s.last.step}）${s.last.error}`}`)
  return lines.join('\n')
})
</script>

<template>
  <button v-if="!v || v.available" class="sync" :class="tone" :title="tip" :disabled="v?.running" @click="start">
    <svg class="icon" :class="{ spinning: v?.running }" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 0 1-9.7 3.5M2.5 8a5.5 5.5 0 0 1 9.7-3.5" /><path d="M12.5 1.8v2.9H9.6M3.5 14.2v-2.9h2.9" /></svg>{{ label }}
  </button>
</template>

<style scoped>
.sync { flex: none; display: flex; align-items: center; gap: 4px; padding: 5px 12px; border: 0; border-radius: 6px; background: none; color: #909399; font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer; font-variant-numeric: tabular-nums; }
.sync:hover:not(:disabled) { background: #f0f2f5; color: #303133; }
.sync:disabled { cursor: default; color: #409eff; }
.sync.todo { color: #409eff; }
.sync.warn { color: #e6a23c; }
.sync.bad { color: #f56c6c; }
.icon { width: 14px; height: 14px; flex: none; }
.spinning { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
