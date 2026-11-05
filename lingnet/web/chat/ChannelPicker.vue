<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import type { SessionChannel } from '../api'

/** 会话输入框的「供应 / 模型」选择：左侧 cc / cx 已定 harness，这里选这一轮走哪个供应、哪个模型。
 *  一列分组列表（像常见的模型选择器）：供应是分组标题，下面列模型；供应下有多个家族时再按家族分小组，只有一个就省掉。
 *  内容不随悬停变，弹层大小固定；条目多时顶部有搜索框。自带账号多一个「默认」（用账号自己配的模型）。
 *  resource 为空表示没显式选过，按搭配表自动选供应（auto 是会选到的那个，也照样显示）。选完显示「供应 / 模型」。 */
const props = defineProps<{ channels: SessionChannel[]; resource: string; auto: string; model: string; labels: Record<string, string>; disabled?: boolean }>()
const emit = defineEmits<{ pick: [resource: string, model: string] }>()
const open = ref(false)
const query = ref('')
const list = ref<HTMLElement>()

const labelOf = (model: string) => model ? props.labels[model] ?? model : '默认'
interface Group { resource: string; label: string; families: { family: string; models: string[] }[] }
const groups = computed<Group[]>(() => {
  const q = query.value.trim().toLowerCase()
  const hit = (c: SessionChannel, m: string) => !q || [c.label, m, labelOf(m)].some(t => t.toLowerCase().includes(q))
  return props.channels.map(c => {
    const families = c.families.map(f => ({ family: c.families.length > 1 ? f.family : '', models: f.models.filter(m => hit(c, m)) }))
    if (c.account && hit(c, '')) families.unshift({ family: '', models: [''] })
    return { resource: c.resource, label: c.label, families: families.filter(f => f.models.length) }
  }).filter(g => g.families.length)
})
const total = computed(() => props.channels.reduce((n, c) => n + c.families.reduce((k, f) => k + f.models.length, 0), 0))

const current = computed(() => props.channels.find(c => c.resource === props.resource))
const shown = computed(() => current.value ?? props.channels.find(c => c.resource === props.auto))
const text = computed(() => shown.value ? `${shown.value.label} / ${labelOf(props.model)}` : labelOf(props.model))
const isPicked = (resource: string, model: string) => shown.value?.resource === resource && props.model === model

// 打开时清空搜索，并把当前选中的那项滚进视野
watch(open, async visible => {
  if (!visible) return
  query.value = ''
  await nextTick()
  list.value?.querySelector('.picked')?.scrollIntoView({ block: 'nearest' })
})
function pick(resource: string, model: string) {
  emit('pick', resource, model)
  open.value = false
}
</script>

<template>
  <el-popover v-model:visible="open" trigger="click" placement="top-end" :width="'auto'" :disabled="disabled" popper-class="channel-picker-pop">
    <template #reference>
      <button class="channel" :disabled="disabled" :title="`${text}（供应 / 模型，选项来自「AI 搭配」）`"><span v-if="shown" class="provider">{{ shown.label }}</span><span v-if="shown" class="sep">/</span><span class="model-name">{{ labelOf(model) }}</span><span class="caret">⌄</span></button>
    </template>
    <div class="picker">
      <input v-if="total > 12" v-model="query" class="search" placeholder="搜索供应或模型" @keydown.esc="open = false" />
      <div ref="list" class="list">
        <template v-for="g in groups" :key="g.resource">
          <div class="group">{{ g.label }}</div>
          <template v-for="f in g.families" :key="f.family">
            <div v-if="f.family" class="family">{{ f.family }}</div>
            <button
              v-for="m in f.models" :key="m" class="item" :class="{ picked: isPicked(g.resource, m) }"
              :title="m || '用账号自己配的模型'" @click="pick(g.resource, m)"
            ><span class="check">{{ isPicked(g.resource, m) ? '✓' : '' }}</span>{{ labelOf(m) }}</button>
          </template>
        </template>
        <p v-if="!groups.length" class="empty">没有匹配的模型</p>
      </div>
    </div>
  </el-popover>
</template>

<style scoped>
.channel { display: flex; align-items: center; gap: 4px; white-space: nowrap; padding: 0 4px; border: 0; background: transparent; color: #606266; font: inherit; font-size: 13px; cursor: pointer; }
/* 供应、模型各自截短（输入框宽度不够时由外层按顺序给 max-width，见 composerShrink） */
.channel .provider, .channel .model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.channel .sep { flex: none; color: #a8abb2; }
.channel:hover:not(:disabled) { color: #303133; }
.channel:disabled { color: #c0c4cc; cursor: default; }
.caret { color: #a8abb2; font-size: 12px; }
.picker { display: flex; flex-direction: column; min-width: 200px; max-height: min(480px, calc(100vh - 160px)); }
.search { margin: 6px 6px 2px; padding: 4px 8px; border: 1px solid #dcdfe6; border-radius: 4px; font: inherit; font-size: 13px; outline: none; }
.search:focus { border-color: #409eff; }
.list { overflow-y: auto; padding: 4px 0; }
.group { padding: 6px 12px 2px; color: #909399; font-size: 12px; }
.group:not(:first-child) { margin-top: 4px; border-top: 1px solid #f0f2f5; padding-top: 8px; }
.family { padding: 2px 12px 0 26px; color: #c0c4cc; font-size: 11px; }
.item { display: flex; align-items: center; width: 100%; padding: 4px 16px 4px 8px; border: 0; background: transparent; color: #303133; font: inherit; font-size: 13px; text-align: left; white-space: nowrap; cursor: pointer; }
.item:hover { background: #f5f7fa; }
.item.picked { color: #409eff; font-weight: 600; }
.check { width: 18px; flex: none; font-size: 12px; }
.empty { margin: 8px 12px; color: #909399; font-size: 12px; }
</style>

<style>
.channel-picker-pop.el-popover { padding: 0; }
</style>
