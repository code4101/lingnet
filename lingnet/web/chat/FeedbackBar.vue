<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type FeedbackInput } from '../api'
import { useFeedback } from './feedback'

/** 消息下的评论：一个按钮，点开写一段话，不分好坏；带一个分类标签，默认「评论」，可改成任意文字。
 *  ⌘/Ctrl+Enter 保存，清空保存即删除。早先点过的赞踩、类别照旧保存在记录里，这里不再单独操作。 */
const props = defineProps<{ mid: string; align?: 'start' | 'end' }>()
const feedback = useFeedback()!
const record = computed(() => feedback.records.value.get(props.mid))

const api = useApi()
const DEFAULT_TAG = '评论'
const saving = ref(false), open = ref(false), draft = ref(''), tag = ref(DEFAULT_TAG)
/** 标签候选：用过的标签按次数排，打开时取一次。 */
const tagOptions = ref<string[]>([DEFAULT_TAG])
function suggestTags(query: string, done: (items: { value: string }[]) => void) {
  const q = query.trim()
  done(tagOptions.value.filter(t => !q || t.includes(q)).map(value => ({ value })))
}
const labels = computed(() => new Map(feedback.categories.value.map(c => [c.key, c.label])))
/** 收起时显示一行摘要：评论，没有评论的旧记录显示当时的类别和说明。 */
const summary = computed(() => {
  const r = record.value
  if (!r) return ''
  return r.remark || [...r.categories.map(k => labels.value.get(k) ?? k), r.comment].filter(Boolean).join(' · ')
})

function toggle() {
  if (!open.value) {
    draft.value = record.value?.remark ?? ''
    tag.value = record.value?.tag || DEFAULT_TAG
    api.feedbackTags().then(list => { tagOptions.value = list }).catch(() => {})
  }
  open.value = !open.value
}
async function save() {
  const r = record.value
  const input: FeedbackInput = { rating: r?.rating ?? '', categories: [...(r?.categories ?? [])], comment: r?.comment ?? '',
    expected: r?.expected ?? '', remark: draft.value, tag: tag.value.trim() || DEFAULT_TAG }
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
      <button class="icon" :class="{ on: open || !!summary }" title="评论" @click="toggle">
        <svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>
      </button>
      <span v-if="summary && !open" class="summary" :title="summary" @click="toggle"><span v-if="record?.remark" class="tag">{{ record.tag || DEFAULT_TAG }}</span>{{ summary }}</span>
    </div>
    <div v-if="open" class="remark">
      <div class="tag-input"><el-autocomplete
        v-model="tag" size="small" :fetch-suggestions="suggestTags" :trigger-on-focus="true"
        placeholder="标签" maxlength="40" title="分类标签：默认「评论」，可改成任意文字" @keydown.esc="open = false"
      /></div>
      <el-input
        v-model="draft" type="textarea" :autosize="{ minRows: 3, maxRows: 14 }" placeholder="评论（⌘/Ctrl+Enter 保存）"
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
.tag-input { width: 140px; }
.tag { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 3px; background: #ecf5ff; color: #409eff; font-size: 11px; line-height: 16px; }
.summary { min-width: 0; margin-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #909399; cursor: pointer; }
</style>
