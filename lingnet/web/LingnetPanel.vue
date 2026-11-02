<script setup lang="ts">
import { computed, onMounted, provide, ref, type PropType } from 'vue'

import { API_KEY, createApi, type HttpClient } from './api'
import ChatHub from './chat/ChatHub.vue'
import CollabPanel from './CollabPanel.vue'
import FeedbackPanel from './FeedbackPanel.vue'
import MessagesPanel from './MessagesPanel.vue'
import MemoryPanel from './MemoryPanel.vue'
import NodePanel from './NodePanel.vue'
import SkillsPanel from './SkillsPanel.vue'
import TerminalPanel from './TerminalPanel.vue'

/** 灵网页面：宿主传入自己的 http 客户端与鉴权头即可嵌入。 */
// axios 实例本身是函数，运行时类型要同时允许 Function。
const props = defineProps({
  http: { type: [Object, Function] as PropType<HttpClient>, required: true },
  authHeaders: { type: Function as PropType<() => Record<string, string>>, required: true },
  apiRoot: { type: String, default: undefined },
})
const api = createApi(props)
provide(API_KEY, api)
const terminalHint = ref('')
// 页签名标明本机终端版本，和其他设备的终端实现区分开。
const terminalLabel = ref('终端')
onMounted(async () => {
  try {
    const node = await api.getNode()
    terminalLabel.value = `终端（${node.config.terminal_mode === 'iterm2' ? 'iTerm2版' : '普通版'}）`
    terminalHint.value = node.config.terminal_mode === 'iterm2' ? '接管 iTerm2 里运行的 Claude Code 会话' : '本机运行的 Claude Code 会话'
  } catch (error) { console.warn('读取设备终端版本失败', error) }
})

type Tab = 'chat' | 'terminal' | 'skills' | 'memory' | 'feedback' | 'collab' | 'messages' | 'node'
/** 三组：和本机 AI 对话、调教本机 AI、跟其他设备打交道。 */
const GROUPS = computed<{ key: Tab; label: string; hint: string }[][]>(() => [
  [
    { key: 'chat', label: '对话', hint: '在网页里直接和本机 Claude Code / Codex 对话' },
    { key: 'terminal', label: terminalLabel.value, hint: terminalHint.value },
  ],
  [
    { key: 'skills', label: '技能', hint: '本机 AI 装的 skill，可开关、查看、编辑' },
    { key: 'memory', label: '记忆', hint: '本机 AI 的记忆和常驻指令' },
    { key: 'feedback', label: '反馈', hint: '对 AI 消息点的赞、踩和点评' },
  ],
  [
    { key: 'collab', label: '设备协作', hint: '让其他设备的 AI 办事，或看它们发给本机的请求' },
    { key: 'messages', label: '消息与文件', hint: '和其他设备互发消息、传文件' },
    { key: 'node', label: '设备设置', hint: '本机地址、令牌、AI，以及连上的其他设备' },
  ],
])
const KEYS = new Set<string>(GROUPS.value.flat().map(t => t.key))
const TAB_KEY = 'lingnet:tab'
/** 当前页签记在地址的 #，可收藏、可新标签打开；没有时用上次看的。 */
function readTab(): Tab {
  const hash = window.location.hash.slice(1)
  if (KEYS.has(hash)) return hash as Tab
  try { const saved = localStorage.getItem(TAB_KEY); if (saved && KEYS.has(saved)) return saved as Tab } catch { /* 隐私模式 */ }
  return 'chat'
}
const tab = ref<Tab>(readTab())
const visited = ref(new Set<Tab>([tab.value]))

function select(next: Tab) {
  tab.value = next
  visited.value.add(next)
  // 保留路由器写在 history.state 里的状态，只换地址的 #。
  history.replaceState(history.state, '', `#${next}`)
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
    </nav>
    <div class="body">
      <!-- 切换标签时保留各页状态（对话流、轮询），首次打开才挂载。 -->
      <ChatHub v-if="visited.has('chat')" v-show="tab === 'chat'" />
      <TerminalPanel v-if="visited.has('terminal')" v-show="tab === 'terminal'" />
      <SkillsPanel v-if="visited.has('skills')" v-show="tab === 'skills'" />
      <MemoryPanel v-if="visited.has('memory')" v-show="tab === 'memory'" />
      <FeedbackPanel v-if="visited.has('feedback')" v-show="tab === 'feedback'" />
      <CollabPanel v-if="visited.has('collab')" v-show="tab === 'collab'" />
      <MessagesPanel v-if="visited.has('messages')" v-show="tab === 'messages'" />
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
</style>
