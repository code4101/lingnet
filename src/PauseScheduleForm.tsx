import { useEffect, useRef } from 'react'

export function localDate(value: number) {
  return new Date(value - new Date(value).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export function initialPauseSchedule(resumeAt: number | null) {
  return localDate(resumeAt ?? Math.ceil(Date.now() / 60_000) * 60_000)
}

export function scheduleTimestamp(value: string, previous?: number | null) {
  if (previous && value === localDate(previous)) return previous
  return value ? Date.parse(value) : null
}

export function PauseScheduleForm({ when, change, save, cancel, ready = true, busy, error, loading }: {
  when: string; change(value: string): void; save(): void; cancel(): void
  ready?: boolean; busy: boolean; error?: string; loading?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (ready) input.current?.focus() }, [ready])

  return <form className="pause-schedule" aria-label="暂停器预约" onSubmit={event => {
    event.preventDefault()
    if (ready && !busy) save()
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || busy) return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }}>
    <input ref={input} type="datetime-local" aria-label="预约继续时间" value={when} disabled={!ready || busy}
      onChange={event => change(event.currentTarget.value)} onKeyDown={event => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.currentTarget.form?.requestSubmit()
      }} />
    <button className="pause-schedule-save" type="submit" disabled={!ready || busy}>保存</button>
    <button type="button" disabled={busy} onClick={cancel}>取消</button>
    {loading && <span role="status">正在取得编辑保护…</span>}
    {error && <span className="queue-error" role="alert">{error}</span>}
  </form>
}
