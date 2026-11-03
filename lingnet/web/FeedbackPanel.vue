<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { errorMessage, useApi, type FeedbackCategory, type FeedbackFilters, type FeedbackInput, type FeedbackRecord } from './api'
import { useCategories } from './chat/feedback'
import FeedbackEditor from './chat/FeedbackEditor.vue'
import { formatStamp } from './chat/time'

/** 人工反馈：在消息下写的评论（带分类标签）和早先的点赞点踩、类别，按标签、评价、AI 检索，导出 JSONL；类别可改名、停用。 */
const api = useApi()
const { categories, reload: reloadCategories } = useCategories()

const filters = ref<FeedbackFilters>({ rating: '' })
/** 用过的评论标签，按次数排 */
const tags = ref<string[]>([])
const items = ref<FeedbackRecord[]>([])
const total = ref(0), loading = ref(false)
const expanded = ref(new Set<string>())
const editing = ref<string>(''), draft = ref<FeedbackInput>({ rating: '', categories: [], comment: '', expected: '', remark: '' })
const saving = ref(false)

const AI_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const labels = computed(() => new Map(categories.value.map(c => [c.key, c.label])))
const usedCategories = computed(() => categories.value.filter(c => c.count || !c.archived))

async function load(more = false) {
  loading.value = true
  try {
    const page = await api.feedbackList(filters.value, 100, more ? items.value.length : 0)
    items.value = more ? [...items.value, ...page.items] : page.items
    total.value = page.total
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { loading.value = false }
}
let timer: ReturnType<typeof setTimeout> | undefined
watch(filters, () => { clearTimeout(timer); timer = setTimeout(() => void load(), 250) }, { deep: true })
onMounted(() => {
  void load(); void reloadCategories().catch(() => undefined)
  api.feedbackTags().then(list => { tags.value = list }).catch(() => undefined)
})

function toggle(id: string) {
  const next = new Set(expanded.value)
  if (!next.delete(id)) next.add(id)
  expanded.value = next
}

function edit(item: FeedbackRecord) {
  editing.value = item.id
  draft.value = { rating: item.rating, categories: [...item.categories], comment: item.comment, expected: item.expected, remark: item.remark ?? '', tag: item.tag }
}
async function save(item: FeedbackRecord) {
  saving.value = true
  try {
    const saved = await api.saveFeedback(item.ai, item.session_id, item.message_id, draft.value, item.id)
    items.value = saved ? items.value.map(i => i.id === item.id ? saved : i) : items.value.filter(i => i.id !== item.id)
    editing.value = ''
    void reloadCategories()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}
async function remove(item: FeedbackRecord) {
  try { await ElMessageBox.confirm('删除这条反馈？', '删除', { type: 'warning' }) } catch { return }
  try {
    await api.deleteFeedback(item.id)
    items.value = items.value.filter(i => i.id !== item.id)
    total.value -= 1
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function exportAll() {
  try { await api.exportFeedback(filters.value) } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function renameCategory(c: FeedbackCategory) {
  let label: string
  try {
    ({ value: label } = await ElMessageBox.prompt('类别名', '改名', { inputValue: c.label }) as { value: string })
  } catch { return }
  try { await api.updateFeedbackCategory(c.key, { label }); await reloadCategories() } catch (error) { ElMessage.error(errorMessage(error)) }
}
async function archiveCategory(c: FeedbackCategory) {
  try { await api.updateFeedbackCategory(c.key, { archived: !c.archived }); await reloadCategories() } catch (error) { ElMessage.error(errorMessage(error)) }
}
</script>

<template>
  <div class="feedback-panel">
    <aside class="categories">
      <button class="cat" :class="{ active: !filters.category }" @click="filters.category = ''">全部类别</button>
      <el-dropdown
        v-for="c in usedCategories" :key="c.key" trigger="contextmenu" class="cat-menu"
        @command="(cmd: string) => cmd === 'rename' ? renameCategory(c) : archiveCategory(c)"
      >
        <button
          class="cat" :class="{ active: filters.category === c.key, archived: c.archived }" :title="`${c.description}\n右键改名或停用`"
          @click="filters.category = filters.category === c.key ? '' : c.key"
        >
          <span class="cat-label">{{ c.label }}</span><span class="count">{{ c.count || '' }}</span>
        </button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="rename">改名</el-dropdown-item>
            <el-dropdown-item command="archive">{{ c.archived ? '重新启用' : '停用' }}</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </aside>

    <section class="main">
      <div class="filters">
        <el-select v-model="filters.rating" size="small" class="pick" placeholder="全部评价">
          <el-option value="down" label="点踩" /><el-option value="up" label="点赞" /><el-option value="" label="全部评价" />
        </el-select>
        <el-select v-model="filters.ai" size="small" class="pick" placeholder="全部 AI" clearable>
          <el-option value="claude-code" label="Claude Code" /><el-option value="codex" label="Codex" />
        </el-select>
        <el-select v-model="filters.role" size="small" class="pick" placeholder="全部消息" clearable>
          <el-option value="assistant" label="AI 回答" /><el-option value="user" label="我的消息" />
        </el-select>
        <el-select v-model="filters.tag" size="small" class="pick" placeholder="全部标签" clearable>
          <el-option v-for="t in tags" :key="t" :value="t" :label="t" />
        </el-select>
        <el-input v-model="filters.q" size="small" class="search" placeholder="搜索评论、期望、原文" clearable />
        <span class="total">{{ total }} 条</span>
        <el-button size="small" @click="exportAll">导出 JSONL</el-button>
      </div>

      <div v-loading="loading" class="list">
        <article v-for="item in items" :key="item.id" class="card">
          <header>
            <span class="rating" :class="item.rating">{{ item.rating === 'down' ? '👎' : item.rating === 'up' ? '👍' : '💬' }}</span>
            <span v-for="key in item.categories" :key="key" class="tag">{{ labels.get(key) ?? key }}</span>
            <span class="source">{{ AI_LABELS[item.ai] ?? item.ai }} · {{ item.role === 'user' ? '我的消息' : 'AI 回答' }} · {{ formatStamp(item.updated_at * 1000) }}</span>
            <span class="ops">
              <el-button link size="small" @click="edit(item)">修改</el-button>
              <el-button link size="small" type="danger" @click="remove(item)">删除</el-button>
            </span>
          </header>
          <FeedbackEditor v-if="editing === item.id" v-model="draft" :saving="saving" @save="save(item)" @close="editing = ''" />
          <template v-else>
            <p v-if="item.comment" class="comment">{{ item.comment }}</p>
            <p v-if="item.expected" class="expected">应该：{{ item.expected }}</p>
            <p v-if="item.remark" class="comment"><span class="rtag">{{ item.tag || '评论' }}</span>{{ item.remark }}</p>
          </template>
          <button class="evidence" :class="{ open: expanded.has(item.id) }" @click="toggle(item.id)">
            <span class="quote">{{ item.snapshot.prompt ? `问：${item.snapshot.prompt}` : item.snapshot.text }}</span>
          </button>
          <div v-if="expanded.has(item.id)" class="context">
            <div v-if="item.snapshot.prompt && item.role === 'assistant'"><b>这一轮的提问</b><pre>{{ item.snapshot.prompt }}</pre></div>
            <div><b>{{ item.role === 'user' ? '我的消息' : '被评价的回答' }}</b><pre>{{ item.snapshot.text }}</pre></div>
            <div v-if="item.snapshot.answer"><b>这一轮的最终回答</b><pre>{{ item.snapshot.answer }}</pre></div>
            <div v-if="item.derived.length"><b>派生</b><pre>{{ item.derived.join('\n') }}</pre></div>
            <p class="ids">{{ item.snapshot.cwd }} · 会话 {{ item.session_id }} · 消息 {{ item.message_id }}<template v-if="item.snapshot.tools?.length"> · 用到 {{ item.snapshot.tools.join('、') }}</template></p>
          </div>
        </article>
        <p v-if="!items.length && !loading" class="empty">还没有反馈。在本机对话或终端里，悬停消息即可点赞点踩。</p>
        <el-button v-if="items.length < total" link size="small" class="more" :loading="loading" @click="load(true)">加载更多</el-button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.feedback-panel { flex: 1; min-height: 0; display: flex; background: #fff; }
.categories { width: 220px; flex: none; display: flex; flex-direction: column; gap: 1px; padding: 12px 8px; border-right: 1px solid #e4e7ed; background: #fafbfc; overflow-y: auto; }
.cat-menu { display: block; }
.cat { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 8px; border: 0; border-radius: 5px; background: transparent; font: inherit; font-size: 12px; line-height: 18px; color: #303133; cursor: pointer; text-align: left; }
.cat:hover { background: #f0f2f5; }
.cat.active { background: #e6f0fc; }
.cat.archived { color: #c0c4cc; }
.cat-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.count { flex: none; color: #909399; font-variant-numeric: tabular-nums; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid #ebeef5; }
.pick { width: 108px; }
.search { width: 220px; }
.total { color: #909399; font-size: 12px; }
.list { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; max-width: 920px; }
.card { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid #ebeef5; border-radius: 8px; }
.card header { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.rating { font-size: 14px; }
.tag { padding: 0 8px; border-radius: 10px; background: #fef0f0; color: #f56c6c; line-height: 20px; }
.rtag { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 3px; background: #ecf5ff; color: #409eff; font-size: 11px; line-height: 16px; }
.source { color: #909399; }
.ops { margin-left: auto; }
.comment, .expected { margin: 0; font-size: 13px; line-height: 1.6; color: #303133; white-space: pre-wrap; }
.expected { color: #606266; }
.evidence { display: block; width: 100%; padding: 0; border: 0; background: none; font: inherit; text-align: left; cursor: pointer; }
.quote { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #909399; }
.evidence:hover .quote { color: #606266; }
.context { display: flex; flex-direction: column; gap: 8px; font-size: 12px; color: #606266; }
.context pre { margin: 2px 0 0; max-height: 280px; overflow: auto; padding: 6px 8px; border-radius: 6px; background: #f7f8fa; white-space: pre-wrap; word-break: break-word; font: inherit; color: #303133; }
.ids { margin: 0; color: #a8abb2; word-break: break-all; }
.empty { color: #909399; font-size: 13px; }
.more { align-self: flex-start; }
@media (max-width: 768px) { .categories { display: none; } }
</style>
