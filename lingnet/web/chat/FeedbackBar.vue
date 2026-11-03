<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, type FeedbackInput } from '../api'
import { useFeedback } from './feedback'

/** 消息下的点评：一个按钮，点开一个文本框写一段话，不分好坏（先只存原文，以后再定怎么归类）。
 *  ⌘/Ctrl+Enter 保存，清空保存即删除。早先点过的赞踩、类别照旧保存在记录里，这里不再单独操作。 */
const props = defineProps<{ mid: string; align?: 'start' | 'end' }>()
const feedback = useFeedback()!
const record = computed(() => feedback.records.value.get(props.mid))

const saving = ref(false), open = ref(false), draft = ref('')
const labels = computed(() => new Map(feedback.categories.value.map(c => [c.key, c.label])))
/** 收起时显示一行摘要：点评，没有点评的旧记录显示当时的类别和说明。 */
const summary = computed(() => {
  const r = record.value
  if (!r) return ''
  return r.remark || [...r.categories.map(k => labels.value.get(k) ?? k), r.comment].filter(Boolean).join(' · ')
})

function toggle() {
  if (!open.value) draft.value = record.value?.remark ?? ''
  open.value = !open.value
}
async function save() {
  const r = record.value
  const input: FeedbackInput = { rating: r?.rating ?? '', categories: [...(r?.categories ?? [])], comment: r?.comment ?? '',
    expected: r?.expected ?? '', remark: draft.value }
  saving.value = true
  try { await feedback.save(props.mid, input) } catch (error) { ElMessage.error(errorMessage(error)); return } finally { saving.value = false }
  open.value = false
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save() }
  else if (event.key === 'Escape') open.value = false
}
</script>

<template>
  <div class="feedback" :class="[align === 'end' ? 'end' : 'start', { rated: !!summary, open }]">
    <div class="bar">
      <button class="icon" :class="{ on: open || !!summary }" title="点评" @click="toggle">
        <svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>
      </button>
      <span v-if="summary && !open" class="summary" :title="summary" @click="toggle">{{ summary }}</span>
    </div>
    <div v-if="open" class="remark">
      <el-input
        v-model="draft" type="textarea" :autosize="{ minRows: 3, maxRows: 14 }" placeholder="点评（⌘/Ctrl+Enter 保存）"
        maxlength="10000" @keydown="onKey"
      />
      <div class="remark-ops">
        <el-button size="small" text @click="open = false">收起</el-button>
        <el-button size="small" type="primary" :loading="saving" @click="save">保存</el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.feedback { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.feedback.end { align-items: flex-end; }
.bar { display: flex; align-items: center; gap: 2px; min-width: 0; max-width: 100%; }
.icon { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: #a8abb2; cursor: pointer; }
.icon:hover { background: #f0f2f5; color: #606266; }
.icon svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
.icon.on { color: #409eff; }
.remark { display: flex; flex-direction: column; gap: 6px; width: 560px; max-width: 100%; }
.remark-ops { display: flex; justify-content: flex-end; }
.summary { min-width: 0; margin-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #909399; cursor: pointer; }
</style>
