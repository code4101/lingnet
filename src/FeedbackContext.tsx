import { useEffect, useState } from 'react'
import { api } from './client.ts'
import type { FeedbackSnapshot, SessionRef } from './domain.ts'

export function FeedbackContext({ session, message, comment }: { session: SessionRef; message: string; comment: string }) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<FeedbackSnapshot>()
  const [error, setError] = useState('')
  const { ai, id } = session
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setData(undefined)
    setError('')
    void api.feedbackSnapshot({ ai, id }, message, comment, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => controller.abort()
  }, [open, ai, id, message, comment])

  const passages = data && [
    ['上一轮回复', data.previous_answer],
    ['当时的提问', data.prompt !== data.text ? data.prompt : undefined],
    ['原消息', data.text],
    ['当时的回复', data.answer],
    ['下一轮提问', data.next_prompt],
  ]
  return <details className="feedback-context" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>反馈时的上下文</summary>
    {open && (error ? <p role="alert">{error}</p> : !data ? <p role="status">正在读取…</p> : <>
      <dl>
        {passages?.map(([label, text]) => text ? <div key={label}><dt>{label}</dt><dd>{text}</dd></div> : null)}
        {!!data.tools?.length && <div><dt>工具</dt><dd>{data.tools.join('、')}</dd></div>}
        {data.cwd && <div><dt>工作目录</dt><dd>{data.cwd}</dd></div>}
      </dl>
      {!passages?.some(([, text]) => !!text) && <p>原消息没有文字正文</p>}
    </>)}
  </details>
}
