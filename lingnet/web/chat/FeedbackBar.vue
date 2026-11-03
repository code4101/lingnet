<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, type FeedbackInput, type Rating } from '../api'
import { useFeedback } from './feedback'
import FeedbackEditor from './FeedbackEditor.vue'

/** 消息下的点赞 / 点踩 / 点评。点踩后就地展开类别与点评，不填也已保存；再点一次已选的评价即取消。 */
const props = defineProps<{ mid: string; align?: 'start' | 'end' }>()
const feedback = useFeedback()!
const record = computed(() => feedback.records.value.get(props.mid))
const rating = computed<Rating>(() => record.value?.rating ?? '')

const open = ref(false), saving = ref(false)
const draft = ref<FeedbackInput>({ rating: '', categories: [], comment: '', expected: '' })
const labels = computed(() => new Map(feedback.categories.value.map(c => [c.key, c.label])))
const summary = computed(() => {
  const r = record.value
  if (!r) return ''
  return [...r.categories.map(k => labels.value.get(k) ?? k), r.comment].filter(Boolean).join(' · ')
})

function current(): FeedbackInput {
  const r = record.value
  return { rating: r?.rating ?? '', categories: [...(r?.categories ?? [])], comment: r?.comment ?? '', expected: r?.expected ?? '' }
}

async function persist(input: FeedbackInput) {
  saving.value = true
  try { await feedback.save(props.mid, input) } catch (error) { ElMessage.error(errorMessage(error)); throw error } finally { saving.value = false }
}

async function rate(value: 'up' | 'down') {
  const next: Rating = rating.value === value ? '' : value
  const base = open.value ? { ...draft.value } : current()
  try { await persist({ ...base, rating: next }) } catch { return }
  draft.value = current()
  // 点踩后就地展开；取消点踩时如果没写东西就收起。
  if (next === 'down') open.value = true
  else if (!draft.value.categories.length && !draft.value.comment && !draft.value.expected) open.value = false
}

function toggleEditor() {
  if (!open.value) draft.value = current()
  open.value = !open.value
}

async function submit() {
  try { await persist({ ...draft.value }) } catch { return }
  open.value = false
}
</script>

<template>
  <div class="feedback" :class="[align === 'end' ? 'end' : 'start', { rated: !!record, open }]">
    <div class="bar">
      <button class="icon" :class="{ on: rating === 'up' }" :disabled="saving" title="好" @click="rate('up')">
        <svg viewBox="0 0 24 24"><path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h5.5a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.3 20H7" /></svg>
      </button>
      <button class="icon down" :class="{ on: rating === 'down' }" :disabled="saving" title="不好" @click="rate('down')">
        <svg viewBox="0 0 24 24"><path d="M7 13V4H4v9zM7 13l4 8a2 2 0 0 0 2-2v-4h5.5a2 2 0 0 0 2-2.3l-1.2-7A2 2 0 0 0 17.3 4H7" /></svg>
      </button>
      <button class="icon" :class="{ on: open || !!record?.comment }" title="点评" @click="toggleEditor">
        <svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>
      </button>
      <span v-if="summary && !open" class="summary" :title="summary" @click="toggleEditor">{{ summary }}</span>
    </div>
    <FeedbackEditor v-if="open" v-model="draft" :saving="saving" @save="submit" @close="open = false" />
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
.icon.down.on { color: #f56c6c; }
.summary { min-width: 0; margin-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #909399; cursor: pointer; }
</style>
