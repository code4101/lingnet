import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PauseIcon } from './PauseIcon.tsx'
import { api, RequestError } from './client.ts'
import type { Session } from './domain.ts'
import { terminalComposer, terminalComposerScope, type PendingTerminalInput } from './local-drafts.ts'
import type { TerminalScreenView } from './terminal-choice.ts'

export function TerminalActions({ session, owner, display, displayError, refresh, showScreen }: {
  session: Session; owner?: string; display?: TerminalScreenView; displayError?: string; refresh(): void; showScreen(): void
}) {
  const scope = terminalComposerScope(session, owner)
  const [pending, setPending] = useState<PendingTerminalInput>()
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [answered, setAnswered] = useState<string>()
  const writing = useRef(false)
  const raw = useRef<HTMLPreElement>(null)
  const state = display?.state ?? session.terminalState ?? (session.status === 'busy' ? 'running' : 'idle')
  const choice = state === 'waiting' ? display?.choice : undefined

  useEffect(() => {
    let current = true
    const unsubscribe = terminalComposer.subscribe(scope, setPending)
    void terminalComposer.read(scope).then(value => {
      if (current) { setPending(value.pending); setReady(true) }
    }).catch(() => {
      if (current) setError('无法读取本浏览器的终端待发输入')
    })
    return () => { current = false; unsubscribe() }
  }, [scope])
  useLayoutEffect(() => {
    if (raw.current) raw.current.scrollTop = raw.current.scrollHeight
  }, [display, choice])

  async function press(key: string, token?: string) {
    if (!ready || writing.current || pending || (token && token === answered)) return
    writing.current = true
    setBusy(true)
    setError('')
    const id = crypto.randomUUID()
    const input = token ? { key, choice: token } : { key }
    try {
      const request = await terminalComposer.begin(scope, { id, input, files: [] })
      if (request.id !== id) return
      try { await api.terminalInput(session, id, input) }
      catch (failure) {
        if (failure instanceof RequestError && [400, 403, 404, 412, 422].includes(failure.status)) {
          await terminalComposer.settle(scope, id, false)
        }
        throw failure
      }
      if (token) setAnswered(token)
      await terminalComposer.settle(scope, id, true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '终端按键未能提交')
    } finally {
      refresh()
      writing.current = false
      setBusy(false)
    }
  }

  if (state === 'idle' && !pending && !error) return null
  const unavailable = !ready || busy || !!pending
  return <section className="terminal-actions" aria-label="终端运行状态">
    {state !== 'idle' && <div className="working">
      <i className="spinner" aria-hidden="true" />
      <span role="status">{state === 'waiting' ? '等你确认' : state === 'shell' ? '在跑命令' : '工作中'}</span>
      <button type="button" title="打断（同终端里按 Esc）" aria-label="停止" disabled={unavailable}
        onClick={() => void press('esc')}><PauseIcon /></button>
    </div>}
    {choice && <div className="terminal-choice" role="group" aria-label="终端等待选择">
      {choice.question && <p>{choice.question}</p>}
      <div>{choice.options.map(option => <button type="button" key={option.key} aria-pressed={option.selected}
        disabled={unavailable || answered === choice.token}
        onClick={() => void press(option.key, choice.token)}>{option.label}</button>)}</div>
    </div>}
    {state === 'waiting' && !choice && display?.text && <pre ref={raw} className="terminal-choice-screen">{display.text}</pre>}
    {state === 'waiting' && !display?.text &&
      <p role={displayError ? 'alert' : 'status'}>{displayError || '正在读取终端屏幕'}</p>}
    {error && <p className="composer-notice terminal-actions-notice" role="alert">{error}</p>}
    {pending && !busy && <button type="button" className="plain" onClick={showScreen}>核对待发输入</button>}
  </section>
}
