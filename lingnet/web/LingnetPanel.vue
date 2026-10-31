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
  // 终端页签标题由宿主按本机绑定的终端版本传入（如 CodeHub Mac 为 iTerm2 版）。
  terminalLabel: { type: String, default: '终端' },
})
const api = createApi(props)
provide(API_KEY, api)
const terminalLabel = ref('终端（加载中）')
onMounted(async () => {
  try {
    const node = await api.getNode()
    terminalLabel.value = `终端（${node.config.terminal_mode === 'iterm2' ? 'iTerm2版' : '普通版'}）`
  } catch (error) { console.warn('读取设备终端版本失败', error) }
})

type Tab = 'chat' | 'terminal' | 'skills' | 'memory' | 'feedback' | 'collab' | 'messages' | 'node'
const TABS = computed<{ key: Tab; label: string }[]>(() => [
  { key: 'chat', label: '本机对话' }, { key: 'terminal', label: terminalLabel.value }, { key: 'skills', label: '技能' }, { key: 'memory', label: '记忆' }, { key: 'feedback', label: '反馈' }, { key: 'collab', label: '设备协作' },
  { key: 'messages', label: '消息与文件' }, { key: 'node', label: '节点与设备' },
])
const TAB_KEY = 'lingnet:tab'
function readTab(): Tab {
  try { return (localStorage.getItem(TAB_KEY) as Tab) || 'chat' } catch { return 'chat' }
}
const tab = ref<Tab>(readTab())
const visited = ref(new Set<Tab>([tab.value]))

function select(next: Tab) {
  tab.value = next
  visited.value.add(next)
  try { localStorage.setItem(TAB_KEY, next) } catch { /* 隐私模式下忽略 */ }
}
</script>

<template>
  <div class="lingnet">
    <nav>
      <button v-for="t in TABS" :key="t.key" class="tab" :class="{ active: tab === t.key }" @click="select(t.key)">{{ t.label }}</button>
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
.tab { flex: none; white-space: nowrap; border: 0; background: transparent; padding: 6px 12px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 13px; color: #606266; }
.tab:hover { background: #f0f2f5; }
.tab.active { background: #ecf5ff; color: #409eff; font-weight: 600; }
.body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.body > * { flex: 1; min-height: 0; }
.scroll { overflow-y: auto; }
</style>
