import { useState, type FormEvent } from 'react'
import type { TurnQuestionAnswers, TurnQuestionRequest } from './domain.ts'

export function TurnQuestionCard({ request, answer }: {
  request: TurnQuestionRequest
  answer?: (answers: TurnQuestionAnswers | null) => Promise<boolean>
}) {
  const [choices, choose] = useState<Record<string, string>>(() => Object.fromEntries(request.questions.map(question => [question.id, ''])))
  const [sending, setSending] = useState(false)

  async function send(answers: TurnQuestionAnswers | null) {
    if (!answer || sending) return
    setSending(true)
    try { await answer(answers) }
    finally { setSending(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const values = Object.fromEntries(request.questions.map(question => {
      const selection = choices[question.id]
      const option = selection && selection !== 'other' ? question.options[Number(selection)] : undefined
      return [question.id, option?.label ?? String(fields.get(question.id) ?? '')]
    }))
    void send(values)
  }

  return <section className="tool-approval turn-questions" aria-label="本轮提问">
    <form onSubmit={submit}>
      {request.questions.map(question => {
        const selection = choices[question.id]
        const selected = selection && selection !== 'other' ? question.options[Number(selection)] : undefined
        return <fieldset key={question.id} disabled={sending || !answer}>
          <legend>{question.header || question.question}</legend>
          {question.header && <p>{question.question}</p>}
          {!!question.options.length && <select required aria-label={question.question} value={selection}
            onChange={event => choose(current => ({ ...current, [question.id]: event.target.value }))}>
            <option value="">请选择</option>
            {question.options.map((option, index) => <option key={option.label} value={index}>{option.label}</option>)}
            {question.isOther && <option value="other">其他</option>}
          </select>}
          {selected && selected.description && <small>{selected.description}</small>}
          {(!question.options.length || selection === 'other') && <input required maxLength={4096}
            name={question.id} type={question.isSecret ? 'password' : 'text'} autoComplete={question.isSecret ? 'off' : undefined}
            aria-label={selection === 'other' ? question.question + '（其他）' : question.question} />}
        </fieldset>
      })}
      {answer && <div className="working">
        <button type="button" disabled={sending} onClick={() => void send(null)}>跳过提问</button>
        <button type="submit" disabled={sending}>提交回答</button>
      </div>}
    </form>
  </section>
}
