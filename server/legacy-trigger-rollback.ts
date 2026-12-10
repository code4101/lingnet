import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'
import type { SessionTrigger } from '../src/session-trigger.ts'
import { importedTrigger } from './session-triggers.ts'

function trigger(value: Record<string, unknown>) {
  if (!harnesses.includes(value.ai as SessionRef['ai']) || typeof value.session_id !== 'string') {
    throw new Error('触发规则缺少有效的回切会话')
  }
  const { rollback_record: _, ...stored } = value
  return importedTrigger({ ai: value.ai as SessionRef['ai'], id: value.session_id }, stored)
}

function portable(rule: SessionTrigger) {
  const { name, ai, session_id, label, message, event_template, observer, enabled, schedule, revision, next_time,
    owner, last_triggered_at, last_reason, observed_error, acknowledged_stop } = rule
  return { name, ai, session_id, label, message, event_template, observer, enabled: enabled && !rule.held,
    schedule, revision, next_time, owner: owner ?? 'configured', history_sessions: rule.history_sessions ?? [],
    last_triggered_at, last_reason, observed_error, acknowledged_stop }
}

/** Compare rule state with the original sealed mirror, not the pre-trigger ACL candidate. */
export function projectLegacyTriggerChanges(db: DatabaseSync, sealed: readonly Record<string, unknown>[]) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_triggers'").get()
  const current = new Map<string, SessionTrigger>()
  if (exists) {
    for (const row of db.prepare('SELECT name,session,data FROM session_triggers ORDER BY name').iterate()) {
      const rule = trigger(JSON.parse(String(row.data)))
      if (rule.name !== row.name || keyOf({ ai: rule.ai, id: rule.session_id }) !== row.session) {
        throw new Error('触发规则与原生表的绑定不符')
      }
      current.set(rule.name, rule)
    }
  }
  const before = new Map(sealed.map(value => [trigger(value).name, value]))
  if (before.size !== sealed.length) throw new Error('旧版触发规则基线有重复名称')
  const unsettled = exists && db.prepare(`SELECT 1 FROM session_trigger_messages t JOIN queue q ON q.id=t.item
    LEFT JOIN native_attempts a ON a.id=q.id WHERE t.name=? AND (q.state<>'pending' OR a.id IS NOT NULL)`)
  return [...new Set([...before.keys(), ...current.keys()])].sort().flatMap(name => {
    const prior = before.get(name)
    const rule = current.get(name)
    const next = rule ? portable(rule) : null
    if (prior && isDeepStrictEqual(portable(trigger(prior)), next)) return []
    const expected = prior?.rollback_record ?? null
    if (prior && (!expected || typeof expected !== 'object' || Array.isArray(expected) ||
        (expected as Record<string, unknown>).name !== name)) {
      throw new Error('触发规则缺少原始封存记录：' + name)
    }
    if (unsettled && unsettled.get(name)) throw new Error('触发规则仍有待核对的投递：' + name)
    return [{ name, expected, current: next }]
  })
}
