<script setup lang="ts">
import { computed, ref } from 'vue'

import type { SessionChannel } from '../api'

/** 会话输入框的「供应 / 家族 / 模型」选择：左侧 cc / cx 已定 harness，这里选这一轮走哪个供应、哪个模型。
 *  选项来自 AI 搭配表；供应只有一个家族时省掉家族这层；自带账号多一个「默认」（用账号自己配的模型）。
 *  resource 为空表示没显式选过，按搭配表自动选供应，只显示模型。 */
const props = defineProps<{ channels: SessionChannel[]; resource: string; model: string; labels: Record<string, string>; disabled?: boolean }>()
const emit = defineEmits<{ pick: [resource: string, model: string] }>()
const open = ref(false)

const SEP = '\u0000'
interface Node { value: string; label: string; children?: Node[] }
const leaf = (resource: string, model: string, label = props.labels[model] ?? model): Node => ({ value: resource + SEP + model, label })
const options = computed<Node[]>(() => props.channels.map(c => {
  const models = c.families.length === 1
    ? c.families[0].models.map(m => leaf(c.resource, m))
    : c.families.map(f => ({ value: `${c.resource}${SEP}@${f.family}`, label: f.family, children: f.models.map(m => leaf(c.resource, m)) }))
  return { value: c.resource, label: c.label, children: c.account ? [leaf(c.resource, '', '默认'), ...models] : models }
}))

const current = computed(() => props.channels.find(c => c.resource === props.resource))
const text = computed(() => {
  const model = props.model ? props.labels[props.model] ?? props.model : '默认'
  return current.value ? `${current.value.label} · ${model}` : model
})
const value = computed(() => current.value ? props.resource + SEP + props.model : '')
function pick(picked: unknown) {
  if (typeof picked !== 'string' || !picked) return
  const [resource, model] = picked.split(SEP)
  if (model.startsWith('@')) return
  emit('pick', resource, model)
  open.value = false
}
</script>

<template>
  <el-popover v-model:visible="open" trigger="click" placement="top-end" :width="'auto'" :disabled="disabled" popper-class="channel-picker-pop">
    <template #reference>
      <button class="channel" :disabled="disabled" title="供应 / 家族 / 模型（选项来自「AI 搭配」）">{{ text }} <span class="caret">⌄</span></button>
    </template>
    <el-cascader-panel :model-value="value" :options="options" :props="{ emitPath: false, expandTrigger: 'hover' }" @update:model-value="pick" />
  </el-popover>
</template>

<style scoped>
.channel { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 4px; border: 0; background: transparent; color: #606266; font: inherit; font-size: 13px; cursor: pointer; }
.channel:hover:not(:disabled) { color: #303133; }
.channel:disabled { color: #c0c4cc; cursor: default; }
.caret { color: #a8abb2; font-size: 12px; }
</style>

<style>
.channel-picker-pop.el-popover { padding: 0; }
.channel-picker-pop .el-cascader-panel { border: 0; }
</style>
