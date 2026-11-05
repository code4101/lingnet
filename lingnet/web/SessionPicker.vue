<script setup lang="ts">
/** 会话下拉 + 按 AI 各一个新建按钮（cc / cx）：灵网窄屏会话页和站内嵌入的会话栏（如论文讨论）共用。
 *  value 用 `ai/id`，空串 = 新会话；新会话时高亮 newAi 对应的按钮。末尾插槽放各自的附加按钮。 */
import type { ChatInfo, Session } from './api'
import SessionState from './SessionState.vue'

defineProps<{
  groups: { key: string; label: string; items: Session[] }[]
  value: string
  backends: ChatInfo[]
  newAi?: string
}>()
const emit = defineEmits<{ pick: [ai: string, id: string]; new: [ai: string]; open: [] }>()

const AI_SHORT: Record<string, string> = { 'claude-code': 'cc', codex: 'cx', dsh: 'ds' }
const keyOf = (s: Session) => `${s.ai}/${s.id}`
const title = (s: Session) => s.name || s.id.slice(0, 8)
function onPick(value: string) {
  const [ai = '', ...rest] = value.split('/')
  emit('pick', ai, rest.join('/'))
}
</script>

<template>
  <div class="picker">
    <el-select
      :model-value="value" placeholder="新会话" class="picker-select" popper-class="sessions-picker" fit-input-width filterable
      @update:model-value="onPick" @visible-change="(v: boolean) => v && emit('open')"
    >
      <el-option-group v-for="g in groups" :key="g.key" :label="g.label">
        <el-option v-for="s in g.items" :key="keyOf(s)" :value="keyOf(s)" :label="title(s)">
          <span class="option" :class="`ai-${s.ai}`"><span class="name">{{ title(s) }}</span><SessionState :s="s" /></span>
        </el-option>
      </el-option-group>
    </el-select>
    <button
      v-for="b in backends" :key="b.id" class="new-ai" :class="[`ai-${b.id}`, { on: !value && newAi === b.id }]"
      :disabled="!b.available" :title="`新建 ${b.label} 会话`" @click="emit('new', b.id)"
    >{{ AI_SHORT[b.id] ?? b.label.toLowerCase() }}</button>
    <slot />
  </div>
</template>

<style scoped>
.picker { flex: none; display: flex; gap: 6px; }
.picker-select { flex: 1; min-width: 0; }
.new-ai { flex: none; padding: 0 10px; border: 1px solid color-mix(in srgb, var(--ai, #909399) 35%, #fff); border-radius: 4px; background: #fff; color: var(--ai, #606266); font: inherit; font-size: 13px; cursor: pointer; }
.new-ai.on { background: color-mix(in srgb, var(--ai, #409eff) 10%, #fff); font-weight: 600; }
.new-ai:disabled { color: #dcdfe6; border-color: #ebeef5; cursor: default; }
.ai-claude-code { --ai: #d97757; }
.ai-codex { --ai: #4a7fd1; }
.ai-dsh { --ai: #4d6bfe; }
.ai-device { --ai: #529b2e; }
/* 弹层与选择框同宽，长名省略，右侧状态列和电脑侧栏一致 */
.option { display: flex; align-items: center; gap: 6px; width: 100%; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
