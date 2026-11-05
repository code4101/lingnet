<script setup lang="ts">
/** 会话右侧状态格：运行中转圈、等审批闪红点、未读数，其余显示最后活动时间（前缀红点=API 报错中断，蓝点=跑完没看）。
 *  电脑侧栏和会话下拉共用。颜色取外层 --ai 变量。 */
import type { Session } from './api'
import { spinTokens } from './spinSpeed'

defineProps<{ s: Session }>()

const running = (s: Session) => s.status === 'busy' || s.status === 'shell'
/** 转圈：固定留白半圈，另外半圈按代理数 n 等分成 n 段弧；转速按平均吐 token 速度，每 spinTokens 个 token 一圈（会话栏设置，0.3～4 秒）。 */
const SPIN_R = 4.25
const SPIN_C = 2 * Math.PI * SPIN_R
function spinDash(s: Session) {
  const seg = (SPIN_C / (2 * Math.max(1, s.agents ?? 1))).toFixed(2)
  return `${seg} ${seg}`
}
function spinStyle(s: Session) {
  const rate = s.tokens_per_sec ?? 0
  // 最近一分钟没出 token 就停住不转，弧段还在表示仍在运行
  if (rate <= 0) return { animationPlayState: 'paused' }
  return { animationDuration: `${Math.min(4, Math.max(0.3, spinTokens.value / rate)).toFixed(2)}s` }
}
const spinTip = (s: Session) => [`${s.agents ?? 1} 个代理在跑（${s.agents ?? 1} 段弧）`,
  s.tokens_per_sec ? `平均约 ${s.tokens_per_sec} tokens/秒，每 ${spinTokens.value} 个 token 转一圈` : '最近一分钟没出 token，暂停不转'].join('\n')
/** 今天 时:分，本周内 周一16:40，更早 月-日 时:分，跨年再加年。 */
function shortStamp(ms: number) {
  if (!ms) return ''
  const d = new Date(ms), now = new Date(), pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return time
  // 本周（周一到周日）内的写星期几，更早的写日期，免得上周一和本周一混淆
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7)
  if (d >= monday) return `周${'日一二三四五六'[d.getDay()]}${time}`
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`
  return d.getFullYear() === now.getFullYear() ? day : `${String(d.getFullYear()).slice(2)}-${day}`
}
</script>

<template>
  <span class="state" :class="s.status">
    <svg v-if="running(s)" class="spin" viewBox="0 0 12 12" :style="spinStyle(s)"><title>{{ spinTip(s) }}</title><circle cx="6" cy="6" :r="SPIN_R" :stroke-dasharray="spinDash(s)" /></svg>
    <span v-else-if="s.status === 'waiting'" class="ask" />
    <span v-else-if="s.unread" class="badge">{{ s.unread }}</span>
    <template v-else><span v-if="s.failed" class="failed" title="最近一轮因 API 报错中断，等「继续」" /><span v-else-if="s.unseen" class="unseen" title="跑完了还没看" />{{ shortStamp(s.updated_at) }}</template>
  </span>
</template>

<style scoped>
/* 定宽右对齐：时间、转圈、等审批共用一格 */
.state { flex: none; min-width: 34px; white-space: nowrap; display: flex; justify-content: flex-end; align-items: center; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--ai, #a8abb2); }
.state.closed { opacity: .55; }
.unseen { flex: none; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: #409eff; }
.failed { flex: none; width: 7px; height: 7px; margin-right: 4px; border-radius: 50%; background: #f56c6c; }
.badge { min-width: 14px; padding: 0 4px; border-radius: 7px; background: #f56c6c; color: #fff; font-size: 10px; line-height: 14px; text-align: center; }
.spin { width: 11px; height: 11px; animation: spin 4s linear infinite; }
.spin circle { fill: none; stroke: var(--ai, #409eff); stroke-width: 1.5; }
.ask { width: 7px; height: 7px; border-radius: 50%; background: #f56c6c; animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35 } }
@keyframes spin { to { transform: rotate(360deg) } }
</style>
