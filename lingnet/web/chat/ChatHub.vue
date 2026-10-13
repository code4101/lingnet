<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { errorMessage, useApi, type ChatInfo } from '../api'
import ChatView from './ChatView.vue'

/** 本机对话：每个 AI（Claude Code、Codex……）一套独立的会话与输入状态，在侧栏顶部切换。 */
const api = useApi()
const AI_KEY = 'lingnet:chat:ai'

const backends = ref<ChatInfo[]>([])
const current = ref('')
const visited = ref(new Set<string>())

function select(ai: string) {
  current.value = ai
  visited.value.add(ai)
  try { localStorage.setItem(AI_KEY, ai) } catch { /* 隐私模式下忽略 */ }
}

onMounted(async () => {
  try { backends.value = await api.chatBackends() } catch (error) { ElMessage.error(errorMessage(error)); return }
  let stored = ''
  try { stored = localStorage.getItem(AI_KEY) || '' } catch { /* 隐私模式下忽略 */ }
  // 默认第一个（Claude Code）；记住上次用的。
  select(backends.value.some(b => b.id === stored) ? stored : backends.value[0]?.id ?? '')
})
</script>

<template>
  <div class="chat-hub">
    <template v-for="info in backends" :key="info.id">
      <ChatView v-if="visited.has(info.id)" v-show="current === info.id" :info="info" :backends="backends" @switch="select" />
    </template>
  </div>
</template>

<style scoped>
.chat-hub { flex: 1; min-height: 0; display: flex; }
.chat-hub > * { flex: 1; min-width: 0; }
</style>
