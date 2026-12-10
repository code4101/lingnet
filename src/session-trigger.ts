import type { SessionRef } from './domain.ts'
import { formatStamp } from './session-display.ts'

export type TriggerSchedule = { kind: 'idle'; seconds: number } | { kind: 'interval'; seconds: number; anchor: number } |
  { kind: 'once'; at: number } | { kind: 'event' } | { kind: 'cron'; expression: string; timezone: string }

export interface TriggerSettings {
  label: string; message: string; event_template: string; observer: string
  enabled: boolean; schedule: TriggerSchedule
}

export interface SessionTrigger extends Record<string, unknown>, TriggerSettings {
  name: string; ai: SessionRef['ai']; session_id: string
  revision: number; next_time: number | null
  owner?: string; held?: boolean; last_triggered_at?: number
  /** 保存规则时的运行权限上下文；仅所有者默认档会记录，避免自动触发丢失发送者身份。 */
  native_permission?: string | null; approval_actor?: string | null; approval_shared?: boolean
}

/** 只保留可写字段，避免把 revision、next_time 等运行态回传给保存接口。 */
export function triggerSettings(rule: TriggerSettings): TriggerSettings {
  return { label: rule.label, message: rule.message, observer: rule.observer,
    event_template: rule.event_template, enabled: rule.enabled, schedule: rule.schedule }
}

/** 规则当前所处的调度状态，队列行与卡片面板共用。 */
export function triggerStatus(rule: SessionTrigger) {
  if (!rule.enabled) return '已暂停'
  if (rule.held) return '待恢复'
  if (rule.schedule.kind === 'idle' && ['agent', 'queue', 'queued'].includes(rule.owner ?? '')) return '待空闲'
  if (rule.next_time !== null) return formatStamp(rule.next_time * 1000)
  if (rule.schedule.kind === 'event') return '等待事件'
  return rule.schedule.kind === 'once' ? '已触发' : '待触发'
}

/** 展示用文案：把循环参数填回消息模板。 */
export function triggerMessage(rule: Pick<SessionTrigger, 'label' | 'message' | 'schedule'>) {
  const minutes = ('seconds' in rule.schedule ? rule.schedule.seconds : 1800) / 60
  return rule.message.replaceAll('{name}', () => rule.label).replaceAll('{minutes}', String(minutes))
}
