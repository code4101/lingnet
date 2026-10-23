<script setup lang="ts">
import { computed, ref } from 'vue'

import type { DisplayItem } from './display'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolCard from './ToolCard.vue'
import ToolIcon from './ToolIcon.vue'

type Step = Extract<DisplayItem, { kind: 'tool' | 'thinking' }>
type ToolItem = Extract<DisplayItem, { kind: 'tool' }>

/** 连续几次工具调用（连同其间的思考）合成一行，与 Codex 一致：已运行 3 条命令、读取 2 个文件；点开逐条看。 */
const props = defineProps<{ steps: Step[] }>()
const open = ref(false)
const tools = computed(() => props.steps.filter((step): step is ToolItem => step.kind === 'tool'))

const NOUNS: Record<string, [string, string]> = {
  Bash: ['运行', '条命令'], Read: ['读取', '个文件'], Write: ['写入', '个文件'], Edit: ['编辑', '个文件'],
  MultiEdit: ['编辑', '个文件'], NotebookEdit: ['编辑', '个文件'], Grep: ['搜索', '次'], Glob: ['搜索', '次'],
  WebFetch: ['获取', '个网页'], WebSearch: ['搜索网页', '次'],
}
const summary = computed(() => {
  const counts = new Map<string, number>()
  for (const tool of tools.value) {
    const [verb, unit] = NOUNS[tool.name] ?? ['调用', '次工具']
    counts.set(`${verb}\u0000${unit}`, (counts.get(`${verb}\u0000${unit}`) ?? 0) + 1)
  }
  const parts = [...counts].map(([key, count]) => { const [verb, unit] = key.split('\u0000'); return `${verb} ${count} ${unit}` })
  const failed = tools.value.filter(tool => tool.result?.is_error).length
  return `已${parts.join('、')}${failed ? `（${failed} 次失败）` : ''}`
})
</script>

<template>
  <div class="tool-group">
    <button class="head" @click="open = !open">
      <ToolIcon name="steps" />
      <span>{{ summary }}</span>
      <span class="chevron">{{ open ? '▾' : '▸' }}</span>
    </button>
    <div v-if="open" class="body">
      <template v-for="step in steps" :key="step.key">
        <ToolCard v-if="step.kind === 'tool'" :name="step.name" :input="step.input" :result="step.result" />
        <ThinkingBlock v-else :text="step.text" />
      </template>
    </div>
  </div>
</template>

<style scoped>
.tool-group { min-width: 0; font-size: 13px; }
.head { display: flex; align-items: center; gap: 6px; padding: 2px 0; border: 0; background: none; cursor: pointer; font: inherit; color: #8a8f99; }
.head:hover { color: #4b5058; }
.chevron { font-size: 11px; opacity: 0; }
.head:hover .chevron { opacity: 1; }
.body { display: flex; flex-direction: column; gap: 2px; margin: 2px 0 2px 20px; }
</style>
