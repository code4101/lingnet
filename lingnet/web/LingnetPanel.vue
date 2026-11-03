<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref, type PropType } from 'vue'

import { API_KEY, createApi, type HttpClient } from './api'
import CodeSyncButton from './CodeSyncButton.vue'
import CombosPanel from './CombosPanel.vue'
import CollectionPanel from './CollectionPanel.vue'
import MemoryPanel from './MemoryPanel.vue'
import NodePanel from './NodePanel.vue'
import SkillsPanel from './SkillsPanel.vue'
import SessionsPanel from './SessionsPanel.vue'
import MarkdownDoc from './MarkdownDoc.vue'

/** 各页签的用法说明：docs/<页签>.md，页签栏右侧「?」打开；没有说明的页签不显示「?」。 */
const DOCS = Object.fromEntries(Object.entries(import.meta.glob<string>('./docs/*.md', { query: '?raw', import: 'default', eager: true }))
  .map(([path, text]) => [path.replace(/^.*\/|\.md$/g, ''), text]))

/** 灵网页面：宿主传入自己的 http 客户端与鉴权头即可嵌入。 */
// axios 实例本身是函数，运行时类型要同时允许 Function。
const props = defineProps({
  http: { type: [Object, Function] as PropType<HttpClient>, required: true },
  authHeaders: { type: Function as PropType<() => Record<string, string>>, required: true },
  apiRoot: { type: String, default: undefined },
})
const api = createApi(props)
provide(API_KEY, api)
type Tab = 'sessions' | 'collection' | 'skills' | 'memory' | 'combos' | 'node'
/** 三组：会话（本机 AI 与设备间消息）、调教本机 AI、本机与其他设备的设置。 */
const GROUPS = computed<{ key: Tab; label: string; hint: string }[][]>(() => [
  [
    { key: 'sessions', label: '会话', hint: '本机 Claude Code / Codex 会话：网页、终端、自动、历史四组' },
    { key: 'collection', label: '评论收藏', hint: '会话里收藏的消息和写的评论，可检索' },
  ],
  [
    { key: 'skills', label: '技能', hint: '本机 AI 装的 skill，可开关、查看、编辑' },
    { key: 'memory', label: '记忆', hint: '本机 AI 的记忆和常驻指令' },
  ],
  [
    { key: 'combos', label: 'AI 搭配', hint: 'harness × API 资源 × 模型：哪些能搭、黑名单、保存的搭配' },
    { key: 'node', label: '设备设置', hint: '本机地址、令牌、AI，以及连上的其他设备' },
  ],
])
const KEYS = new Set<string>(GROUPS.value.flat().map(t => t.key))
const TAB_KEY = 'lingnet:tab'
/** 当前页签记在地址的 #，可收藏、可新标签打开；没有时用上次看的。 */
function readTab(): Tab {
  // #sessions/<ai>/<id> 带着选中的会话；旧地址 #chat、#terminal、#collab、#messages 落到「会话」，#feedback 落到「评论收藏」。
  const hash = window.location.hash.slice(1).split('/')[0]!
  if (['chat', 'terminal', 'collab', 'messages'].includes(hash)) return 'sessions'
  if (hash === 'feedback') return 'collection'
  if (KEYS.has(hash)) return hash as Tab
  try { const saved = localStorage.getItem(TAB_KEY); if (saved && KEYS.has(saved)) return saved as Tab } catch { /* 隐私模式 */ }
  return 'sessions'
}
const helpOpen = ref(false)
const tab = ref<Tab>(readTab())
const visited = ref(new Set<Tab>([tab.value]))
/** 页内链接改了地址的 #（如评论收藏里的「打开会话」）时跟着切页签 */
function onHash() {
  const next = readTab()
  if (next === tab.value) return
  tab.value = next
  visited.value.add(next)
}
onMounted(() => window.addEventListener('hashchange', onHash))
onBeforeUnmount(() => window.removeEventListener('hashchange', onHash))

function select(next: Tab) {
  tab.value = next
  visited.value.add(next)
  // 保留路由器写在 history.state 里的状态，只换地址的 #。
  // 已在这个页签的子地址（如 #sessions/<ai>/<id>）时不覆盖。
  if (window.location.hash.slice(1).split('/')[0] !== next) history.replaceState(history.state, '', `#${next}`)
  try { localStorage.setItem(TAB_KEY, next) } catch { /* 隐私模式下忽略 */ }
}

/** 普通点击就地切换；⌘/Ctrl/Shift/中键交给浏览器，在新标签打开。 */
function onTab(event: MouseEvent, next: Tab) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
  event.preventDefault()
  select(next)
}
</script>

<template>
  <div class="lingnet">
    <nav>
      <template v-for="(group, i) in GROUPS" :key="i">
        <span v-if="i" class="sep" />
        <a
          v-for="t in group" :key="t.key" :href="`#${t.key}`" class="tab" :class="{ active: tab === t.key }"
          :title="t.hint" @click="onTab($event, t.key)"
        >{{ t.label }}</a>
      </template>
      <span class="sep" />
      <CodeSyncButton />
      <button v-if="DOCS[tab]" class="help" title="这一页的说明" @click="helpOpen = true">?</button>
    </nav>
    <el-drawer v-model="helpOpen" :size="480" :with-header="false" append-to-body>
      <MarkdownDoc :text="DOCS[tab] ?? ''" :editable="false" :save="async () => {}" />
    </el-drawer>
    <div class="body">
      <!-- 切换标签时保留各页状态（对话流、轮询），首次打开才挂载。 -->
      <SessionsPanel v-if="visited.has('sessions')" v-show="tab === 'sessions'" />
      <SkillsPanel v-if="visited.has('skills')" v-show="tab === 'skills'" />
      <MemoryPanel v-if="visited.has('memory')" v-show="tab === 'memory'" />
      <CollectionPanel v-if="visited.has('collection')" v-show="tab === 'collection'" />
      <CombosPanel v-if="visited.has('combos')" v-show="tab === 'combos'" />
      <div v-show="tab === 'node'" class="scroll">
        <NodePanel />
      </div>
    </div>
  </div>
</template>

<style scoped>
.lingnet { flex: 1; min-height: 0; display: flex; flex-direction: column; background: #f5f7fa; }
nav { display: flex; align-items: center; gap: 4px; height: 44px; flex: none; padding: 0 12px; background: #fff; border-bottom: 1px solid #e4e7ed; overflow-x: auto; scrollbar-width: none; }
.tab { flex: none; white-space: nowrap; padding: 5px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; color: #606266; text-decoration: none; }
.tab:hover { background: #f0f2f5; color: #303133; }
.sep { flex: none; width: 1px; height: 16px; margin: 0 6px; background: #e4e7ed; }
.tab.active { background: #ecf5ff; color: #409eff; font-weight: 600; }
.body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.body > * { flex: 1; min-height: 0; }
.scroll { overflow-y: auto; }
.help { flex: none; width: 22px; height: 22px; margin-left: 4px; padding: 0; border: 1px solid #dcdfe6; border-radius: 50%; background: #fff; color: #909399; font-size: 12px; cursor: pointer; }
.help:hover { border-color: #409eff; color: #409eff; }
</style>
