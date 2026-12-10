import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import type { SessionRef } from './domain.ts'
import { triggerSettings, type SessionTrigger, type TriggerSchedule, type TriggerSettings } from './session-trigger.ts'

type TriggerEdit = { name: string; settings: TriggerSettings }
type Clock = {
  kind: TriggerSchedule['kind']; minutes: number; date: string; expression: string; timezone: string
}

function localDate(seconds: number) {
  const date = new Date(seconds * 1000)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
}

function readClock(schedule: TriggerSchedule): Clock {
  return {
    kind: schedule.kind,
    minutes: 'seconds' in schedule ? schedule.seconds / 60 : 30,
    date: localDate(schedule.kind === 'once' ? schedule.at : Date.now() / 1000),
    expression: schedule.kind === 'cron' ? schedule.expression : '0 */2 * * *',
    timezone: schedule.kind === 'cron' ? schedule.timezone : 'Asia/Shanghai',
  }
}

function writeClock({ kind, minutes, date, expression, timezone }: Clock): TriggerSchedule {
  if (kind === 'cron') return { kind, expression: expression.trim(), timezone: timezone.trim() }
  if (kind === 'event') return { kind }
  if (kind === 'once') return { kind, at: Date.parse(date) / 1000 }
  // 固定间隔不再单独配置起算时刻，直接从保存时刻开始计时。
  if (kind === 'interval') return { kind, anchor: Math.floor(Date.now() / 1000), seconds: minutes * 60 }
  return { kind, seconds: minutes * 60 }
}

function labelOf(message: string) {
  return message.trim().split('\n')[0]!.slice(0, 40) || '定时检查'
}

function fields(rule?: TriggerSettings, message?: string): TriggerSettings {
  if (rule) return triggerSettings(rule)
  const text = message?.trim() ?? ''
  return { label: text ? labelOf(text) : '定时检查', message: text, observer: '', event_template: '{reason}', enabled: true,
    schedule: { kind: 'idle', seconds: 1800 } }
}

export function SessionTriggerEditor({ target, source, message, schedule, scheduleOnly, close, changed }: {
  target: SessionRef; source?: SessionTrigger; message?: string; schedule?: TriggerSchedule
  /** 只调时间：隐藏消息与事件模板，保存时沿用原消息或入口带入的消息。 */
  scheduleOnly?: boolean; close(): void; changed(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState<TriggerEdit>(() => {
    const settings = fields(source, message)
    return { name: source?.name ?? crypto.randomUUID(), settings: schedule ? { ...settings, schedule } : settings }
  })
  const [clock, setClock] = useState(() => readClock(draft.settings.schedule))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  function update(patch: Partial<TriggerSettings>) {
    setDraft(previous => {
      const settings = { ...previous.settings, ...patch }
      // 不单独配置名称：消息第一行就是规则的展示名。
      if (patch.message !== undefined) settings.label = labelOf(patch.message)
      return { ...previous, settings }
    })
  }
  function copy(settings: TriggerSettings, nextClock = readClock(settings.schedule)) {
    // 副本默认暂停，避免保存后立即重复触发；启用/暂停只在卡片上操作。
    setDraft({ name: crypto.randomUUID(), settings: { ...fields(settings), label: labelOf(settings.message) + ' 副本', enabled: false } })
    setClock(nextClock)
  }
  async function save() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.saveTrigger(target, draft.name, { ...draft.settings, schedule: writeClock(clock) })
      changed()
      close()
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setBusy(false) }
  }
  const value = draft.settings
  return <dialog ref={dialog} className="folder-editor trigger-editor" aria-labelledby="trigger-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <h2 id="trigger-title">{scheduleOnly ? '调整时间规则' : '定时入队规则'}</h2>
      <label>时间规则<select value={clock.kind} onChange={event => setClock({ ...clock, kind: event.target.value as Clock['kind'] })}>
        <option value="idle">空闲后计时</option><option value="interval">固定间隔</option><option value="once">一次性时间</option>
        <option value="cron">日历周期（Cron）</option><option value="event">仅事件触发</option>
      </select></label>
      {(clock.kind === 'idle' || clock.kind === 'interval') && <label>间隔（分钟）
        <input type="number" min="1" max="10080" step="any" value={clock.minutes || ''} required
          onChange={event => setClock({ ...clock, minutes: Number(event.target.value) })} /></label>}
      {clock.kind === 'once' && <label>执行时刻（本地时间）
        <input type="datetime-local" step="1" value={clock.date} required onChange={event => setClock({ ...clock, date: event.target.value })} />
      </label>}
      {clock.kind === 'cron' && <>
        <label>Cron 表达式<input value={clock.expression} required maxLength={200}
          onChange={event => setClock({ ...clock, expression: event.target.value })} />
          <small>分 时 日 月 星期。星期使用 mon 到 sun。</small></label>
        <label>时区<input value={clock.timezone} required maxLength={100}
          onChange={event => setClock({ ...clock, timezone: event.target.value })} /></label>
      </>}
      {!scheduleOnly && <>
        <label>定时提交的消息<textarea rows={4} value={value.message} required maxLength={64000}
          onChange={event => update({ message: event.target.value })} /></label>
        {(value.observer || clock.kind === 'event') && <label>事件消息模板<textarea rows={2} value={value.event_template}
          onChange={event => update({ event_template: event.target.value })} required maxLength={64000} />
          <small>用 {'{reason}'} 放入事件详情。</small></label>}
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="folder-editor-actions">
        {source && !scheduleOnly && <button type="button" disabled={busy} onClick={() => copy(value, clock)}>复制为新规则</button>}
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
      </div>
    </form>
  </dialog>
}
