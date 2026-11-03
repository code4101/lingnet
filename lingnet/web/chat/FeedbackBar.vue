<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type FeedbackInput, type FeedbackRecord } from '../api'
import { useFeedback } from './feedback'

/** 消息下的评论：一条消息可以写多条，每条一段话、带一个分类标签（默认「评论」，可写任意文字）。
 *  按钮新写一条；下面逐行列出已有的，点正文就地修改，悬停出现 ✕ 删除。⌘/Ctrl+Enter 保存，改成空即删除。
 *  早先点过的赞踩、类别照旧保存在记录里，没有评论正文的显示当时的类别和说明。 */
const props = defineProps<{ mid: string; align?: 'start' | 'end' }>()
const feedback = useFeedback()!
const list = computed(() => feedback.records.value.get(props.mid) ?? [])
const starred = computed(() => feedback.starred.value.has(props.mid))
async function toggleStar() {
  try { await feedback.toggleStar(props.mid) } catch (error) { ElMessage.error(errorMessage(error)) }
}

const api = useApi()
const DEFAULT_TAG = '评论'
/** 正在编辑哪条：'new' 是新写一条，其余是反馈 id，空是没在编辑 */
const editing = ref('')
const saving = ref(false), draft = ref(''), tag = ref(DEFAULT_TAG)
/** 标签候选：用过的标签按次数从多到少，打开编辑时取一次。可以下拉选，也可以直接输入新标签。
 *  框里的字只匹配到它自己（如已填好的「前端」）或什么都没匹配到时，列出全部，免得下拉只剩一项。 */
const tagOptions = ref<string[]>([DEFAULT_TAG])
// 多个标签用逗号隔开：联想只针对最后一段，选中后接在前面已输入的标签后面
function suggestTags(query: string, done: (items: { value: string }[]) => void) {
  const cut = Math.max(query.lastIndexOf(','), query.lastIndexOf('，'), query.lastIndexOf('、'))
  const prefix = cut >= 0 ? query.slice(0, cut + 1) : ''
  const q = query.slice(cut + 1).trim()
  const used = new Set(prefix.split(/[,，、]/).map(t => t.trim()).filter(Boolean))
  const pool = tagOptions.value.filter(t => !used.has(t))
  const hits = pool.filter(t => !q || t.includes(q))
  done((hits.length > 1 || (hits.length === 1 && hits[0] !== q) ? hits : pool).map(t => ({ value: prefix + t })))
}
const labels = computed(() => new Map(feedback.categories.value.map(c => [c.key, c.label])))
/** 一条反馈收起时的一行字：评论正文；没有正文的旧记录显示当时的类别和说明。 */
const lineOf = (r: FeedbackRecord) => r.remark || [...r.categories.map(k => labels.value.get(k) ?? k), r.comment].filter(Boolean).join(' · ')

function open(r?: FeedbackRecord) {
  editing.value = r?.id ?? 'new'
  draft.value = r?.remark ?? ''
  tag.value = r?.tag || DEFAULT_TAG
  api.feedbackTags().then(found => { tagOptions.value = found }).catch(() => {})
}
function toggleNew() { if (editing.value === 'new') editing.value = ''; else open() }
async function save() {
  const r = list.value.find(item => item.id === editing.value)
  if (!r && !draft.value.trim()) { editing.value = ''; return }
  const input: FeedbackInput = { rating: r?.rating ?? '', categories: [...(r?.categories ?? [])], comment: r?.comment ?? '',
    expected: r?.expected ?? '', remark: draft.value, tag: tag.value.trim() || DEFAULT_TAG }
  saving.value = true
  try { await feedback.save(props.mid, input, r?.id) } catch (error) { ElMessage.error(errorMessage(error)); return } finally { saving.value = false }
  editing.value = ''
}
async function remove(r: FeedbackRecord) {
  try { await feedback.remove(props.mid, r.id) } catch (error) { ElMessage.error(errorMessage(error)) }
}
function onKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save() }
  else if (event.key === 'Escape') editing.value = ''
}
</script>

<template>
  <div class="feedback" :class="[align === 'end' ? 'end' : 'start', { rated: list.length > 0 || starred, open: !!editing }]">
    <!-- 图标一行：时间等附注（插槽）贴着图标，靠外侧；评论内容另起行，不会把时间推开 -->
    <div class="bar">
      <slot v-if="align === 'end'" />
      <button class="icon" :class="{ on: editing === 'new' || list.length > 0 }" title="写一条评论" @click="toggleNew">
        <svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>
      </button>
      <button class="icon star" :class="{ on: starred }" :title="starred ? '取消收藏' : '收藏'" @click="toggleStar">
        <svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z" /></svg>
      </button>
      <slot v-if="align !== 'end'" />
    </div>
    <template v-for="r in list" :key="r.id">
      <div v-if="editing !== r.id && lineOf(r)" class="line">
        <span class="summary" :title="lineOf(r)" @click="open(r)"><span v-if="r.remark" class="tag">{{ r.tag || DEFAULT_TAG }}</span>{{ lineOf(r) }}</span>
        <button class="del" title="删除这条评论" @click="remove(r)">✕</button>
      </div>
    </template>
    <div v-if="editing" class="remark">
      <div class="tag-input"><el-autocomplete
        v-model="tag" size="small" :fetch-suggestions="suggestTags" :trigger-on-focus="true"
        placeholder="标签" maxlength="40" title="分类标签：下拉选用过的（按次数排），也可以直接输入新的；多个标签用逗号隔开" @keydown.esc="editing = ''"
      ><template #suffix><span class="caret">⌄</span></template></el-autocomplete></div>
      <el-input
        v-model="draft" type="textarea" :autosize="{ minRows: 3, maxRows: 14 }" placeholder="评论（⌘/Ctrl+Enter 保存）"
        maxlength="10000" @keydown="onKey"
      />
      <div class="remark-ops">
        <el-button size="small" text @click="editing = ''">收起</el-button>
        <el-button size="small" type="primary" :loading="saving" @click="save">保存</el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.feedback { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.feedback.end { align-items: flex-end; }
.bar { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; }
.icon { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: #a8abb2; cursor: pointer; }
.icon:hover { background: #f0f2f5; color: #606266; }
.icon svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
.icon.on { color: #409eff; }
.icon.star.on { color: #e6a23c; }
.icon.star.on svg { fill: currentColor; }
.remark { display: flex; flex-direction: column; gap: 6px; width: 560px; max-width: 100%; }
.remark-ops { display: flex; justify-content: flex-end; }
.tag-input { width: 140px; }
.tag { margin-right: 6px; color: #a8abb2; font-size: 11px; }
.tag::after { content: '·'; margin-left: 6px; }
.line { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; }
.del { flex: none; visibility: hidden; padding: 0 4px; border: 0; background: none; color: #c0c4cc; font-size: 11px; cursor: pointer; }
.line:hover .del { visibility: visible; }
.del:hover { color: #f56c6c; }
.summary { min-width: 0; margin-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #a8abb2; cursor: pointer; }
.summary:hover { color: #606266; }
.caret { color: #a8abb2; font-size: 12px; line-height: 1; pointer-events: none; }
</style>
