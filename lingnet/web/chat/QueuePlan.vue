<script setup lang="ts">
/** AI 排程（网页会话、终端会话共用）：包住排队列表，右键出菜单（只认右键，键盘不触发；编辑框里右键不出）；上方显示排程进度和结果。
 *  - AI 排程：排了 PLAN_MIN 条以上时排一次，排完就结束。
 *  - AI 调度：开关，按会话记住；开着时队列每变一次就重新排程，每轮结束按最新规划发下一条、分出能并行的。 */
import type { QueuePlan } from '../api'

/** 同后端 planner.PLAN_MIN、AUTO_MIN */
const PLAN_MIN = 5
const AUTO_MIN = 2
const TIP = '另起一个 AI（和这个会话同一个 harness、同一个模型，只读，在会话栏「自动」组里看得到）分析排队的这些消息：\n'
  + '· 重排顺序：被依赖的先做，改同一块代码的挨在一起；\n'
  + '· 挑出能并行的：改动范围和其余任务、和当前正在做的事不重叠的，补全上下文后另开新会话同时做，移出这个队列。\n'
  + '结果直接生效，每条为什么这么排，悬停那条消息能看到；不满意可以再拖动调整。'

const AUTO_TIP = '开着时一直按上面的办法排：队列每变一次（发出一条、加了、删了、改了）就在后台重新排程，'
  + '一般趁当前这一轮还在跑时就排好；这一轮结束时还没排好，下一条就等它排完再发（引导的照发）。\n'
  + '适合排了一串、边做边加的长队列；关掉就回到按队列顺序发。按会话记住，灵网重启后照旧开着。'

const props = defineProps<{ plan?: QueuePlan | null; movable: number; auto?: boolean }>()
const emit = defineEmits<{ start: []; dismiss: []; auto: [on: boolean] }>()
const onCommand = (c: string) => (c === 'auto' ? emit('auto', !props.auto) : emit('start'))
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
      <span class="text">{{ auto ? 'AI 调度' : 'AI 排程' }}中：正在分析 {{ plan.count }} 条排队的消息，{{ auto ? '排好再发下一条' : '几分钟后自动重排' }}</span>
    </template>
    <template v-else-if="plan.state === 'done'">
      <span class="label">{{ auto ? 'AI 调度' : 'AI 排程' }}</span>
      <span class="text" :title="plan.summary">{{ plan.summary || '已重排' }}<template v-if="plan.parallel?.length">；另开 {{ plan.parallel.length }} 个会话并行：{{ plan.parallel.map(p => p.texts.join('、')).join('；') }}</template></span>
      <button class="close" title="收起" @click="emit('dismiss')">✕</button>
    </template>
    <template v-else>
      <span class="label">{{ auto ? 'AI 调度' : 'AI 排程' }}失败</span>
      <span class="text" :title="plan.error">{{ plan.error }}（队列没动）</span>
      <button class="close" title="收起" @click="emit('dismiss')">✕</button>
    </template>
  </div>
  <el-dropdown class="plan-menu" trigger="contextmenu" :trigger-keys="[]" :disabled="movable < AUTO_MIN && !auto" @command="onCommand">
    <div @contextmenu.capture="skipEditable"><slot /></div>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item command="plan" :title="TIP" :disabled="movable < PLAN_MIN || running()">AI 排程：重排顺序、分出可并行的</el-dropdown-item>
        <el-dropdown-item command="auto" :title="AUTO_TIP">{{ auto ? '✓ ' : '' }}AI 调度：每次有变化都重排</el-dropdown-item>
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
