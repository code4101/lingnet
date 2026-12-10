import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from './client.ts'
import { useSharedMarkdown } from './SharedMarkdown.ts'
import type { Conversation, Excerpt, Memo } from './domain.ts'
import { formatStamp } from './session-display.ts'
import type { PlateEditorHandle } from 'virtual:codeyun-plate-editor'
import { ToolPanel } from './tool-panel.tsx'

export const paneLabels = { memos: '备忘', excerpts: '会话摘录' }
const problem = (error: unknown) => error instanceof Error ? error.message : String(error)
const stamp = { format: formatStamp }
type PlateEditor = NonNullable<typeof import('virtual:codeyun-plate-editor')['PlateEditor']>
function NoteBody({ text }: { text: string }) {
  const Renderer = useSharedMarkdown()
  return <div className="card-markdown">{Renderer ? <Renderer text={text} /> : <Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown>}</div>
}

function NoteEditor({ text, label, memo, hosted, confirmDelete, save, remove, close, onBusy }: {
  text: string; label: string; memo: boolean; hosted: boolean; confirmDelete?: boolean
  save(text: string): Promise<void>; remove?: () => Promise<void>; close(): void; onBusy?(busy: boolean): void
}) {
  const [FormEditor, setFormEditor] = useState<PlateEditor>()
  const [loading, setLoading] = useState(hosted)
  const [ready, setReady] = useState(false)
  const [draft, setDraft] = useState(text)
  const [preview, setPreview] = useState(false)
  const [confirming, setConfirming] = useState(!!confirmDelete)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const editor = useRef<PlateEditorHandle>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!hosted) return
    const controller = new AbortController()
    async function load() {
      try {
        const { PlateEditor } = await import('virtual:codeyun-plate-editor')
        if (!PlateEditor || controller.signal.aborted) return
        // Some hosts serve their SPA at unknown paths. Check the actual editor document.
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        const response = await fetch('/plugins/project-graph/plate.html', { signal })
        if (response.ok && (await response.text()).includes('<title>Plate 正文</title>') && !controller.signal.aborted) {
          setFormEditor(() => PlateEditor)
        }
      } catch { /* The editor is optional on standalone or older hosts. */ }
      finally { if (!controller.signal.aborted) setLoading(false) }
    }
    void load()
    return () => controller.abort()
  }, [hosted])

  async function run(action: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setSaving(true)
    onBusy?.(true)
    setError('')
    try { await action(); close() }
    catch (reason) { setError(problem(reason)) }
    finally { pending.current = false; setSaving(false); onBusy?.(false) }
  }
  function submit(event?: FormEvent) {
    event?.preventDefault()
    if (loading || confirming || (FormEditor ? !ready : !draft.trim())) return
    void run(async () => {
      await editor.current?.waitForImages()
      const body = FormEditor ? editor.current?.snapshotMarkdown() : draft
      if (!body?.trim()) throw new Error('请输入正文')
      await save(body)
    })
  }
  function cancel() {
    if (pending.current) return
    if (!confirming) { close(); return }
    setConfirming(false)
    setError('')
    requestAnimationFrame(() => { editor.current?.focus(); input.current?.focus() })
  }
  return <form className="inline-editor" aria-label={label} onSubmit={submit} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  }}>
    {confirming && <p>删除这张备忘卡片？</p>}
    <div className={memo ? 'memo-editor-body' : 'excerpt-editor-body'} hidden={confirming} inert={saving}>
      {loading ? <p role="status">正在加载编辑器…</p> : FormEditor ? <FormEditor ref={editor} modelValue={draft}
        markdown autoFocus={!confirming} hideToolbar={memo} saveOnEnter={memo} onReady={() => setReady(true)}
        onModelValueChange={setDraft} onSave={submit} onCancel={cancel} onError={reason => {
          setError(reason)
          setFormEditor(undefined)
        }} /> : preview ? <div className="card-markdown"><Markdown remarkPlugins={[remarkGfm]}>{draft}</Markdown></div>
        : <textarea ref={input} aria-label="卡片正文" placeholder={memo ? '写下待办、想法或提醒…' : undefined} maxLength={memo ? 20000 : undefined} rows={memo ? 4 : undefined} autoFocus={!confirming} readOnly={saving} value={draft}
          onChange={event => setDraft(event.target.value)} onKeyDown={event => {
            if (memo && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
              !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              if (!event.repeat) submit()
            }
          }} />}
    </div>
    {error && <p role="alert" className="note-error">{error}</p>}
    <div className="inline-editor-actions">
      {confirming && remove ? <><button type="button" autoFocus disabled={saving} onClick={cancel}>返回</button>
        <button className="note-delete" type="button" disabled={saving} onClick={() => void run(remove)}>确认删除</button></>
        : <>
          {remove && <button type="button" disabled={saving} onClick={() => { setConfirming(true); setError('') }}>删除</button>}
          {!loading && !FormEditor && <button type="button" disabled={saving} onClick={() => setPreview(value => !value)}>
            {preview ? '继续编辑' : '预览'}
          </button>}
          <button type="button" disabled={saving} onClick={close}>取消</button>
          <button type="submit" disabled={loading || saving || !draft.trim() || !!FormEditor && !ready}>保存</button>
        </>}
    </div>
  </form>
}

function NotePanel({ pane, close, children, action }: {
  pane: keyof typeof paneLabels; close(): void; children: React.ReactNode; action?: React.ReactNode
}) {
  return <ToolPanel title={paneLabels[pane]} headerClassName="cards-header" bodyClassName="tools-content"
    action={action} close={close}>{children}</ToolPanel>
}

export type NotesProps = { data: Conversation; writable: boolean; hosted: boolean; close(): void; changed(): Promise<void> }

export function SessionMemos({ data, writable, hosted, close, changed }: NotesProps) {
  const [editing, setEditing] = useState<{ item?: Memo; confirming?: boolean }>()
  function edit(item?: Memo, confirming = false) { setEditing({ item, confirming }) }
  const editedId = editing?.item?.id
  const editor = editing && writable && <NoteEditor key={editedId ?? 'new'} text={editing.item?.text ?? ''}
    label={editing.item ? '编辑备忘' : '添加备忘'} hosted={hosted} memo confirmDelete={editing.confirming}
    close={() => setEditing(undefined)} save={async body => { await api.saveMemo(data.session, body, editedId); await changed() }}
    remove={editedId ? async () => { await api.removeMemo(data.session, editedId); await changed() } : undefined} />
  return <NotePanel pane="memos" close={close} action={writable && <button type="button" className="plain" disabled={!!editing}
    onClick={() => edit()}><Plus size={15} />添加卡片</button>}>
    {editing && !editedId && editor}
    {data.memos.map(item => editedId === item.id && editor ? <div key={item.id}>{editor}</div> :
      <article key={item.id} className="tool-card memo-card" data-editable={writable && !editing || undefined} onClick={event => {
        if (writable && !editing && event.target instanceof Element && !event.target.closest('a,button') && !getSelection()?.toString()) edit(item)
      }}>
        <NoteBody text={item.text} />
      </article>)}
  </NotePanel>
}

export function SessionExcerpts({ data, writable, hosted, close, changed, onJump }: NotesProps & { onJump(id: string): void }) {
  const [expanded, setExpanded] = useState<string>()
  const [editing, setEditing] = useState<Excerpt>()
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [detail, setDetail] = useState<{ id: string; excerpt?: Excerpt; error?: string }>()
  const [retry, setRetry] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const removePending = useRef(false)
  const [removing, setRemoving] = useState(false)
  const editorBusy = useRef(false)
  const { ai, id } = data.session
  const lookup = data.excerpts.find(item => item.messageId === expanded && item.summaryOnly)?.messageId
  useEffect(() => {
    if (!lookup) return
    const request = new AbortController()
    void api.readExcerpt({ ai, id }, lookup, request.signal).then(excerpt => {
      if (!request.signal.aborted) setDetail({ id: lookup, excerpt })
    }).catch(error => {
      if (!request.signal.aborted) setDetail({ id: lookup, error: problem(error) })
    })
    return () => request.abort()
  }, [ai, id, lookup, retry])
  useEffect(() => {
    const element = dialog.current
    if (editing && element && !element.open) element.showModal()
  }, [editing])
  function closeEditor() {
    dialog.current?.close()
    setEditing(undefined)
  }
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setNotice({ text: '已复制摘录正文' }) }
    catch { setNotice({ text: '无法访问剪贴板，可选中正文后复制', error: true }) }
  }
  async function remove(id: string) {
    if (removePending.current) return
    removePending.current = true
    setRemoving(true)
    try { await api.removeExcerpt(data.session, id); await changed() }
    catch (reason) { setNotice({ text: problem(reason), error: true }) }
    finally { removePending.current = false; setRemoving(false) }
  }
  const messages = new Map(data.messages.map(item => [item.id, item]))
  return <NotePanel pane="excerpts" close={close}>
    {!data.excerpts.length && <p className="aside-empty">右键或长按消息可加入摘录。</p>}
    {data.excerpts.map(item => {
      const { messageId } = item
      const open = expanded === messageId
      const resolved = detail?.id === messageId ? detail : undefined
      const body = item.summaryOnly ? resolved?.excerpt : item
      const source = body?.source ?? item.source ?? messages.get(messageId)
      const role = source?.role === 'user' ? '提问' : source ? '回复' : '摘录'
      const snippet = item.text.replace(/\s+/g, ' ').trim() || '（无文字，见原消息）'
      return <article className="tool-card excerpt-card" key={messageId}>
        <button type="button" className="excerpt-toggle" aria-expanded={open} onClick={() => {
          setExpanded(open ? undefined : messageId); setNotice(undefined); setDetail(undefined)
        }}><span>{role}{source?.createdAt ? <time dateTime={new Date(source.createdAt).toISOString()}>{stamp.format(source.createdAt)}</time> : null}</span>
          <span className="excerpt-snippet">{snippet}</span>
        </button>
        {open && <div className="excerpt-detail">
          {body ? <NoteBody text={body.text} /> : <>
            <p>{snippet}</p>
            {resolved?.error ? <p role="alert">{resolved.error} <button type="button" className="plain" onClick={() => {
              setDetail(undefined); setRetry(value => value + 1)
            }}>重试</button></p> : <p role="status">读取正文…</p>}
          </>}
          <div className="card-actions">
            {item.sourceMissing ? <span>原消息已不可用</span> : <button type="button" className="plain" onClick={() => onJump(messageId)}>跳到原消息</button>}
            {writable && body && <button type="button" className="plain" onClick={() => setEditing(body)}>编辑</button>}
            {!!body?.text && <button type="button" className="plain" onClick={() => void copy(body.text)}>复制正文</button>}
            {writable && <button type="button" className="plain" disabled={removing} onClick={() => void remove(messageId)}>移除摘录</button>}
          </div>
          {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
        </div>}
      </article>
    })}
    {editing && writable && <dialog ref={dialog} className="folder-editor excerpt-dialog" aria-label="编辑摘录" onCancel={event => {
      event.preventDefault()
      if (!editorBusy.current) closeEditor()
    }}>
      <h2>编辑摘录</h2>
      <NoteEditor text={editing.text} label="摘录正文" memo={false} hosted={hosted} close={closeEditor}
        onBusy={busy => { editorBusy.current = busy }}
        save={async body => { await api.saveExcerpt(data.session, editing.messageId, body); await changed() }} />
    </dialog>}
  </NotePanel>
}
