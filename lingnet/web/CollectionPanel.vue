<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import {
  errorMessage, useApi, type CollectionCounts, type CollectionFilters, type CollectionItem, type FeedbackInput, type FeedbackRecord,
} from './api'
import { useCategories } from './chat/feedback'
import FeedbackEditor from './chat/FeedbackEditor.vue'
import { formatStamp } from './chat/time'

/** 评论收藏：消息下写的评论和收藏的消息，按时间倒序；左栏分收藏、评论（下列评论标签），手机上换成顶上的下拉，顶上还可按 AI、消息方搜索。
 *  点原文展开这一轮的上下文，「打开会话」回到原会话。早先点赞点踩时选的类别有记录才列出。 */
const api = useApi()
const { categories, reload: reloadCategories } = useCategories()

const filters = ref<CollectionFilters>({ kind: 'comment' })
const counts = ref<CollectionCounts>({ favorite: 0, comment: 0, tags: [] })
const items = ref<CollectionItem[]>([])
const total = ref(0), loading = ref(false)
const expanded = ref(new Set<string>())
const editing = ref(''), draft = ref<FeedbackInput>({ rating: '', categories: [], comment: '', expected: '', remark: '' })
const saving = ref(false)

const AI_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const labels = computed(() => new Map(categories.value.map(c => [c.key, c.label])))
const usedCategories = computed(() => categories.value.filter(c => c.count))

/** 左栏当前选中项：favorite，comment，tag:<标签>，cat:<类别 key> */
const side = computed(() => filters.value.tag ? `tag:${filters.value.tag}` : filters.value.category ? `cat:${filters.value.category}` : filters.value.kind || 'comment')
function pick(key: string) {
  const [kind, value = ''] = key.split(/:(.*)/s)
  filters.value = { ...filters.value, kind: kind === 'tag' || kind === 'cat' ? 'comment' : kind as CollectionFilters['kind'],
    tag: kind === 'tag' ? value : '', category: kind === 'cat' ? value : '' }
}

/** 左栏双击标签或类别就地改名：renaming 是 tag:<标签> / cat:<key>。改标签会改掉所有评论里的这个标签，改成已有标签即合并。 */
const renaming = ref(''), renameText = ref('')
const renameInput = ref<HTMLInputElement[]>()
async function startRename(key: string, label: string) {
  renaming.value = key
  renameText.value = label
  await nextTick()
  renameInput.value?.[0]?.select()
}
async function finishRename() {
  const key = renaming.value, name = renameText.value.trim()
  if (!key) return
  renaming.value = ''
  const [kind, value = ''] = key.split(/:(.*)/s)
  try {
    if (kind === 'tag') {
      if (!name || name === value) return
      await api.renameFeedbackTag(value, name)
      if (filters.value.tag === value) filters.value = { ...filters.value, tag: name.split(/[,，、]/)[0].trim() }
      else void load()
    } else {
      const category = categories.value.find(c => c.key === value)
      if (!name || !category || name === category.label) return
      await api.updateFeedbackCategory(value, { label: name })
      await reloadCategories()
      void load()
    }
    void loadCounts()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function load(more = false) {
  loading.value = true
  try {
    const page = await api.collection(filters.value, 100, more ? items.value.length : 0)
    items.value = more ? [...items.value, ...page.items] : page.items
    total.value = page.total
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { loading.value = false }
}
const loadCounts = () => api.collectionCounts().then(c => { counts.value = c }).catch(() => undefined)
let timer: ReturnType<typeof setTimeout> | undefined
watch(filters, () => { clearTimeout(timer); timer = setTimeout(() => void load(), 250) }, { deep: true })
onMounted(() => { void load(); void loadCounts(); void reloadCategories().catch(() => undefined) })

function toggle(id: string) {
  const next = new Set(expanded.value)
  if (!next.delete(id)) next.add(id)
  expanded.value = next
}
const sessionHref = (item: CollectionItem) => `#sessions/${item.ai}/${encodeURIComponent(item.session_id)}`

function edit(item: FeedbackRecord) {
  editing.value = item.id
  draft.value = { rating: item.rating, categories: [...item.categories], comment: item.comment, expected: item.expected, remark: item.remark ?? '', tag: item.tag }
}
async function save(item: FeedbackRecord) {
  saving.value = true
  try {
    const saved = await api.saveFeedback(item.ai, item.session_id, item.message_id, draft.value, item.id)
    items.value = saved ? items.value.map(i => i.id === item.id ? { ...saved, kind: 'comment' as const } : i) : items.value.filter(i => i.id !== item.id)
    editing.value = ''
    void loadCounts()
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}
async function remove(item: CollectionItem) {
  const favorite = item.kind === 'favorite'
  try { await ElMessageBox.confirm(favorite ? '取消收藏这一问一答？' : '删除这条评论？', favorite ? '取消收藏' : '删除', { type: 'warning' }) } catch { return }
  try {
    if (favorite) await api.unstar(item.ai, item.session_id, item.message_id)
    else await api.deleteFeedback(item.id)
    items.value = items.value.filter(i => i.id !== item.id)
    total.value -= 1
    void loadCounts()
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function exportAll() {
  const { ai, role, tag, category, q } = filters.value
  try { await api.exportFeedback({ ai, role, tag, category, q }) } catch (error) { ElMessage.error(errorMessage(error)) }
}
</script>

<template>
  <div class="collection-panel">
    <aside class="side">
      <button class="cat" :class="{ active: side === 'favorite' }" @click="pick('favorite')">
        <span class="cat-label">收藏</span><span class="count">{{ counts.favorite || '' }}</span>
      </button>
      <button class="cat" :class="{ active: side === 'comment' }" @click="pick('comment')">
        <span class="cat-label">评论</span><span class="count">{{ counts.comment || '' }}</span>
      </button>
      <template v-for="t in counts.tags" :key="t.tag">
        <input v-if="renaming === `tag:${t.tag}`" ref="renameInput" v-model="renameText" class="cat sub rename" maxlength="40"
               @keydown.enter.prevent="(e: KeyboardEvent) => !e.isComposing && finishRename()" @keydown.esc="renaming = ''" @blur="finishRename" />
        <button v-else class="cat sub" :class="{ active: side === `tag:${t.tag}` }" title="双击改名，改成已有标签即合并"
                @click="pick(`tag:${t.tag}`)" @dblclick="startRename(`tag:${t.tag}`, t.tag)"
        ><span class="cat-label">{{ t.tag }}</span><span class="count">{{ t.count }}</span></button>
      </template>
      <template v-for="c in usedCategories" :key="c.key">
        <input v-if="renaming === `cat:${c.key}`" ref="renameInput" v-model="renameText" class="cat sub rename" maxlength="40"
               @keydown.enter.prevent="(e: KeyboardEvent) => !e.isComposing && finishRename()" @keydown.esc="renaming = ''" @blur="finishRename" />
        <button v-else class="cat sub" :class="{ active: side === `cat:${c.key}` }" :title="[c.description, '双击改名'].filter(Boolean).join('\n')"
                @click="pick(`cat:${c.key}`)" @dblclick="startRename(`cat:${c.key}`, c.label)"
        ><span class="cat-label">{{ c.label }}</span><span class="count">{{ c.count }}</span></button>
      </template>
    </aside>

    <section class="main">
      <div class="filters">
        <el-select :model-value="side" size="small" class="pick side-pick" @update:model-value="pick">
          <el-option value="favorite" label="收藏" /><el-option value="comment" label="评论" />
          <el-option v-for="t in counts.tags" :key="t.tag" :value="`tag:${t.tag}`" :label="`　${t.tag}`" />
          <el-option v-for="c in usedCategories" :key="c.key" :value="`cat:${c.key}`" :label="`　${c.label}`" />
        </el-select>
        <el-input v-model="filters.q" size="small" class="search" placeholder="搜索评论和消息原文" clearable />
        <el-select v-model="filters.ai" size="small" class="pick" placeholder="全部 AI" clearable>
          <el-option value="claude-code" label="Claude Code" /><el-option value="codex" label="Codex" />
        </el-select>
        <el-select v-model="filters.role" size="small" class="pick" placeholder="全部消息" clearable>
          <el-option value="assistant" label="AI 回答" /><el-option value="user" label="我的消息" />
        </el-select>
        <span class="total">{{ total }} 条</span>
        <el-button v-if="filters.kind !== 'favorite'" size="small" title="导出筛出的评论，每行一条" @click="exportAll">导出评论 JSONL</el-button>
      </div>

      <div v-loading="loading" class="list">
        <article v-for="item in items" :key="item.id" class="card">
          <header>
            <span v-if="item.kind === 'favorite'" class="kind fav">★ 收藏</span>
            <template v-else>
              <span v-if="item.rating" class="rating">{{ item.rating === 'down' ? '👎' : '👍' }}</span>
              <span v-if="item.remark" class="kind">{{ item.tag || '评论' }}</span>
              <span v-for="key in item.categories" :key="key" class="cat-tag">{{ labels.get(key) ?? key }}</span>
            </template>
            <span class="source">{{ AI_LABELS[item.ai] ?? item.ai }}<template v-if="item.kind === 'comment'"> · {{ item.role === 'user' ? '我的消息' : 'AI 回答' }}</template> · {{ formatStamp(item.updated_at * 1000) }}</span>
            <span class="ops">
              <a class="open" :href="sessionHref(item)">打开会话</a>
              <el-button v-if="item.kind === 'comment'" link size="small" @click="edit(item)">修改</el-button>
              <el-button link size="small" type="danger" @click="remove(item)">{{ item.kind === 'favorite' ? '取消收藏' : '删除' }}</el-button>
            </span>
          </header>
          <template v-if="item.kind === 'comment'">
            <FeedbackEditor v-if="editing === item.id" v-model="draft" :remark="!!item.remark" :saving="saving" @save="save(item)" @close="editing = ''" />
            <template v-else>
              <p v-if="item.remark" class="comment">{{ item.remark }}</p>
              <p v-if="item.comment" class="comment">{{ item.comment }}</p>
              <p v-if="item.expected" class="expected">应该：{{ item.expected }}</p>
            </template>
          </template>
          <button class="evidence" :class="{ open: expanded.has(item.id), fav: item.kind === 'favorite' }" @click="toggle(item.id)">
            <span class="quote">{{ item.snapshot.prompt ? `问：${item.snapshot.prompt}` : item.snapshot.text }}</span>
          </button>
          <div v-if="expanded.has(item.id) && item.kind === 'favorite'" class="context">
            <div><b>提问</b><pre>{{ item.snapshot.prompt || item.snapshot.text }}</pre></div>
            <div v-if="item.snapshot.answer || item.role === 'assistant'"><b>回答</b><pre>{{ item.snapshot.answer || item.snapshot.text }}</pre></div>
            <p class="ids">{{ item.snapshot.cwd }} · 会话 {{ item.session_id }}</p>
          </div>
          <div v-else-if="expanded.has(item.id)" class="context">
            <div v-if="item.snapshot.prompt && item.role === 'assistant'"><b>这一轮的提问</b><pre>{{ item.snapshot.prompt }}</pre></div>
            <div><b>{{ item.role === 'user' ? '我的消息' : '被评论的回答' }}</b><pre>{{ item.snapshot.text }}</pre></div>
            <div v-if="item.snapshot.answer && item.snapshot.answer !== item.snapshot.text"><b>这一轮的最终回答</b><pre>{{ item.snapshot.answer }}</pre></div>
            <p class="ids">{{ item.snapshot.cwd }} · 会话 {{ item.session_id }} · 消息 {{ item.message_id }}<template v-if="item.snapshot.tools?.length"> · 用到 {{ item.snapshot.tools.join('、') }}</template></p>
          </div>
        </article>
        <p v-if="!items.length && !loading" class="empty">{{ filters.q ? '没有搜到。' : '还没有。悬停会话里的消息，点 ☆ 收藏、点气泡写评论。' }}</p>
        <el-button v-if="items.length < total" link size="small" class="more" :loading="loading" @click="load(true)">加载更多</el-button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.collection-panel { flex: 1; min-height: 0; display: flex; background: #fff; }
.side { width: 180px; flex: none; display: flex; flex-direction: column; gap: 1px; padding: 12px 8px; border-right: 1px solid #e4e7ed; background: #fafbfc; overflow-y: auto; }
.cat { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 8px; border: 0; border-radius: 5px; background: transparent; font: inherit; font-size: 12px; line-height: 18px; color: #303133; cursor: pointer; text-align: left; }
.cat.sub { padding-left: 20px; color: #606266; }
.cat:hover { background: #f0f2f5; }
.cat.active { background: #e6f0fc; }
.cat.rename { box-sizing: border-box; border: 1px solid #409eff; background: #fff; outline: none; cursor: text; }
.cat-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.count { flex: none; color: #909399; font-variant-numeric: tabular-nums; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid #ebeef5; }
.pick { width: 120px; }
.search { width: 240px; }
.total { color: #909399; font-size: 12px; }
.list { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px; display: flex; flex-direction: column; gap: 10px; max-width: 920px; }
.card { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid #ebeef5; border-radius: 8px; }
.card header { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.rating { font-size: 14px; }
.kind { padding: 0 5px; border-radius: 3px; background: #ecf5ff; color: #409eff; font-size: 11px; line-height: 16px; }
.kind.fav { background: #fdf6ec; color: #e6a23c; }
.cat-tag { padding: 0 8px; border-radius: 10px; background: #fef0f0; color: #f56c6c; line-height: 20px; }
.source { color: #909399; }
.ops { margin-left: auto; display: flex; align-items: center; gap: 10px; }
.ops .el-button + .el-button { margin-left: 0; }
.open { color: #409eff; font-size: 12px; text-decoration: none; }
.open:hover { text-decoration: underline; }
.comment, .expected { margin: 0; font-size: 13px; line-height: 1.6; color: #303133; white-space: pre-wrap; }
.expected { color: #606266; }
.evidence { display: block; width: 100%; padding: 0; border: 0; background: none; font: inherit; text-align: left; cursor: pointer; }
.quote { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: #909399; }
.evidence.fav .quote { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; white-space: pre-wrap; font-size: 13px; line-height: 1.6; color: #303133; }
.evidence:hover .quote { color: #606266; }
.context { display: flex; flex-direction: column; gap: 8px; font-size: 12px; color: #606266; }
.context pre { margin: 2px 0 0; max-height: 280px; overflow: auto; padding: 6px 8px; border-radius: 6px; background: #f7f8fa; white-space: pre-wrap; word-break: break-word; font: inherit; color: #303133; }
.ids { margin: 0; color: #a8abb2; word-break: break-all; }
.empty { color: #909399; font-size: 13px; }
.more { align-self: flex-start; }
.side-pick { display: none; }
@media (max-width: 768px) { .side { display: none; } .side-pick { display: inline-block; width: 96px; } }
</style>
