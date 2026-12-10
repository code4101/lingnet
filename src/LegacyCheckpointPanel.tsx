import { useEffect, useState } from 'react'
import { api } from './client.ts'
import type { LegacyContinuation, SessionRef } from './domain.ts'

const labels = { hold: '待人工核对', 'continue-thread': '续接原线程', 'new-thread': '换线程续流', 'retry-original': '重试原请求' }

export function LegacyCheckpointPanel({ target }: { target: SessionRef }) {
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState<LegacyContinuation>()
  const [error, setError] = useState('')
  const { ai, id } = target
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoaded(undefined)
    setError('')
    void api.legacyCheckpoint({ ai, id }, controller.signal).then(value => {
      if (!controller.signal.aborted) setLoaded(value)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => controller.abort()
  }, [ai, id, open])
  return <details className="legacy-checkpoint" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>旧版续流检查点</summary>
    {open && (error ? <p role="alert">{error}</p> : !loaded ? <p role="status">读取中…</p> : <>
      <p><strong>{labels[loaded.plan.action]}</strong>　{loaded.plan.reason}</p>
      <p>旧版运行编号　{loaded.checkpoint.runId}</p>
      {loaded.plan.nativeId && <p>续接线程　{loaded.plan.nativeId}</p>}
      {loaded.plan.action !== 'hold' && <p>{loaded.plan.includeOriginal ? '演练输入含原始请求' : '演练输入为续接指令'}
        {loaded.plan.includeAttachments ? '及附件' : ''}</p>}
      {loaded.plan.previewPrompt && <details><summary>演练输入</summary><p>{loaded.plan.previewPrompt}</p></details>}
      {loaded.checkpoint.prompt && <details><summary>原请求</summary><p>{loaded.checkpoint.prompt}</p></details>}
      {loaded.attachments.map(file => <a className="attachment" key={file.id} href={api.attachmentUrl(file)}>{file.name}</a>)}
    </>)}
  </details>
}
