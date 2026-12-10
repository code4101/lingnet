import { useEffect, useRef, useState } from 'react'
import { Paperclip } from 'lucide-react'
import { nativeAttachmentSizes } from './attachments.ts'
import { QueuedAttachment } from './QueuedAttachment.tsx'
import { remapImageReferences } from './terminal-image-references.ts'

export interface TerminalQueueEdit {
  text: string
  retain: number[]
  files: File[]
}

export function TerminalQueueMessageEditor({ text, originals, restored, busy, failed, save, cancel, keepDraft }: {
  text: string; originals: { name: string; previewUrl: string | undefined }[]; busy: boolean; failed: boolean
  restored?: TerminalQueueEdit
  save(edit: TerminalQueueEdit): void; cancel(): void; keepDraft?(edit: TerminalQueueEdit): void
}) {
  const [draft, setDraft] = useState<TerminalQueueEdit>(() => restored ?? { text, retain: originals.map((_, slot) => slot), files: [] })
  const [error, setError] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const opening = useRef(true)
  const pointerInside = useRef(false)
  const composing = useRef(false)
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const total = draft.retain.length + draft.files.length
  const valid = !!(draft.text.trim() || total)

  useEffect(() => () => clearTimeout(blurTimer.current), [])
  useEffect(() => {
    if (busy || (!opening.current && !failed)) return
    opening.current = false
    input.current?.focus()
  }, [busy, failed])

  function addFiles(files: File[]) {
    if (busy || !files.length) return
    const next = [...draft.files, ...files]
    try {
      if (draft.retain.length + next.length > 10) throw new Error('一条消息最多附带 10 个文件')
      nativeAttachmentSizes(next)
    } catch (failure) { setError((failure as Error).message); return }
    const tags = files.map((_, index) => `[Image #${total + index + 1}]`)
    const text = [draft.text.trimEnd(), ...tags].filter(Boolean).join(' ')
    if (text.length > 32000) { setError('终端输入超过长度限制'); return }
    setDraft({ ...draft, text, files: next })
    setError('')
  }

  function removeImage(index: number, next: Pick<TerminalQueueEdit, 'retain' | 'files'>) {
    const retained = Array.from({ length: total }, (_, slot) => slot + 1).filter(number => number !== index + 1)
    setDraft({ ...next, text: remapImageReferences(draft.text, total, retained).trimEnd() })
    setError('')
  }

  function submit() {
    if (!busy && valid) save(draft)
  }

  return <form className="queued-message-edit" aria-label="编辑终端排队消息"
    onSubmit={event => { event.preventDefault(); submit() }}
    onPointerDown={() => { pointerInside.current = true }}
    onPointerUp={() => { pointerInside.current = false }}
    onPointerCancel={() => { pointerInside.current = false }}
    onPointerLeave={() => { pointerInside.current = false }}
    onKeyDown={event => {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation()
        if (!busy && !event.repeat) cancel()
      } else if (event.key === 'Enter' && !event.shiftKey && event.target === input.current) {
        event.preventDefault()
        if (!event.repeat) submit()
      }
    }} onBlur={event => {
      if (busy || failed || error || !valid || composing.current || pointerInside.current) return
      const form = event.currentTarget
      const next = event.relatedTarget
      const previous: EventTarget = event.target
      if (next instanceof Node && form.contains(next)) return
      if (!next && previous !== input.current) return
      clearTimeout(blurTimer.current)
      blurTimer.current = setTimeout(() => {
        if (form.isConnected && document.hasFocus() && !form.contains(document.activeElement)) submit()
      }, 0)
    }} onPaste={event => {
      const files = Array.from(event.clipboardData.files)
      if (busy || !files.length) return
      event.preventDefault(); event.stopPropagation()
      addFiles(files)
    }} onDragOver={event => {
      if (!busy && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation() }
    }} onDrop={event => {
      const files = Array.from(event.dataTransfer.files)
      if (busy || !files.length) return
      event.preventDefault(); event.stopPropagation()
      addFiles(files)
    }}>
    <textarea ref={input} aria-label="待发正文" rows={3} value={draft.text} maxLength={32000} disabled={busy}
      onChange={event => setDraft({ ...draft, text: event.currentTarget.value })}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
    <div className="queued-file-list" role="group" aria-label="编辑终端待发附件">
      {draft.retain.map((slot, index) => <QueuedAttachment key={'stored-' + slot} file={originals[slot]!}
        disabled={busy} removeLabel={'移除待发附件 ' + originals[slot]!.name}
        remove={() => removeImage(index, { retain: draft.retain.filter(old => old !== slot), files: draft.files })} />)}
      {draft.files.map((file, slot) => <QueuedAttachment key={'new-' + slot + '-' + file.name} file={file}
        disabled={busy} removeLabel={'移除新增附件 ' + file.name}
        remove={() => removeImage(draft.retain.length + slot, { retain: draft.retain, files: draft.files.filter((_, index) => index !== slot) })} />)}
      <input ref={picker} type="file" hidden aria-label="添加待发图片" accept="image/png,image/jpeg,image/webp,image/gif" multiple
        disabled={busy} onChange={event => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          addFiles(files)
          input.current?.focus()
        }} />
      <button type="button" className="icon" aria-label="添加图片" title="添加图片" disabled={busy}
        onClick={() => picker.current?.click()}><Paperclip size={14} /></button>
    </div>
    {error && <span className="queue-error-row">
      <span role="alert" className="queue-error">{error}</span>
      {keepDraft && <button type="button" disabled={busy || !valid} onClick={() => keepDraft(draft)}>保留改稿并关闭</button>}
      {!keepDraft && failed && <button type="button" disabled={busy} onClick={cancel}>关闭</button>}
    </span>}
  </form>
}
