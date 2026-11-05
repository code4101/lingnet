<script setup lang="ts">
/** AI 排程（网页会话、终端会话共用）：包住排队列表，排了 PLAN_MIN 条以上时右键出「AI 排程」（只认右键，键盘不触发；编辑框里右键不出）；上方显示排程进度和结果。 */
import type { QueuePlan } from '../api'

/** 同后端 planner.PLAN_MIN */
const PLAN_MIN = 5
const TIP = '另起一个 AI（和这个会话同一个 harness、同一个模型，只读，在会话栏「自动」组里看得到）分析排队的这些消息：\n'
  + '· 重排顺序：被依赖的先做，改同一块代码的挨在一起；\n'
  + '· 挑出能并行的：改动范围和其余任务、和当前正在做的事不重叠的，补全上下文后另开新会话同时做，移出这个队列。\n'
  + '结果直接生效，每条为什么这么排，悬停那条消息能看到；不满意可以再拖动调整。'

const props = defineProps<{ plan?: QueuePlan | null; movable: number }>()
const emit = defineEmits<{ start: []; dismiss: [] }>()
const running = () => props.plan?.state === 'running'
/** 在编辑框里右键用系统菜单（粘贴等），不弹 AI 排程 */
function skipEditable(e: MouseEvent) {
  if ((e.target as HTMLElement | null)?.closest('input, textarea, [contenteditable]')) e.stopPropagation()
}
</script>

<template>
  <div v-if="plan" class="plan" :class="plan.state">
    <template v-if="plan.state === 'running'">
      <span class="spin" />
      <span class="text">AI 排程中：正在分析 {{ plan.count }} 条排队的消息，几分钟后自动重排</span>
    </template>
    <template v-else-if="plan.state === 'done'">
      <span class="label">AI 排程</span>
      <span class="text" :title="plan.summary">{{ plan.summary || '已重排' }}<template v-if="plan.parallel?.length">；另开 {{ plan.parallel.length }} 个会话并行：{{ plan.parallel.map(p => p.texts.join('、')).join('；') }}</template></span>
      <button class="close" title="收起" @click="emit('dismiss')">✕</button>
    </template>
    <template v-else>
      <span class="label">AI 排程失败</span>
      <span class="text" :title="plan.error">{{ plan.error }}（队列没动）</span>
      <button class="close" title="收起" @click="emit('dismiss')">✕</button>
    </template>
  </div>
  <el-dropdown class="plan-menu" trigger="contextmenu" :trigger-keys="[]" :disabled="movable < PLAN_MIN || running()" @command="emit('start')">
    <div @contextmenu.capture="skipEditable"><slot /></div>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item command="plan" :title="TIP">AI 排程：重排顺序、分出可并行的</el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
</template>

<style scoped>
.plan-menu { display: block; }
.plan { display: flex; align-items: center; gap: 8px; padding: 4px 10px; border-radius: 8px; background: #ecf5ff; font-size: 12px; color: #606266; }
.plan.failed { background: #fef0f0; }
.label { flex: none; color: #409eff; font-weight: 600; }
.plan.failed .label { color: #f56c6c; }
.text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.close { flex: none; border: 0; background: none; color: #a8abb2; cursor: pointer; }
.close:hover { color: #606266; }
.spin { flex: none; width: 10px; height: 10px; border: 2px solid #c6e2ff; border-top-color: #409eff; border-radius: 50%; animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
