import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { keyOf, type FolderRole, type SessionRef, type Viewer } from '../src/domain.ts'
import type { SessionTrigger, TriggerSchedule } from '../src/session-trigger.ts'
import { ServiceError } from './service-error.ts'
import { nextCron, parseCron } from './trigger-cron.ts'
import type { TriggerObservation } from './trigger-observers.ts'

export const sessionTriggerSchema = `
  CREATE TABLE IF NOT EXISTS session_triggers (
    name TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_trigger_session ON session_triggers(session);
  CREATE TABLE IF NOT EXISTS session_trigger_messages (
    item TEXT PRIMARY KEY REFERENCES queue(id) ON DELETE CASCADE, name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS session_trigger_cancellations (
    item TEXT PRIMARY KEY REFERENCES receipts(id), session TEXT NOT NULL REFERENCES sessions(key),
    name TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL, cancelled INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_trigger_cancellation_session ON session_trigger_cancellations(session);
`

export const triggerReceiptPrefix = 'session-trigger'

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ServiceError(422, '触发规则格式无效')
  return raw as Record<string, unknown>
}

export function triggerTime(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 8.64e12) {
    throw new ServiceError(422, '触发时间无效')
  }
  return raw
}

function requiredText(raw: unknown, max: number) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > max || raw.includes('\0')) {
    throw new ServiceError(422, '触发规则缺少有效名称或消息')
  }
  return raw
}

export function parseTriggerSchedule(raw: unknown): TriggerSchedule {
  const data = object(raw)
  if (data.kind === 'event') return { kind: 'event' }
  if (data.kind === 'once') return { kind: 'once', at: triggerTime(data.at) }
  if (data.kind === 'cron') {
    const expression = requiredText(data.expression, 200)
    const timezone = requiredText(data.timezone ?? 'Asia/Shanghai', 100)
    parseCron(expression, timezone)
    return { kind: 'cron', expression, timezone }
  }
  if (data.kind === 'idle' || data.kind === 'interval') {
    const seconds = triggerTime(data.seconds)
    if (seconds < 60 || seconds > 604800) throw new ServiceError(422, '触发间隔须在 1 分钟至 7 天之间')
    return data.kind === 'idle' ? { kind: 'idle', seconds } : { kind: 'interval', seconds, anchor: triggerTime(data.anchor) }
  }
  throw new ServiceError(422, '触发计划类型无效')
}

export function triggerDeadline(schedule: TriggerSchedule, now: number): number | null {
  if (schedule.kind === 'cron') return nextCron(schedule.expression, schedule.timezone, now)
  if (schedule.kind === 'idle') return now + schedule.seconds
  if (schedule.kind === 'once') return schedule.at
  if (schedule.kind === 'interval') {
    return schedule.anchor + Math.max(0, Math.floor((now - schedule.anchor) / schedule.seconds) + 1) * schedule.seconds
  }
  return null
}

function settings(value: unknown) {
  const input = object(value)
  const label = requiredText(input.label, 200).trim()
  const message = requiredText(input.message, 64_000)
  const event_template = requiredText(input.event_template ?? '{reason}', 64_000)
  const observer = input.observer ?? ''
  if (typeof observer !== 'string' || observer.length > 200 || observer.includes('\0') ||
      (observer.trim() && !event_template.includes('{reason}')) ||
      (input.enabled !== undefined && typeof input.enabled !== 'boolean')) throw new ServiceError(422, '触发规则设置无效')
  const schedule = parseTriggerSchedule(input.schedule ?? { kind: 'idle', seconds: input.interval_seconds ?? 1800 })
  return { label, message, event_template, observer: observer.trim(), enabled: input.enabled !== false, schedule }
}

export function newTrigger(name: string, target: SessionRef, body: unknown): SessionTrigger {
  const input = object(body)
  return { name: requiredText(name, 160), ai: target.ai, session_id: target.id, ...settings(input),
    ...(Array.isArray(input.history_sessions) ? { history_sessions: input.history_sessions.map(id => requiredText(id, 160)) } : {}),
    revision: 0, next_time: null, owner: 'configured' }
}

export function importedTrigger(target: SessionRef, value: unknown): SessionTrigger {
  const data = object(value)
  if (!Number.isSafeInteger(data.revision) || Number(data.revision) < 0 || typeof data.enabled !== 'boolean') {
    throw new ServiceError(422, '封存触发规则状态无效')
  }
  return { ...data, ...newTrigger(requiredText(data.name, 160), target, data),
    revision: Number(data.revision), next_time: data.next_time === null ? null : triggerTime(data.next_time),
    owner: typeof data.owner === 'string' ? data.owner : 'configured' }
}

export function triggerView(rule: SessionTrigger) {
  return { ...rule, next_check: rule.next_time, interval_seconds: 'seconds' in rule.schedule ? rule.schedule.seconds : 1800,
    mode: rule.observer ? 'engineering' : 'idle' }
}

export function triggerText(rule: SessionTrigger, reason?: string) {
  const text = reason === undefined ? rule.message : rule.event_template
    .replaceAll('{message}', () => rule.message).replaceAll('{reason}', () => reason)
  return text.replaceAll('{name}', () => rule.label)
    .replaceAll('{minutes}', String(('seconds' in rule.schedule ? rule.schedule.seconds : 1800) / 60))
}

export function saveTrigger(db: DatabaseSync, rule: SessionTrigger) {
  const target = { ai: rule.ai, id: rule.session_id }
  db.prepare(`INSERT INTO session_triggers VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET session=excluded.session,data=excluded.data`)
    .run(rule.name, keyOf(target), JSON.stringify(rule))
}

/** 保存触发规则时沿用的本机权限；只取规则实际写入的字段。 */
export type TriggerPermission = {
  nativePermission?: string | null
  approvalActor?: string | null
  approvalShared?: boolean
}

/** 触发规则只通过这组能力碰会话与队列；后续队列插件按同一接口替换实现。 */
export interface TriggerStoreHost {
  db: DatabaseSync
  atomic<T>(operation: () => T): T
  queueSession(target: SessionRef, viewer?: Viewer): void
  requireRole(target: SessionRef, minimum: FolderRole, viewer?: Viewer): void
  canReadRule(rule: SessionTrigger, viewer: Viewer): boolean
  renewalIdle(target: SessionRef): void
  renewalPending(session: string): boolean
  runtimeAvailable(target: SessionRef): boolean
  cancelPending(name: string, target?: SessionRef): void
  enqueue(rule: SessionTrigger, now: number, reason?: string, observed?: boolean): 'queued' | 'already_queued'
}

/** 触发规则的读写与调度入口；队列写入仍由宿主实现。 */
export class SessionTriggerStore {
  private readonly host: TriggerStoreHost
  constructor(host: TriggerStoreHost) {
    this.host = host
  }

  private rules(session?: string): SessionTrigger[] {
    const rows = session === undefined ? this.host.db.prepare('SELECT data FROM session_triggers ORDER BY name').all()
      : this.host.db.prepare('SELECT data FROM session_triggers WHERE session=? ORDER BY name').all(session)
    return rows.map(row => JSON.parse(String(row.data)) as SessionTrigger)
  }

  private find(target: SessionRef, name: string) {
    const value = this.host.db.prepare('SELECT data FROM session_triggers WHERE session=? AND name=?').get(keyOf(target), name)
    if (!value) throw new ServiceError(404, '触发规则不存在')
    return JSON.parse(String(value.data)) as SessionTrigger
  }

  list(target: SessionRef | undefined, viewer?: Viewer) {
    if (target) {
      this.host.requireRole(target, 'read', viewer)
      return this.rules(keyOf(target)).map(triggerView)
    }
    return this.rules().filter(rule => !viewer || this.host.canReadRule(rule, viewer)).map(triggerView)
  }

  save(target: SessionRef, name: string, body: unknown, viewer?: Viewer, now = Date.now() / 1000,
    permission?: TriggerPermission) {
    return this.host.atomic(() => {
      this.host.queueSession(target, viewer)
      const change = newTrigger(name, target, body)
      const previous = this.host.db.prepare('SELECT data FROM session_triggers WHERE name=?').get(name)
      const old = previous && JSON.parse(String(previous.data)) as SessionTrigger | undefined
      if (old) this.host.requireRole({ ai: old.ai, id: old.session_id }, 'edit', viewer)
      const sameTarget = old && old.ai === target.ai && old.session_id === target.id
      const sameSchedule = sameTarget && isDeepStrictEqual(old.schedule, change.schedule)
      const samePlan = sameSchedule && (old.schedule.kind === 'once' ||
        (old.enabled === change.enabled && old.observer === change.observer))
      if (!change.enabled || (old && !sameTarget)) this.host.cancelPending(name, old && { ai: old.ai, id: old.session_id })
      // 运行权限跟随本次保存者：非所有者保存会清空上下文，避免他人改写消息后沿用原权限执行。
      const rule: SessionTrigger = { ...old, ...change, revision: (old?.revision ?? 0) + 1,
        next_time: samePlan ? old.next_time : triggerDeadline(change.schedule, now),
        owner: samePlan ? old.owner : 'configured', held: undefined,
        native_permission: permission?.nativePermission ?? null,
        approval_actor: permission?.approvalActor ?? null,
        approval_shared: !!permission?.approvalShared }
      saveTrigger(this.host.db, rule)
      return triggerView(rule)
    })
  }

  remove(target: SessionRef, name: string, viewer?: Viewer) {
    this.host.atomic(() => {
      this.host.queueSession(target, viewer)
      this.find(target, name)
      this.host.cancelPending(name, target)
      this.host.db.prepare('DELETE FROM session_triggers WHERE name=?').run(name)
    })
  }

  plan(target: SessionRef, name: string, at: unknown, revision: unknown, viewer?: Viewer) {
    return this.host.atomic(() => {
      this.host.queueSession(target, viewer)
      const rule = this.find(target, name)
      if (rule.revision !== revision) throw new ServiceError(409, '时间计划已更新，请读取最新版本后重新计算')
      const updated = { ...rule, next_time: at === null ? null : triggerTime(at), revision: rule.revision + 1 }
      saveTrigger(this.host.db, updated)
      return triggerView(updated)
    })
  }

  wake(target: SessionRef, name: string, reason: unknown, viewer?: Viewer, now = Date.now() / 1000) {
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 64_000)) throw new ServiceError(422, '触发原因无效')
    return this.host.atomic(() => {
      this.host.requireRole(target, 'edit', viewer)
      this.host.renewalIdle(target)
      const rule = this.find(target, name)
      if (!rule.enabled) throw new ServiceError(409, '规则已暂停')
      if (rule.held) throw new ServiceError(409, '备份恢复后的规则需要重新保存再唤醒')
      const state = this.host.runtimeAvailable(target) ? this.host.enqueue(rule, now, reason) : 'archived'
      return { session_id: target.id, state }
    })
  }

  /** 归档会话时暂停规则并撤回尚未投递的唤醒。 */
  suspend(target: SessionRef) {
    this.host.atomic(() => {
      for (const rule of this.rules(keyOf(target))) {
        if (!rule.enabled) continue
        this.host.cancelPending(rule.name, target)
        saveTrigger(this.host.db, { ...rule, enabled: false, revision: rule.revision + 1 })
      }
    })
  }

  /** 扫描到期规则：同步所有者状态、观察外部条件，并在空闲时入队。 */
  tick(nowMs: number, available: (target: SessionRef) => boolean,
    observe?: (name: string) => { due: number; facts?: TriggerObservation }) {
    return this.host.atomic(() => {
      const now = nowMs / 1000
      let due: number | undefined
      const changed = new Map<string, SessionRef>()
      const revisit = (after: number) => { due = Math.min(due ?? Infinity, after) }
      for (let rule of this.rules()) {
        const target = { ai: rule.ai, id: rule.session_id }
        if (!rule.enabled || rule.held || !available(target)) continue
        const key = keyOf(target)
        if (!this.host.runtimeAvailable(target) || this.host.renewalPending(key) ||
          this.host.db.prepare('SELECT 1 FROM queue_pauses WHERE session=?').get(key)) continue
        const row = this.host.db.prepare("SELECT state FROM queue WHERE session=? ORDER BY (state='running') DESC LIMIT 1").get(key)
        let owner = row?.state === 'running' ? 'agent' : row ? 'queue' : 'idle'
        if (rule.observer && owner !== 'agent') {
          const observation = observe?.(rule.observer)
          if (observation) revisit(observation.due)
          const facts = observation?.facts
          if (!facts || facts.busy) owner = 'blocked'
          else if (facts.error) {
            const previous = rule.observed_error as { reason?: string; queued_at?: number } | undefined
            const interval = 'seconds' in rule.schedule ? rule.schedule.seconds : 1800
            const retry = typeof previous?.queued_at === 'number' && previous.reason === facts.error
              ? previous.queued_at + interval : 0
            if (now >= retry) {
              if (this.host.enqueue(rule, now, facts.error, true) === 'queued') changed.set(key, target)
              continue
            }
            revisit(retry * 1000)
            owner = 'blocked'
          } else {
            if (rule.observed_error) {
              rule = { ...rule, observed_error: null, revision: rule.revision + 1 }
              saveTrigger(this.host.db, rule)
              changed.set(key, target)
            }
            if (!(facts.eligible ?? facts.engineering)) owner = 'blocked'
            else if (!row) owner = 'engineering'
          }
        }
        if (rule.owner !== owner) {
          rule = { ...rule, owner, revision: rule.revision + 1,
            next_time: rule.schedule.kind === 'idle'
              ? ['idle', 'engineering'].includes(owner) ? rule.next_time ?? triggerDeadline(rule.schedule, now) : null : rule.next_time }
          saveTrigger(this.host.db, rule)
          changed.set(key, target)
        }
        if (!['idle', 'engineering'].includes(owner) || rule.next_time === null) continue
        if (rule.next_time <= now) {
          if (this.host.enqueue(rule, now) === 'queued') changed.set(key, target)
        } else revisit(rule.next_time * 1000)
      }
      return { changed: [...changed.values()], due }
    })
  }
}
