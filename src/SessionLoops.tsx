import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Play, Plus, X } from 'lucide-react'
import { api } from './client.ts'
import { ComposerSelect } from './ComposerSelect.tsx'
import { PauseIcon } from './PauseIcon.tsx'
import type { SessionRef } from './domain.ts'
import { triggerMessage, triggerSettings, triggerStatus, type SessionTrigger, type TriggerSchedule } from './session-trigger.ts'
import { ToolCloseButton, ToolPanel } from './tool-panel.tsx'

const unitSeconds = { minutes: 60, hours: 3600, days: 86400 } as const
type Unit = keyof typeof unitSeconds
const unitNames: Record<Unit, string> = { minutes: '分钟', hours: '小时', days: '天' }
const unitOptions = (Object.keys(unitSeconds) as Unit[]).map(value => ({ value, label: unitNames[value] }))

function span(seconds: number) {
  // 1 天仍读作 24 小时，多天才折成天。
  if (seconds === 86400) return '24 小时'
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${Math.round(seconds)} 秒`
}

function cadence(schedule: TriggerSchedule) {
  if (schedule.kind === 'interval') return `每 ${span(schedule.seconds)}`
  if (schedule.kind === 'idle') return `空闲后每 ${span(schedule.seconds)}`
  if (schedule.kind === 'cron') return `日历 ${schedule.expression}`
  if (schedule.kind === 'once') return `一次 ${new Date(schedule.at * 1000).toLocaleString()}`
  return '事件触发'
}

type Draft = {
  name: string; anchor?: number; message: string
  amount: number; unit: Unit; enabled: boolean
}

/** 打开规则编辑器时的入口参数：双击「每」只调时间，双击卡片保留完整编辑。 */
export type TriggerOpen = {
  source?: SessionTrigger; message?: string; schedule?: TriggerSchedule; scheduleOnly?: boolean
}

/** 间隔直接写成「每 2 小时」：双击数字或单位就地修改，双击「每」换触发规则。 */
function IntervalLine({ amount, unit, disabled, change, editRule }: {
  amount: number; unit: Unit; disabled?: boolean; change(next: Partial<Draft>): void; editRule?(): void
}) {
  const [editing, setEditing] = useState<'amount' | 'unit'>()
  const field = useRef<HTMLInputElement>(null)
  const minimum = 60 / unitSeconds[unit]
  const maximum = 604800 / unitSeconds[unit]
  useEffect(() => { if (editing === 'amount') field.current?.select() }, [editing])

  function commit(raw: string) {
    const value = Number(raw)
    setEditing(undefined)
    if (!Number.isFinite(value) || value < minimum || value > maximum) return
    change({ amount: value })
  }
  // 键盘同样能进入修改，Enter 或空格打开对应输入。
  function open(event: KeyboardEvent<HTMLElement>, next: 'amount' | 'unit') {
    if (disabled || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    setEditing(next)
  }

  return <div className="loop-schedule">
    {editRule
      ? <button type="button" className="loop-edit" disabled={disabled} aria-label="修改触发规则"
          onDoubleClick={editRule} onKeyDown={event => {
            if (disabled || (event.key !== 'Enter' && event.key !== ' ')) return
            event.preventDefault()
            editRule()
          }}>每</button>
      : <span>每</span>}
    {editing === 'amount'
      ? <input ref={field} className="loop-amount" type="number" inputMode="decimal" step="any" autoFocus
          min={minimum} max={maximum} aria-label="间隔数值" defaultValue={amount || ''} disabled={disabled}
          onBlur={event => commit(event.currentTarget.value)} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() }
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              event.currentTarget.value = String(amount)
              event.currentTarget.blur()
            }
          }} />
      : <button type="button" className="loop-edit" disabled={disabled} aria-label={`间隔数值 ${amount}`}
          onDoubleClick={() => setEditing('amount')} onKeyDown={event => open(event, 'amount')}>{amount}</button>}
    {editing === 'unit'
      ? <span className="loop-unit-select" onBlur={event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          setEditing(undefined)
        }}><ComposerSelect label="间隔单位" value={unit} options={unitOptions} disabled={disabled} openOnMount
          change={next => change({ unit: next as Unit })} done={() => setEditing(undefined)} /></span>
      : <button type="button" className="loop-edit" disabled={disabled} aria-label={`间隔单位 ${unitNames[unit]}`}
          onDoubleClick={() => setEditing('unit')} onKeyDown={event => open(event, 'unit')}>{unitNames[unit]}</button>}
  </div>
}

function draftOf(rule?: SessionTrigger): Draft {
  if (rule?.schedule.kind === 'interval') {
    const { seconds, anchor } = rule.schedule
    const unit: Unit = seconds % 86400 === 0 ? 'days' : seconds % 3600 === 0 ? 'hours' : 'minutes'
    return { name: rule.name, anchor, message: rule.message,
      amount: seconds / unitSeconds[unit], unit, enabled: rule.enabled }
  }
  return { name: crypto.randomUUID(), message: '', amount: 2, unit: 'hours', enabled: true }
}

export function SessionLoops({ target, rules, writable, mutate, advanced, close }: {
  target: SessionRef; rules: SessionTrigger[]; writable: boolean
  mutate(operation: () => Promise<unknown>): Promise<boolean>
  advanced?(request: TriggerOpen): void; close(): void
}) {
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ordered = useMemo(() => [...rules].sort((left, right) =>
    (left.next_time ?? Infinity) - (right.next_time ?? Infinity)), [rules])
  const editing = draft && rules.some(rule => rule.name === draft.name) ? draft : undefined

  function edit(rule: SessionTrigger) {
    if (!writable) return
    if (rule.schedule.kind !== 'interval') { advanced?.({ source: rule }); return }
    setError('')
    setDraft(draftOf(rule))
  }
  function create() {
    if (!writable) return
    setError('')
    setDraft(draftOf())
  }
  async function save(event?: FormEvent) {
    event?.preventDefault()
    if (!draft || busy) return
    const message = draft.message.trim()
    const seconds = Math.round(draft.amount * unitSeconds[draft.unit])
    if (!message) { setError('请输入要发送的消息'); return }
    if (!Number.isFinite(seconds) || seconds < 60 || seconds > 604800) { setError('间隔需在 1 分钟到 7 天之间'); return }
    setBusy(true)
    setError('')
    const saved = await mutate(() => api.saveTrigger(target, draft.name, {
      label: message.split('\n')[0]!.slice(0, 40),
      message,
      observer: '',
      event_template: '{reason}',
      enabled: draft.enabled,
      schedule: { kind: 'interval', seconds, anchor: draft.anchor ?? Math.floor(Date.now() / 1000) },
    }))
    setBusy(false)
    if (saved) setDraft(undefined)
  }
  async function change(rule: SessionTrigger, action: 'toggle' | 'remove') {
    if (busy) return
    setBusy(true)
    await mutate(() => action === 'remove' ? api.removeTrigger(target, rule.name)
      : api.saveTrigger(target, rule.name, { ...triggerSettings(rule), enabled: rule.held || !rule.enabled }))
    setBusy(false)
    if (action === 'remove' && draft?.name === rule.name) setDraft(undefined)
  }

  function editor(key: string, existing?: SessionTrigger) {
    return <form key={key} className="inline-editor loop-editor" aria-label={existing ? '编辑循环任务' : '新建循环任务'}
      onSubmit={event => void save(event)} onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!busy) setDraft(undefined)
      }}>
      <textarea rows={5} autoFocus maxLength={64000} readOnly={busy} aria-label="消息" value={draft?.message ?? ''}
        placeholder="例如：检查 lingnet 中绑定本地配置的模块，选一个解耦；不存在则本轮跳过。"
        onChange={event => setDraft(current => current && { ...current, message: event.target.value })} />
      {error && <p role="alert" className="note-error">{error}</p>}
      <div className="loop-editor-row">
        <IntervalLine amount={draft?.amount ?? 0} unit={draft?.unit ?? 'hours'} disabled={busy}
          change={next => setDraft(current => current && { ...current, ...next })}
          editRule={advanced ? () => {
            const message = draft?.message.trim()
            const schedule: TriggerSchedule | undefined = draft
              ? { kind: 'interval', seconds: Math.round(draft.amount * unitSeconds[draft.unit]), anchor: draft.anchor ?? Math.floor(Date.now() / 1000) }
              : undefined
            setDraft(undefined)
            // 已有消息时只调时间；还没写消息才保留完整编辑，避免重复显示提示词。
            advanced({ source: existing, message: existing ? undefined : message || undefined,
              schedule: existing ? undefined : schedule, scheduleOnly: !!existing || !!message })
          } : undefined} />
        <div className="inline-editor-actions">
          <button type="button" disabled={busy} onClick={() => { setDraft(undefined); setError('') }}>取消</button>
          <button type="submit" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </div>
    </form>
  }

  function card(rule: SessionTrigger) {
    const paused = !rule.enabled || rule.held
    const status = triggerStatus(rule)
    const state = rule.enabled && !rule.held && rule.next_time !== null ? `下次 ${status}` : status
    return <article key={rule.name} className="tool-card loop-card" data-paused={paused || undefined} tabIndex={0}
      onDoubleClick={() => edit(rule)} onKeyDown={event => {
        if (event.target !== event.currentTarget || busy || event.repeat) return
        if (event.key === 'Enter') { event.preventDefault(); edit(rule) }
        if (event.key === 'Delete' && writable) { event.preventDefault(); void change(rule, 'remove') }
      }}>
      <div className="loop-head">
        <span className="loop-cadence">{cadence(rule.schedule)}</span>
        <span className="loop-status">{state}</span>
        {writable && <span className="loop-actions">
          <button type="button" className="icon" disabled={busy} aria-label={`${paused ? '恢复' : '暂停'}${rule.label}`}
            title={paused ? '恢复' : '暂停'} onClick={() => void change(rule, 'toggle')}>{paused ? <Play size={14} /> : <PauseIcon size={14} />}</button>
          <button type="button" className="icon" disabled={busy} aria-label={`删除${rule.label}`}
            title="删除" onClick={() => void change(rule, 'remove')}><X size={14} /></button>
        </span>}
      </div>
      <p className="loop-message">{triggerMessage(rule)}</p>
    </article>
  }

  return <ToolPanel title="循环任务" bodyClassName="tools-content loops"
    action={<span className="loop-header-actions">
      {writable && <button type="button" className="icon" aria-label="新建循环任务" title="新建循环任务" onClick={create}><Plus size={16} /></button>}
      <ToolCloseButton close={close} />
    </span>}>
      {draft && !editing && editor('loop-new')}
      {ordered.map(rule => draft?.name === rule.name ? editor(rule.name, rule) : card(rule))}
      {!rules.length && !draft &&
        <p className="aside-empty">还没有循环任务。新建一张卡片，按间隔把消息送进当前会话队列。</p>}
  </ToolPanel>
}
