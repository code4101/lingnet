<script setup lang="ts">
import { computed } from 'vue'

/** 工具调用前的线条小图标（与 Codex 的灰色单行风格一致），按工具名选形状。 */
const props = defineProps<{ name: string }>()

const PATHS: Record<string, string> = {
  terminal: 'M3 4h18v16H3zM7 9l3 3-3 3M13 15h4',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16 16l4 4',
  globe: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1',
  agent: 'M12 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM4 20c1-4 4-6 8-6s7 2 8 6',
  link: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1',
  steps: 'M4 6h7M4 12h11M4 18h7M17 4l3 2-3 2M19 16l-3 2 3 2',
  tool: 'M14 6a4 4 0 0 0 5 5l-9 9-3-3 9-9a4 4 0 0 0-2-2z',
}
const SHAPES: Record<string, string> = {
  Bash: 'terminal', Read: 'file', Write: 'edit', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
  Grep: 'search', Glob: 'search', WebSearch: 'globe', WebFetch: 'globe', Task: 'agent', Agent: 'agent', TodoWrite: 'list',
  steps: 'steps',
}
const path = computed(() => PATHS[props.name.startsWith('mcp__') ? 'link' : SHAPES[props.name] ?? 'tool'])
</script>

<template>
  <svg class="tool-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path :d="path" />
  </svg>
</template>

<style scoped>
.tool-icon { flex: none; width: 14px; height: 14px; }
</style>
