<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type MemoryFile, type MemoryItem, type MemorySwitch, type MemoryView } from './api'
import MarkdownDoc from './MarkdownDoc.vue'

/** 记忆：Claude Code 的自动记忆与常驻指令、Codex 的记忆文件与指令。开关写各自原生配置；单条记忆关掉是移出记忆目录，不删。 */
const api = useApi()
const SELECTED_KEY = 'lingnet:memory'

const view = ref<MemoryView | null>(null)
const query = ref('')
const selectedId = ref(readStorage(SELECTED_KEY))
const file = ref<MemoryFile | null>(null)
const doc = ref<InstanceType<typeof MarkdownDoc>>()
const busy = ref(new Set<string>())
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

const allItems = computed(() => (view.value?.agents ?? []).flatMap(a => a.groups.flatMap(g => g.items.map(item => ({ item, agent: a })))))
const selected = computed(() => allItems.value.find(x => x.item.id === selectedId.value) ?? null)
const typeLabel = (type: string) => view.value?.types[type] ?? type

/** 搜索按名字、说明过滤；分组里没有匹配项就不显示。 */
const agents = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (i: MemoryItem) => words.every(w => `${i.name} ${i.description} ${i.slug ?? ''}`.toLowerCase().includes(w))
  return (view.value?.agents ?? []).map(agent => ({
    ...agent,
    groups: agent.groups.map(g => ({ ...g, items: g.items.filter(match) })).filter(g => g.items.length),
  }))
})

function isFolded(key: string) {
  return !query.value.trim() && folded.value.has(key)
}
function toggleGroup(key: string) {
  const next = new Set(folded.value)
  if (!next.delete(key)) next.add(key)
  folded.value = next
}

async function load() {
  try {
    view.value = await api.memories()
    if (!selected.value && allItems.value.length) select(allItems.value[0]!.item.id)
  } catch (error) { ElMessage.error(errorMessage(error)) }
}

function select(id: string) {
  if (doc.value && !doc.value.confirmLeave()) return
  selectedId.value = id
  writeStorage(SELECTED_KEY, id)
}

// 按文件位置重读：单条记忆开关后文件挪了地方，id 不变但要从新位置读
watch(() => selected.value?.item.path, async () => {
  const id = selectedId.value
  file.value = null
  if (!id || !selected.value) return
  try {
    const loaded = await api.memoryFile(id)
    if (id === selectedId.value) file.value = loaded
  } catch (error) { ElMessage.error(errorMessage(error)) }
})

async function run(key: string, action: () => Promise<MemoryView>) {
  busy.value = new Set(busy.value).add(key)
  try { view.value = await action() } catch (error) { ElMessage.error(errorMessage(error)) } finally {
    const next = new Set(busy.value)
    next.delete(key)
    busy.value = next
  }
}
const setSwitch = (s: MemorySwitch, enabled: boolean) => run(s.key, () => api.setMemorySwitch(s.key, enabled))
const setItem = (i: MemoryItem, enabled: boolean) => run(i.id, () => api.setMemoryEnabled(i.id, enabled))

async function save(text: string) {
  const current = file.value!
  try {
    file.value = await api.saveMemoryFile(selectedId.value, text, current.mtime)
    await load()  // 名字、说明可能改了
  } catch (error) {
    ElMessage.error(errorMessage(error))
    throw error
  }
}

function onBeforeLeave(event: BeforeUnloadEvent) {
  if (doc.value?.dirty) event.preventDefault()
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
  <div class="memory" :class="{ narrow }">
    <aside v-if="!narrow" class="list">
      <div class="search"><el-input v-model="query" size="small" clearable placeholder="搜索名字、说明" /></div>
      <div class="scroll">
        <section v-for="agent in agents" :key="agent.key" class="agent">
          <div class="agent-head">{{ agent.label }}</div>
          <div v-for="s in agent.switches" :key="s.key" class="switch" :title="s.hint">
            <el-switch :model-value="s.enabled" size="small" :loading="busy.has(s.key)" @update:model-value="(v: string | number | boolean) => setSwitch(s, !!v)" />
            <span>{{ s.label }}</span>
          </div>
          <div v-for="group in agent.groups" :key="group.key" class="group">
            <button class="group-head" :title="group.title" @click="toggleGroup(group.key)">
              <span class="chevron">{{ isFolded(group.key) ? '›' : '⌄' }}</span>
              <span class="group-label">{{ group.label }}</span><span class="count">{{ group.count ?? group.items.length }}</span>
            </button>
            <template v-if="!isFolded(group.key)">
              <div
                v-for="i in group.items" :key="i.id" class="row" :class="{ active: i.id === selectedId, off: !i.enabled }"
                :title="i.description || i.path" @click="select(i.id)"
              >
                <el-switch
                  v-if="i.toggle" :model-value="i.enabled" size="small" :loading="busy.has(i.id)" @click.stop
                  @update:model-value="(v: string | number | boolean) => setItem(i, !!v)"
                />
                <span v-else class="file-dot" />
                <span class="row-name">{{ i.name }}</span>
                <span v-if="i.type" class="hint">{{ typeLabel(i.type) }}</span>
              </div>
            </template>
          </div>
          <p v-if="!agent.groups.length" class="empty">{{ query ? '没有匹配的' : '还没有记忆' }}</p>
        </section>
      </div>
    </aside>

    <section class="detail">
      <div v-if="narrow" class="picker">
        <el-select :model-value="selectedId || undefined" filterable placeholder="选择记忆" class="picker-select" @update:model-value="(v: string) => select(v)">
          <template v-for="agent in agents" :key="agent.key">
            <el-option-group v-for="group in agent.groups" :key="group.key" :label="`${agent.label} · ${group.label}`">
              <el-option v-for="i in group.items" :key="i.id" :value="i.id" :label="i.name">
                <span :class="{ off: !i.enabled }">{{ i.name }}</span>
              </el-option>
            </el-option-group>
          </template>
        </el-select>
      </div>

      <template v-if="selected">
        <header class="head">
          <div class="title-row">
            <h3 :class="{ off: !selected.item.enabled }">{{ selected.item.name }}</h3>
            <span class="tag">{{ selected.agent.label }}{{ selected.item.type ? ` · ${typeLabel(selected.item.type)}` : '' }}</span>
            <span v-if="!selected.item.enabled" class="tag">已关闭</span>
            <el-switch
              v-if="narrow && selected.item.toggle" :model-value="selected.item.enabled" size="small" :loading="busy.has(selected.item.id)"
              @update:model-value="(v: string | number | boolean) => setItem(selected!.item, !!v)"
            />
          </div>
          <p v-if="selected.item.description" class="desc">{{ selected.item.description }}</p>
          <p class="path">{{ selected.item.path }}</p>
        </header>
        <MarkdownDoc ref="doc" :text="file?.text ?? null" :editable="!!file?.editable" :save="save" />
      </template>
      <p v-else class="empty">选一条记忆查看</p>
    </section>
  </div>
</template>

<style scoped>
.memory { flex: 1; min-height: 0; display: flex; background: #fff; }
.list { width: 280px; flex: none; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid #e4e7ed; background: #fafbfc; }
.search { flex: none; padding: 8px 8px 4px; }
.scroll { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
.agent-head { padding: 10px 4px 4px; font-size: 12px; font-weight: 600; color: #303133; }
.switch { display: flex; align-items: center; gap: 6px; padding: 3px 6px; font-size: 12px; color: #606266; }
.count { color: #909399; font-size: 12px; }
.group-head { display: flex; align-items: center; gap: 4px; width: 100%; margin-top: 2px; padding: 4px; border: 0; background: none; color: #606266; font: inherit; font-size: 12px; cursor: pointer; text-align: left; }
.group-head:hover { color: #303133; }
.group-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chevron { width: 10px; flex: none; color: #909399; }
.row { display: flex; align-items: center; gap: 6px; padding: 4px 6px 4px 14px; border-radius: 5px; cursor: pointer; font-size: 12px; line-height: 18px; }
.row:hover { background: #f0f2f5; }
.row.active { background: #e8f1fd; }
.row-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #303133; }
.file-dot { width: 28px; flex: none; }
.off, .off .row-name { color: #c0c4cc !important; }
.hint { flex: none; color: #909399; font-size: 11px; }
.empty { color: #909399; font-size: 12px; text-align: center; padding: 12px; }
.detail { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; padding: 12px 16px; max-width: 960px; }
.head { flex: none; }
.title-row { display: flex; align-items: center; gap: 8px; }
.title-row h3 { margin: 0; font-size: 16px; color: #303133; }
.tag { padding: 1px 6px; border-radius: 4px; background: #f4f4f5; color: #909399; font-size: 12px; }
.desc { margin: 6px 0 0; color: #606266; font-size: 13px; line-height: 1.6; }
.path { margin: 4px 0 0; color: #909399; font-size: 12px; font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
.picker { flex: none; margin-bottom: 8px; }
.picker-select { width: 100%; }
.narrow .detail { padding: 8px 12px; }
</style>
