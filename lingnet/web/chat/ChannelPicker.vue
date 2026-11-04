<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import type { SessionChannel } from '../api'

/** 会话输入框的「供应 / 家族 / 模型」选择：左侧 cc / cx 已定 harness，这里选这一轮走哪个供应、哪个模型。
 *  选项来自 AI 搭配表；供应只有一个家族时省掉家族这层；自带账号多一个「默认」（用账号自己配的模型）。
 *  resource 为空表示没显式选过，按搭配表自动选供应（auto 是会选到的那个，也照样显示）。选完只显示「供应 · 模型」，不显示家族。 */
const props = defineProps<{ channels: SessionChannel[]; resource: string; auto: string; model: string; labels: Record<string, string>; disabled?: boolean }>()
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
const shown = computed(() => current.value ?? props.channels.find(c => c.resource === props.auto))
const text = computed(() => {
  const model = props.model ? props.labels[props.model] ?? props.model : '默认'
  return shown.value ? `${shown.value.label} · ${model}` : model
})
const value = computed(() => shown.value ? shown.value.resource + SEP + props.model : '')
// 级联面板不会自己展开到已选的叶子：打开时把当前供应（有家族层的连同家族）那一项悬停展开
watch(open, async visible => {
  if (!visible || !shown.value) return
  await nextTick()
  const path = [shown.value.label]
  const family = shown.value.families.length > 1 ? shown.value.families.find(f => f.models.includes(props.model))?.family : ''
  if (family) path.push(family)
  for (const [depth, label] of path.entries()) {
    const menu = document.querySelectorAll('.channel-picker-pop .el-cascader-menu')[depth]
    const node = [...(menu?.querySelectorAll('.el-cascader-node') ?? [])].find(n => n.textContent?.trim() === label)
    node?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    await nextTick()
  }
})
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
    <!-- 每次打开重新挂载：直接展开到当前的供应和模型 -->
    <el-cascader-panel v-if="open" :model-value="value" :options="options" :props="{ emitPath: false, expandTrigger: 'hover' }" @update:model-value="pick" />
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
/* 菜单默认固定 204px 高：改成按内容撑开，超出窗口可用高度才滚动 */
.channel-picker-pop .el-cascader-menu__wrap.el-scrollbar__wrap { height: auto; max-height: calc(100vh - 160px); }
.channel-picker-pop .el-cascader-menu__list { min-height: 0; }
</style>
