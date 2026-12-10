import { useEffect, useRef, useState } from 'react'
import { Paperclip } from 'lucide-react'
import { api, RequestError, type QueueEditLease } from './client.ts'
import type { QueueItem, RuntimeModels, RuntimeSupplier, SessionRef } from './domain.ts'
import { controlEfforts, QueueControlFields, runtimeControl } from './QueueControl.tsx'
import { runnerDefault } from './EffortSelect.tsx'
import { SupplierSelect } from './SupplierSelect.tsx'
import { initialPauseSchedule, localDate, PauseScheduleForm, scheduleTimestamp } from './PauseScheduleForm.tsx'
import { QueuedAttachment } from './QueuedAttachment.tsx'
import { queuedEdits, type SavedQueueEdit } from './local-drafts.ts'
import { rememberLocalAttachments } from './local-attachments.ts'

const pauseTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function QueuedPause({ target, id, resumeAt, writable, editable, changed }: {
  target: SessionRef; id: string; resumeAt: number | null
  writable: boolean; editable: boolean; changed(target: SessionRef): void
}) {
  const [editing, setEditing] = useState<SessionRef>()
  const appointment = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (!writable) setEditing(undefined)
    if (!editing && editable && restoreFocus.current) {
      restoreFocus.current = false
      appointment.current?.focus()
    }
  }, [editing, editable, writable])

  if (editing && writable) return <QueueEditor target={editing} id={id} inline="pause" changed={changed} close={() => {
    restoreFocus.current = true
    setEditing(undefined)
  }} />

  const summary = resumeAt === null ? '暂停在此处' : pauseTime.format(resumeAt) + ' 后解除'
  const tip = resumeAt === null ? editable ? '手动暂停；双击预约继续时间' : '手动暂停'
    : editable ? `${summary}；双击修改预约` : summary
  const begin = editable ? () => setEditing({ ai: target.ai, id: target.id }) : undefined
  return <div className="queue-pause-summary">
    <span className="queued-text" title={tip}
      onDoubleClick={begin ? event => { event.preventDefault(); begin() } : undefined}>
      {resumeAt === null ? summary : <time dateTime={new Date(resumeAt).toISOString()}>{summary}</time>}
    </span>
    {begin && <button ref={appointment} className="queue-pause-appointment" type="button" onClick={begin}>预约</button>}
  </div>
}

export function QueueEditor({ target, id, inline, initial, scope, restored, supplier, suppliers = [], catalogFor, close, changed, report }: {
  target: SessionRef; id: string; inline?: 'pause' | 'message'; initial?: QueueItem
  supplier?: string; suppliers?: readonly RuntimeSupplier[]
  scope?: string; restored?: SavedQueueEdit
  catalogFor?(supplier?: string): RuntimeModels | undefined; close(): void; changed(target: SessionRef): void
  report?(message: string): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const held = useRef<string | undefined>(undefined)
  const opened = useRef<Promise<string | undefined> | undefined>(undefined)
  const activeLease = useRef<QueueEditLease | undefined>(undefined)
  const baseline = useRef({
    text: initial?.text ?? '', attachments: initial?.attachments?.map(file => file.id) ?? [], notBefore: initial?.notBefore ?? null,
  })
  const saved = useRef<SavedQueueEdit | undefined>(undefined)
  const pending = useRef<Promise<void> | undefined>(undefined)
  const messageInput = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const editorPointer = useRef(false)
  const composing = useRef(false)
  const [lease, setLease] = useState<QueueEditLease>()
  const [text, setText] = useState(initial?.text ?? '')
  const [when, setWhen] = useState(initial?.notBefore ? localDate(initial.notBefore) : '')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [newSupplier, setNewSupplier] = useState<string | null>()
  const [retain, setRetain] = useState<string[]>(() => initial?.attachments?.map(file => file.id) ?? [])
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [lost, setLost] = useState(false)
  const [error, setError] = useState('')
  // 双击即进入编辑：正文先按队列快照本地显示，编辑保护在后台取得，保存时再等它。
  const canEditMessage = !lost
  const validMessage = !!(text.trim() || retain.length || files.length)
  const attachments = lease?.attachments ?? initial?.attachments ?? []
  const retainedFiles = attachments.filter(file => retain.includes(file.id))
  const messageChanged = text !== baseline.current.text || files.length > 0 ||
    retain.length !== baseline.current.attachments.length || retain.some((id, index) => id !== baseline.current.attachments[index]) ||
    scheduleTimestamp(when, baseline.current.notBefore) !== baseline.current.notBefore
  const runtime = lease?.control?.kind === 'model' ? lease.control.runtime : undefined
  const capturedSupplier = runtime?.captured ? runtime.supplier : supplier
  const selectedSupplier = newSupplier === undefined ? capturedSupplier : newSupplier
  const catalog = catalogFor?.(selectedSupplier ?? undefined)

  useEffect(() => {
    if (inline === 'message' && canEditMessage) messageInput.current?.focus()
  }, [inline, canEditMessage])

  function selectSupplier(value: string | null) {
    const nextCatalog = catalogFor?.(value ?? undefined)
    const nextModel = nextCatalog?.models.includes(model) ? model : runnerDefault
    setNewSupplier(value)
    setModel(nextModel)
    if (effort && effort !== runnerDefault && !controlEfforts(nextCatalog, nextModel).includes(effort)) setEffort(runnerDefault)
  }

  useEffect(() => {
    dialog.current?.showModal()
    let mounted = true
    const request = api.beginQueueEdit(target, id, restored?.token).then(async value => {
      if (!mounted) {
        void api.cancelQueueEdit(target, id, value.token).catch(() => {})
        return undefined
      }
      held.current = value.token
      activeLease.current = value
      if (restored && scope) {
        if (value.control || !restored.revision || restored.revision !== value.revision) {
          await api.cancelQueueEdit(target, id, value.token)
          held.current = undefined
          if (mounted) {
            setError('原排队消息已变化，请在“查看改稿”中核对。')
            changed(target)
          }
          return undefined
        }
        const next = { ...restored, token: value.token, operation: crypto.randomUUID() }
        await queuedEdits.store(scope, target, next, restored.operation)
        if (!mounted) return undefined
        saved.current = next
        baseline.current = { text: next.text, attachments: next.retain, notBefore: next.notBefore }
        setLease(value); setText(next.text); setRetain(next.retain); setFiles(next.files)
        setWhen(next.notBefore === null ? '' : localDate(next.notBefore))
        changed(target)
        return value.token
      }
      // 编辑框已经按队列快照打开；保护到达时只在用户尚未改动的地方对齐服务端版本。
      const previous = baseline.current
      setText(current => current === previous.text ? value.text : current)
      setRetain(current => current.length === previous.attachments.length &&
        current.every((id, index) => id === previous.attachments[index])
        ? value.attachments.map(file => file.id) : current)
      setWhen(current => current === (previous.notBefore ? localDate(previous.notBefore) : '')
        ? (value.notBefore ? localDate(value.notBefore) : '') : current)
      baseline.current = { text: value.text, attachments: value.attachments.map(file => file.id), notBefore: value.notBefore }
      setLease(value)
      if (value.control?.kind === 'pause') setWhen(initialPauseSchedule(value.control.resumeAt))
      if (value.control?.kind === 'model') {
        setModel(value.control.model === null ? runnerDefault : value.control.model ?? '')
        setEffort(value.control.effort === null ? runnerDefault : value.control.effort ?? '')
      }
      changed(target)
      return value.token
    })
    opened.current = request
    void request.catch(problem => {
      if (mounted) { setError(problem instanceof Error ? problem.message : String(problem)); changed(target) }
    })
    const timer = setInterval(() => {
      if (!held.current) return
      void api.renewQueueEdit(target, id, held.current).catch(problem => {
        if (mounted && problem instanceof RequestError && [401, 403, 404, 409].includes(problem.status)) {
          setLost(true); setError('编辑保护已失效，请关闭后重新打开。')
        }
      })
    }, 60_000)
    return () => {
      mounted = false
      clearInterval(timer)
      clearTimeout(blurTimer.current)
      const release = () => {
        if (held.current && !saved.current) void api.cancelQueueEdit(target, id, held.current).catch(() => {})
      }
      // A click that leaves the session can blur the editor and start saving before unmount.
      if (pending.current) void pending.current.then(release, release)
      else release()
    }
  }, [target, id, changed, scope, restored])

  async function finish(save: boolean, background = false) {
    if (pending.current) return
    let token = held.current
    if (!token && opened.current) {
      if (!background) setBusy(true)
      try { token = await opened.current } catch {
        setBusy(false)
        // 没拿到编辑保护时取消应当直接收起；原地保存则留在打开状态显示错误。
        if (background || !save) close()
        return
      }
    }
    if (!token) { close(); return }
    const operation = complete(save, token, background)
    pending.current = operation
    void operation.finally(() => { pending.current = undefined })
    // 失焦自动保存不占住编辑区：先收起，保存与失败恢复都在后台继续。
    if (background) close()
  }

  async function complete(save: boolean, token: string, background = false) {
    if (!background) setBusy(true)
    setError('')
    try {
      if (save) {
        const current = activeLease.current
        const control = current?.control
        const previousAt = control?.kind === 'pause' ? control.resumeAt : current?.notBefore
        const nextAt = scheduleTimestamp(when, previousAt)
        if (nextAt !== null && !Number.isFinite(nextAt)) throw new Error('预约时间无效')
        if (control?.kind === 'pause') await api.saveQueueControl(target, id, token, { kind: 'pause', resumeAt: nextAt })
        else if (control?.kind === 'model') {
          const updated = runtimeControl(model, effort, catalog)
          if (!updated) { setBusy(false); return }
          await api.saveQueueControl(target, id, token, updated, newSupplier)
        }
        else {
          const payload = { token, text, retain, files, notBefore: nextAt, revision: current?.revision }
          if (scope && current) {
            const edit = { ...payload, item: id, operation: crypto.randomUUID(), originalText: current.text,
              originalAttachments: current.attachments }
            await queuedEdits.store(scope, target, edit, saved.current?.operation)
            saved.current = edit
          }
          // 失焦自动保存只负责把改稿落到本机日志；网络同步交给后台恢复队列，编辑区不等待往返。
          if (background && scope && saved.current) {
            rememberLocalAttachments(files)
            changed(target)
            return
          }
          rememberLocalAttachments(files)
          await api.saveQueueEdit(target, id, payload)
          if (scope && saved.current) {
            await queuedEdits.remove(scope, target, saved.current).catch(() => {})
            saved.current = undefined
          }
        }
      }
      else {
        if (scope && saved.current) {
          await queuedEdits.remove(scope, target, saved.current)
          saved.current = undefined
        }
        await api.cancelQueueEdit(target, id, token)
      }
      held.current = undefined
      changed(target); close()
    } catch (problem) {
      if (!save && problem instanceof RequestError && [401, 403, 404, 409].includes(problem.status)) {
        held.current = undefined; changed(target); close(); return
      }
      if (background) {
        // 编辑区已经收起，不要再把错误塞回已卸载的表单；保存失败改成页面提示，改稿仍留在本机日志里等待恢复。
        if (save) {
          changed(target)
          report?.(problem instanceof Error ? problem.message : String(problem))
        }
        return
      }
      if (save && inline && problem instanceof RequestError && [401, 403, 404, 409].includes(problem.status)) {
        setLost(true)
        changed(target)
      }
      setError(problem instanceof Error ? problem.message : String(problem)); setBusy(false)
    }
  }

  if (inline === 'pause') return <PauseScheduleForm when={when} change={setWhen} save={() => finish(true)}
    cancel={() => finish(false)} ready={!lost && lease?.control?.kind === 'pause'} busy={busy}
    error={error || (lease && lease.control?.kind !== 'pause' ? '暂停器状态已变化' : undefined)} loading={!lease && !error} />

  if (inline === 'message') return <form className="queued-message-edit" aria-label="编辑排队消息"
    onSubmit={event => { event.preventDefault(); if (canEditMessage && validMessage) finish(true) }}
    onPointerDown={() => { editorPointer.current = true }}
    onPointerUp={() => { editorPointer.current = false }}
    onPointerCancel={() => { editorPointer.current = false }}
    onPointerLeave={() => { editorPointer.current = false }}
    onContextMenu={event => event.stopPropagation()} onTouchStart={event => event.stopPropagation()}
    onKeyDown={event => {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); finish(false) }
      if (event.key === 'Enter' && !event.shiftKey && event.target === messageInput.current) {
        event.preventDefault()
        if (canEditMessage && validMessage) finish(true)
      }
    }} onBlur={event => {
      if (!canEditMessage || !validMessage || error || pending.current || composing.current) return
      const form = event.currentTarget
      const next = event.relatedTarget
      const previous: EventTarget = event.target
      if (next instanceof Node) {
        // 失焦触发的自动保存放到后台，编辑区立即收起，不等待网络往返。
        if (!form.contains(next)) finish(messageChanged, true)
      } else if (!editorPointer.current && previous === messageInput.current) {
        clearTimeout(blurTimer.current)
        blurTimer.current = setTimeout(() => {
          if (form.isConnected && document.hasFocus() && !form.contains(document.activeElement)) finish(messageChanged, true)
        }, 0)
      }
    }} onPaste={event => {
      if (!canEditMessage || busy || !event.clipboardData.files.length) return
      const additions = Array.from(event.clipboardData.files)
      event.preventDefault()
      setFiles(previous => [...previous, ...additions])
    }} onDragOver={event => {
      if (canEditMessage && !busy && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation() }
    }} onDrop={event => {
      if (!canEditMessage || busy || !event.dataTransfer.files.length) return
      const additions = Array.from(event.dataTransfer.files)
      event.preventDefault(); event.stopPropagation()
      setFiles(previous => [...previous, ...additions])
    }}>
    <textarea ref={messageInput} aria-label="消息正文" rows={3} value={text} disabled={!canEditMessage || busy}
      maxLength={200000} onChange={event => setText(event.currentTarget.value)}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
    <div className="queued-file-list" role="group" aria-label="排队附件">
      {retainedFiles.map(file => <QueuedAttachment key={file.id} file={file}
        disabled={!canEditMessage || busy} remove={() => setRetain(previous => previous.filter(id => id !== file.id))} />)}
      {files.map((file, index) => <QueuedAttachment key={`${file.name}:${file.lastModified}:${file.size}:${index}`}
        file={file} disabled={!canEditMessage || busy}
        remove={() => setFiles(previous => previous.filter((_, slot) => slot !== index))} />)}
      <input ref={picker} type="file" multiple hidden aria-label="添加附件" disabled={!canEditMessage || busy} onChange={event => {
        const additions = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        setFiles(previous => [...previous, ...additions])
        messageInput.current?.focus()
      }} />
      <button className="icon" type="button" disabled={!canEditMessage || busy} title="添加附件" aria-label="添加文件"
        onClick={() => picker.current?.click()}><Paperclip size={14} /></button>
    </div>
    {error && <span className="queue-error-row">
      <span className="queue-error" role="alert">{error}</span>
      {saved.current && <button type="button" disabled={busy} onClick={close}>保留改稿并关闭</button>}
      {!saved.current && !lease && <button type="button" disabled={busy} onClick={() => void finish(false)}>关闭</button>}
    </span>}
  </form>

  return <dialog ref={dialog} className="folder-editor queue-editor" aria-labelledby="queue-editor-title"
    onCancel={event => { event.preventDefault(); void finish(false) }}>
    <form onSubmit={event => { event.preventDefault(); void finish(true) }}>
      <h2 id="queue-editor-title">{lease?.control ? '编辑队列控制项' : '编辑排队消息'}</h2>
      {runtime?.captured && suppliers.length > 0 && <label>切换到供应
        <SupplierSelect suppliers={suppliers} supplier={selectedSupplier ?? undefined} label="切换到供应" disabled={busy} change={selectSupplier} />
      </label>}
      {lease?.control && <QueueControlFields kind={lease.control.kind} model={model} effort={effort} when={when} catalog={catalog}
        setModel={setModel} setEffort={setEffort} setWhen={setWhen} />}
      {!lease && !error && <p role="status">正在取得编辑保护…</p>}
      {error && <p role="alert">{error}</p>}
      <div className="folder-editor-actions">
        <button type="button" disabled={busy} onClick={() => void finish(false)}>取消</button>
        <button type="submit" disabled={busy || lost || !lease || (lease.control?.kind === 'model' ? !runtimeControl(model, effort, catalog)
          : !lease.control && !(text.trim() || retain.length || files.length))}>保存</button>
      </div>
    </form>
  </dialog>
}
