<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { MarkdownRenderer } from 'x-markdown-vue'
import 'x-markdown-vue/style'

import { errorMessage, useApi, type SkillFile, type SkillItem } from './api'

/** 技能：本机 Claude Code 与 Codex 的全部 skill。开关写各自原生配置；Markdown 可看、用户和项目的可改。 */
const api = useApi()
const SELECTED_KEY = 'lingnet:skill'
const AGENTS = [{ key: 'claude', label: 'Claude Code' }, { key: 'codex', label: 'Codex' }] as const
const SOURCE_ORDER = ['user', 'project', 'plugin', 'system']

const skills = ref<SkillItem[]>([])
const query = ref('')
const selectedId = ref(readStorage(SELECTED_KEY))
const selected = computed(() => skills.value.find(s => s.id === selectedId.value) ?? null)
const files = ref<string[]>([])
const fileName = ref('SKILL.md')
const file = ref<SkillFile | null>(null)
const editing = ref(false)
const draft = ref('')
const saving = ref(false)
const toggling = ref(new Set<string>())
/** 折起的分组；插件和系统自带的条目多，默认折起 */
const folded = ref(new Set<string>())
const narrow = ref(false)
let media: MediaQueryList | undefined
const syncNarrow = () => { narrow.value = !!media?.matches }

function readStorage(key: string) {
  try { return localStorage.getItem(key) || '' } catch { return '' }
}
function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* 隐私模式下忽略 */ }
}

const OVERRIDE_LABELS: Record<string, string> = { 'name-only': '只列名字', 'user-invocable-only': '只能手动调用' }

/** 按 Claude Code / Codex 分，再按来源分组；插件、项目按各自名字再分开。 */
const groups = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (s: SkillItem) => words.every(w => `${s.name} ${s.description} ${s.owner}`.toLowerCase().includes(w))
  return AGENTS.map(agent => {
    const map = new Map<string, { key: string; label: string; source: string; items: SkillItem[] }>()
    for (const s of skills.value.filter(s => s.agent === agent.key && match(s))) {
      const split = s.source === 'plugin' || s.source === 'project'
      const key = `${agent.key}/${s.source}/${split ? s.owner : ''}`
      const owner = s.source === 'project' ? s.owner.split(/[\\/]/).pop() : s.owner.split('@')[0]
      if (!map.has(key)) map.set(key, { key, label: split ? `${s.source_label} · ${owner}` : s.source_label, source: s.source, items: [] })
      map.get(key)!.items.push(s)
    }
    const list = [...map.values()].sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source) || a.label.localeCompare(b.label))
    return { ...agent, groups: list, count: list.reduce((n, g) => n + g.items.length, 0) }
  }).filter(agent => agent.count)
})

function isFolded(key: string, source: string) {
  // 搜索时全部展开；没手动点过的按来源给默认
  if (query.value.trim()) return false
  return folded.value.has(key) !== (source === 'plugin' || source === 'system')
}
function toggleGroup(key: string) {
  const next = new Set(folded.value)
  if (!next.delete(key)) next.add(key)
  folded.value = next
}

async function load() {
  try {
    skills.value = await api.skills()
    if (!selected.value && skills.value.length) select(skills.value[0]!.id)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

function select(id: string) {
  if (editing.value && draft.value !== file.value?.text && !window.confirm('有没保存的修改，放弃吗？')) return
  selectedId.value = id
  writeStorage(SELECTED_KEY, id)
}

watch(selectedId, async id => {
  editing.value = false
  file.value = null
  files.value = []
  if (!id) return
  try {
    files.value = await api.skillFiles(id)
    fileName.value = files.value[0] ?? 'SKILL.md'
    await openFile()
  } catch (error) { ElMessage.error(errorMessage(error)) }
})

async function openFile(name = fileName.value) {
  const id = selectedId.value
  if (editing.value && draft.value !== file.value?.text && !window.confirm('有没保存的修改，放弃吗？')) return
  editing.value = false
  fileName.value = name
  try {
    const loaded = await api.skillFile(id, name)
    if (id === selectedId.value && name === fileName.value) file.value = loaded
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

async function toggle(skill: SkillItem, enabled: boolean) {
  toggling.value = new Set(toggling.value).add(skill.id)
  try {
    const updated = await api.setSkillEnabled(skill.id, enabled)
    skills.value = skills.value.map(s => (s.id === updated.id ? updated : s))
  } catch (error) { ElMessage.error(errorMessage(error)) } finally {
    const next = new Set(toggling.value)
    next.delete(skill.id)
    toggling.value = next
  }
}

/** 开头的 --- 元信息块不进正文渲染，名字和说明已在标题处显示。 */
const body = computed(() => (file.value?.text ?? '').replace(/^---\n[\s\S]*?\n---\n?/, ''))

function startEdit() {
  if (!file.value) return
  draft.value = file.value.text
  editing.value = true
}

async function save() {
  const current = file.value
  if (!current || saving.value) return
  saving.value = true
  try {
    file.value = await api.saveSkillFile(selectedId.value, current.name, draft.value, current.mtime)
    editing.value = false
    if (current.name === 'SKILL.md') await load()  // 名字、说明可能改了
  } catch (error) { ElMessage.error(errorMessage(error)) } finally { saving.value = false }
}

function onEditorKey(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 's') {
    event.preventDefault()
    void save()
  } else if (event.key === 'Escape' && draft.value === file.value?.text) {
    editing.value = false
  }
}

function onBeforeLeave(event: BeforeUnloadEvent) {
  if (editing.value && draft.value !== file.value?.text) event.preventDefault()
}

onMounted(() => {
  media = window.matchMedia('(max-width: 768px)')
  syncNarrow()
  media.addEventListener('change', syncNarrow)
  window.addEventListener('beforeunload', onBeforeLeave)
  void load()
})
onBeforeUnmount(() => {
  media?.removeEventListener('change', syncNarrow)
  window.removeEventListener('beforeunload', onBeforeLeave)
})
</script>

<template>
  <div class="skills" :class="{ narrow }">
    <aside v-if="!narrow" class="list">
      <div class="search"><el-input v-model="query" size="small" clearable placeholder="搜索名字、说明" /></div>
      <div class="scroll">
        <section v-for="agent in groups" :key="agent.key" class="agent">
          <div class="agent-head">{{ agent.label }}<span class="count">{{ agent.count }}</span></div>
          <div v-for="group in agent.groups" :key="group.key" class="group">
            <button class="group-head" :title="group.items[0]?.owner" @click="toggleGroup(group.key)">
              <span class="chevron">{{ isFolded(group.key, group.source) ? '›' : '⌄' }}</span>
              <span class="group-label">{{ group.label }}</span><span class="count">{{ group.items.length }}</span>
            </button>
            <template v-if="!isFolded(group.key, group.source)">
              <div
                v-for="s in group.items" :key="s.id" class="row" :class="{ active: s.id === selectedId, off: !s.enabled }"
                :title="s.description" @click="select(s.id)"
              >
                <el-switch
                  :model-value="s.enabled" size="small" :loading="toggling.has(s.id)"
                  :title="s.enabled ? '已开启，点一下关掉' : '已关闭，点一下开启'" @click.stop
                  @update:model-value="(value: string | number | boolean) => toggle(s, !!value)"
                />
                <span class="row-name">{{ s.name }}</span>
                <span v-if="s.override" class="hint">{{ OVERRIDE_LABELS[s.override] || s.override }}</span>
              </div>
            </template>
          </div>
        </section>
        <p v-if="!groups.length" class="empty">{{ skills.length ? '没有匹配的 skill' : '没有找到 skill' }}</p>
      </div>
    </aside>

    <section class="detail">
      <div v-if="narrow" class="picker">
        <el-select :model-value="selectedId || undefined" filterable placeholder="选择 skill" class="picker-select" @update:model-value="(value: string) => select(value)">
          <el-option-group v-for="agent in groups" :key="agent.key" :label="agent.label">
            <el-option v-for="s in agent.groups.flatMap(g => g.items)" :key="s.id" :value="s.id" :label="s.name">
              <span :class="{ off: !s.enabled }">{{ s.name }}</span><span class="hint"> {{ s.source_label }}</span>
            </el-option>
          </el-option-group>
        </el-select>
      </div>

      <template v-if="selected">
        <header class="head">
          <div class="title-row">
            <h3 :class="{ off: !selected.enabled }">{{ selected.name }}</h3>
            <span class="tag">{{ selected.agent === 'claude' ? 'Claude Code' : 'Codex' }} · {{ selected.source_label }}</span>
            <el-switch
              v-if="narrow" :model-value="selected.enabled" size="small" :loading="toggling.has(selected.id)"
              @update:model-value="(value: string | number | boolean) => toggle(selected!, !!value)"
            />
          </div>
          <p v-if="selected.description" class="desc">{{ selected.description }}</p>
          <p class="path" :title="selected.link ? `软链接，指向 ${selected.link}` : ''">{{ selected.link || selected.path }}</p>
        </header>

        <div class="toolbar">
          <div v-if="files.length > 1" class="files">
            <button v-for="name in files" :key="name" class="file" :class="{ active: name === fileName }" @click="openFile(name)">{{ name }}</button>
          </div>
          <span class="spacer" />
          <template v-if="editing">
            <el-button size="small" @click="editing = false; draft = file?.text ?? ''">取消</el-button>
            <el-button size="small" type="primary" :loading="saving" :disabled="draft === file?.text" @click="save">保存</el-button>
          </template>
          <el-button v-else-if="file?.editable" size="small" @click="startEdit">编辑</el-button>
        </div>

        <textarea v-if="editing" v-model="draft" class="editor" spellcheck="false" @keydown="onEditorKey" />
        <div v-else-if="file" class="markdown"><MarkdownRenderer :markdown="body" /></div>
      </template>
      <p v-else class="empty">选一个 skill 查看</p>
    </section>
  </div>
</template>

<style scoped>
.skills { flex: 1; min-height: 0; display: flex; background: #fff; }
.list { width: 260px; flex: none; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid #e4e7ed; background: #fafbfc; }
.search { flex: none; padding: 8px 8px 4px; }
.scroll { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
.agent-head { display: flex; align-items: center; gap: 6px; padding: 10px 4px 4px; font-size: 12px; font-weight: 600; color: #303133; }
.count { color: #909399; font-weight: normal; font-size: 12px; }
.group-head { display: flex; align-items: center; gap: 4px; width: 100%; padding: 4px; border: 0; background: none; color: #606266; font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
.group-head:hover { color: #303133; }
.group-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chevron { width: 10px; flex: none; color: #909399; }
.row { display: flex; align-items: center; gap: 6px; padding: 4px 6px 4px 14px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; }
.row:hover { background: #f0f2f5; }
.row.active { background: #e8f1fd; }
.row-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.off { color: #c0c4cc !important; }
.hint { flex: none; color: #909399; font-size: 11px; }
.empty { color: #909399; font-size: 12px; text-align: center; padding: 16px; }
.detail { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; padding: 12px 16px; max-width: 960px; }
.head { flex: none; }
.title-row { display: flex; align-items: center; gap: 8px; }
.title-row h3 { margin: 0; font-size: 16px; color: #303133; }
.tag { padding: 1px 6px; border-radius: 4px; background: #f4f4f5; color: #909399; font-size: 12px; }
.desc { margin: 6px 0 0; color: #606266; font-size: 13px; line-height: 1.6; }
.path { margin: 4px 0 0; color: #909399; font-size: 12px; font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
.toolbar { flex: none; display: flex; align-items: center; gap: 6px; margin: 10px 0 8px; padding-bottom: 8px; border-bottom: 1px solid #ebeef5; }
.files { display: flex; flex-wrap: wrap; gap: 4px; }
.file { padding: 2px 8px; border: 1px solid #dcdfe6; border-radius: 4px; background: #fff; color: #606266; font: inherit; font-size: 12px; cursor: pointer; }
.file.active { border-color: #409eff; color: #409eff; }
.spacer { flex: 1; }
.markdown { flex: 1; overflow-y: auto; font-size: 14px; }
.editor { flex: 1; min-height: 0; width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #dcdfe6; border-radius: 6px; resize: none; outline: none; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; color: #303133; }
.editor:focus { border-color: #409eff; }
.picker { flex: none; margin-bottom: 8px; }
.picker-select { width: 100%; }
.narrow .detail { padding: 8px 12px; }
</style>
