import { useCallback, useEffect, useRef, useState } from 'react'
import { api, RequestError } from './client.ts'
import type { QueueItem, SessionRef } from './domain.ts'
import { queuedEdits, type LocalQueueEdit, type QueueEditJournal, type SavedQueueEdit } from './local-drafts.ts'
import { rememberLocalAttachments } from './local-attachments.ts'

function LocalFile({ file }: { file: File }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    const address = URL.createObjectURL(file)
    setUrl(address)
    return () => URL.revokeObjectURL(address)
  }, [file])
  return <a href={url} download={file.name}>{file.name}</a>
}

interface RecoveryProps<Edit extends LocalQueueEdit> {
  scope: string; target: SessionRef; queue: Pick<QueueItem, 'id' | 'text' | 'editable'>[]
  editing?: string; writable: boolean; online: boolean
  restore(edit: Edit): void; changed(target: SessionRef): void
}

const webEditRecovery = {
  journal: queuedEdits,
  save(target: SessionRef, edit: SavedQueueEdit) {
    const { token, text, retain, files, notBefore, revision } = edit
    rememberLocalAttachments(files)
    return api.saveQueueEdit(target, edit.item, { token, text, retain, files, notBefore, revision })
  },
  release: (target: SessionRef, edit: SavedQueueEdit) => api.cancelQueueEdit(target, edit.item, edit.token),
  originalFiles: (edit: SavedQueueEdit) => edit.originalAttachments.filter(file => edit.retain.includes(file.id)).map(file => file.name),
}

export function QueueEditRecovery(props: RecoveryProps<SavedQueueEdit>) {
  return <QueueEditRecoveryView {...props} {...webEditRecovery} />
}

export function QueueEditRecoveryView<Edit extends LocalQueueEdit>({ scope, target, queue, editing, writable, online,
  restore, changed, journal, save, release, originalFiles }: RecoveryProps<Edit> & {
  journal: QueueEditJournal<Edit>
  save(target: SessionRef, edit: Edit): Promise<unknown>
  release(target: SessionRef, edit: Edit): Promise<unknown>
  originalFiles(edit: Edit): string[]
}) {
  const { ai, id } = target
  const [drafts, setDrafts] = useState<Edit[]>([])
  const [status, setStatus] = useState<Record<string, 'sending' | 'blocked' | 'waiting'>>({})
  const [review, setReview] = useState<string>()
  const running = useRef(new Set<string>())
  const conflicts = useRef(new Set<string>())
  const readRevision = useRef(0)
  const editingItem = useRef(editing)
  editingItem.current = editing
  const waiting = writable && drafts.some(edit => edit.item !== editing && status[edit.operation] !== 'blocked')

  const load = useCallback(async () => {
    const revision = ++readRevision.current
    const items = await journal.list(scope, { ai, id })
    if (readRevision.current === revision) setDrafts(items)
    return items
  }, [ai, id, scope, journal])
  const retry = useCallback(async (edit: Edit) => {
    if (!writable || editingItem.current === edit.item || running.current.has(edit.item) || conflicts.current.has(edit.operation)) return
    const target = { ai, id }
    running.current.add(edit.item)
    try {
      // Never use the message submission endpoint for a pending edit.
      const current = (await journal.list(scope, target)).find(item => item.item === edit.item)
      if (current?.operation !== edit.operation || editingItem.current === edit.item) return
      setStatus(previous => ({ ...previous, [edit.operation]: 'sending' }))
      await save(target, edit)
      await journal.remove(scope, target, edit)
      changed(target)
    } catch (problem) {
      const blocked = problem instanceof RequestError && problem.status < 500 && ![408, 429].includes(problem.status)
      setStatus(previous => ({ ...previous, [edit.operation]: blocked ? 'blocked' : 'waiting' }))
      if (blocked) { conflicts.current.add(edit.operation); changed(target) }
    } finally { running.current.delete(edit.item) }
  }, [ai, changed, id, scope, writable, journal, save])

  useEffect(() => {
    let active = true
    async function sync() {
      const pending = await load()
      // The HTTP save can succeed while the live event stream is disconnected.
      if (!navigator.onLine) return
      for (const edit of pending) {
        if (!active) return
        await retry(edit)
      }
    }
    const refresh = () => { void load().catch(() => {}) }
    const reconnect = () => { void sync().catch(() => {}) }
    reconnect()
    const timer = waiting ? window.setInterval(reconnect, 4000) : undefined
    const unsubscribe = journal.subscribe(refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', reconnect)
    return () => {
      active = false
      window.clearInterval(timer)
      unsubscribe()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', reconnect)
    }
  }, [journal, load, online, retry, waiting])

  const visible = drafts.filter(edit => edit.item !== editing)
  if (!visible.length) return null
  return <section className="queue queue-edit-recovery" aria-label="待同步的排队改稿">
    {visible.map(edit => {
      const row = queue.find(item => item.id === edit.item)
      const state = status[edit.operation]
      const blocked = state === 'blocked' || !row
      return <div className="queue-edit-recovery-entry" key={edit.operation}>
        <span role="status">{state === 'sending' ? '正在同步排队改稿…' : blocked ? '排队改稿待核对' : '排队改稿待同步'}</span>
        {row?.editable && writable && !editing && state !== 'sending' &&
          <button className="plain" type="button" onClick={() => restore(edit)}>继续编辑</button>}
        <button className="plain" type="button" aria-expanded={review === edit.item}
          onClick={() => setReview(current => current === edit.item ? undefined : edit.item)}>查看改稿</button>
        {!blocked && state !== 'sending' && writable && row && <button className="plain" type="button"
          onClick={() => void retry(edit)}>重试保存</button>}
        {review === edit.item && <div className="queue-edit-comparison">
          {row && <p>当前待发正文<br />{row.text || '（仅附件）'}</p>}
          {!row && <p>原队列项已不在发件箱。</p>}
          {row && row.text !== edit.originalText && <details><summary>编辑前正文</summary><p>{edit.originalText}</p></details>}
          <label>本机改稿<textarea readOnly rows={3} value={edit.text} /></label>
          <div className="queued-file-list">
            {originalFiles(edit).map((name, index) => <span key={index}>{name}</span>)}
            {edit.files.map((file, index) => <LocalFile key={index} file={file} />)}
          </div>
          <button className="plain" type="button" disabled={state === 'sending'} onClick={() =>
            void journal.remove(scope, { ai, id }, edit).then(async removed => {
              if (removed && writable) await release({ ai, id }, edit).catch(() => {})
              changed({ ai, id })
            }).catch(() => setStatus(previous => ({ ...previous, [edit.operation]: 'waiting' })))}>放弃本机改稿</button>
        </div>}
      </div>
    })}
  </section>
}
