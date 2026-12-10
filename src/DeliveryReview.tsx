import { useEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import type { DeliveryDecision, DeliveryEvidence, SessionRef } from './domain.ts'

const explanation: Record<DeliveryEvidence['checkpoint'], string> = {
  unverified: '没有可核实的送达记录。页面显示过消息，不等于运行器已收到。',
  undelivered: '旧版暂停快照和持久回执证明这条队列项尚未执行。恢复排队会保留原位置和时间设置。',
  'thread-created': '运行器创建过线程，但没有确认收到这条消息。',
  accepted: '运行器已确认收到，最后答复未保存。继续原任务时不会再发原消息。',
  final: '已有落盘的最终答复，可以直接保存，无需启动运行器。',
}
const labels: Record<DeliveryDecision, string> = {
  'retry-undelivered': '未送达，重新排队',
  'resume-delivered': '已送达，继续原任务',
  'save-final': '保存已记录的答复',
  'restore-queue': '恢复旧版排队',
  discard: '不再处理，移出队列',
}

export function DeliveryReview({ target, id, evidence, close, changed }: {
  target: SessionRef; id: string; evidence: DeliveryEvidence; close(): void; changed(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [decision, setDecision] = useState<DeliveryDecision>()
  const [confirmed, setConfirmed] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])

  async function save() {
    if (!decision || !confirmed || busy) return
    setBusy(true); setError('')
    try { await api.reconcileDelivery(target, id, decision, evidence.revision, note); changed(); close() }
    catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); setBusy(false); changed() }
  }

  return <dialog ref={dialog} className="folder-editor delivery-review" aria-labelledby="delivery-review-title" onCancel={event => {
    event.preventDefault(); if (!busy) close()
  }}><form onSubmit={event => { event.preventDefault(); void save() }}>
    <h2 id="delivery-review-title">核对投递</h2>
    <p>{explanation[evidence.checkpoint]}</p>
    {evidence.nativeId && <p className="delivery-native-id">原线程：<code>{evidence.nativeId}</code></p>}
    <fieldset><legend>处理方式</legend>
      {evidence.decisions.map(value => <label key={value}>
        <input type="radio" name="delivery-decision" value={value} checked={value === decision} disabled={busy}
          onChange={() => { setDecision(value); setConfirmed(false) }} />{labels[value]}
      </label>)}
    </fieldset>
    <label>核对备注（可选）<textarea rows={2} maxLength={1000} value={note} disabled={busy} onChange={event => setNote(event.target.value)} /></label>
    <label className="delivery-confirm"><input type="checkbox" checked={confirmed} disabled={busy || !decision}
      onChange={event => setConfirmed(event.target.checked)} />{decision === 'retry-undelivered' || decision === 'resume-delivered' || decision === 'restore-queue'
      ? '我已核对原实例，并确认它不会继续执行这条消息' : '我已核对记录，确认按所选方式处理'}</label>
    {error && <p role="alert">{error}</p>}
    <div className="folder-editor-actions">
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="submit" disabled={busy || !decision || !confirmed}>确认处理</button>
    </div>
  </form></dialog>
}
