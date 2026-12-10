import { useEffect, useRef, useState } from 'react'
import { Pencil, X } from 'lucide-react'
import { api, RequestError } from './client.ts'
import { commentPageSize, commentTextLimit, hasFeedback, type ChatMessage, type CommentPage, type FeedbackDetails, type SessionComment, type SessionRef } from './domain.ts'
import { emptyFeedback, FeedbackFields, FeedbackSummary } from './FeedbackFields.tsx'
import { FeedbackContext } from './FeedbackContext.tsx'
import { useFeedbackTaxonomy } from './use-feedback-taxonomy.ts'

const stamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

export function SessionComments({ target, item, role, writable, close }: {
  target: SessionRef; item: string; role?: ChatMessage['role']; writable: boolean; close(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { taxonomy } = useFeedbackTaxonomy()
  const [page, setPage] = useState<CommentPage>()
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [editor, setEditor] = useState<{ id?: string; remark: string; tag: string; feedback?: FeedbackDetails }>()
  const [busy, setBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const [writeError, setWriteError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const controller = new AbortController()
    let loading = false
    async function load() {
      if (loading) return
      loading = true
      try {
        const loaded = await api.comments(target, item, offset, controller.signal)
        if (!controller.signal.aborted) { setPage(loaded); setReadError('') }
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof RequestError && [401, 403, 404].includes(error.status)) {
          setPage(undefined); setEditor(undefined)
        }
        setReadError(errorText(error))
      } finally { loading = false }
    }
    void load()
    const poll = setInterval(() => void load(), 5000)
    return () => { controller.abort(); clearInterval(poll) }
  }, [target, item, offset, revision])

  function edit(comment?: SessionComment, structured = false) {
    setWriteError('')
    setEditor(comment ? { id: comment.id, remark: comment.remark, tag: comment.tag, feedback: comment.feedback }
      : { remark: '', tag: '', feedback: structured ? emptyFeedback : undefined })
  }

  async function mutate(operation: () => Promise<unknown>) {
    if (busy || !writable) return
    setBusy(true); setWriteError('')
    try {
      await operation()
      setEditor(undefined)
      setRevision(value => value + 1)
    } catch (error) { setWriteError(errorText(error)) }
    finally { setBusy(false) }
  }

  return <dialog ref={dialog} className="folder-editor session-comments" aria-labelledby="session-comments-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <h2 id="session-comments-title">消息评论</h2>
    {page?.phase === 'queue' && <p>送达后，评论随原消息进入历史，不发送给模型。</p>}
    {readError && <p role="alert">{readError}</p>}
    {!page && !readError && <p role="status">正在读取评论…</p>}
    {page && <>
      <ol className="comment-list">
        {page.items.map(comment => <li className="comment-card" key={comment.id}>
          <div>
            <div className="comment-meta">{comment.author && <span>{comment.author}</span>}
              {comment.tag && <span>{comment.tag}</span>}<time>{stamp.format(comment.createdAt)}</time>
            </div>
            {comment.remark && <p>{comment.remark}</p>}
            {comment.feedback && <FeedbackSummary value={comment.feedback} categories={taxonomy?.categories} />}
            {comment.hasSnapshot && <FeedbackContext session={target} message={item} comment={comment.id} />}
          </div>
          {writable && <div className="comment-actions">
            <button type="button" className="icon" aria-label="编辑评论" disabled={busy} onClick={() => edit(comment)}><Pencil size={14} /></button>
            <button type="button" className="icon" aria-label="删除评论" disabled={busy}
              onClick={() => void mutate(() => api.removeComment(target, item, comment.id))}><X size={14} /></button>
          </div>}
        </li>)}
      </ol>
      {!page.items.length && <p>暂无评论</p>}
      {(offset > 0 || page.nextOffset != null) && <div className="folder-editor-actions">
        <button type="button" disabled={offset === 0 || busy} onClick={() => {
          setPage(undefined); setOffset(value => Math.max(0, value - commentPageSize))
        }}>上一页</button>
        <button type="button" disabled={page.nextOffset == null || busy} onClick={() => {
          if (page.nextOffset != null) { setPage(undefined); setOffset(page.nextOffset) }
        }}>下一页</button>
      </div>}
    </>}
    {writable && page && editor && <form onSubmit={event => {
      event.preventDefault()
      const { id, remark, tag, feedback } = editor
      void mutate(() => id ? api.editComment(target, item, id, remark, tag, feedback) : api.addComment(target, item, remark, tag, feedback))
    }}>
      {editor.feedback && <FeedbackFields value={editor.feedback} role={role} disabled={busy} categories={taxonomy?.categories}
        change={feedback => setEditor({ ...editor, feedback })} />}
      <label>评论正文<textarea value={editor.remark} rows={4} maxLength={commentTextLimit} disabled={busy}
        onChange={event => setEditor({ ...editor, remark: event.target.value })} /></label>
      <label>标签（选填）<input value={editor.tag} maxLength={250} disabled={busy} list="message-comment-tags"
        onChange={event => setEditor({ ...editor, tag: event.target.value })} /></label>
      <datalist id="message-comment-tags">{taxonomy?.tags.map(row => <option key={row.tag} value={row.tag} />)}</datalist>
      <div className="folder-editor-actions">
        <button type="button" disabled={busy} onClick={() => setEditor(undefined)}>取消编辑</button>
        <button type="submit" disabled={busy || (!editor.id && !editor.remark.trim() && !hasFeedback(editor.feedback))}>
          {editor.feedback ? '保存反馈' : '保存评论'}
        </button>
      </div>
    </form>}
    {writeError && <p role="alert">{writeError}</p>}
    <div className="folder-editor-actions">
      {writable && page && !editor && <button type="button" disabled={busy} onClick={() => edit()}>添加评论</button>}
      {writable && page?.phase === 'history' && !editor && <button type="button" disabled={busy} onClick={() => edit(undefined, true)}>添加反馈</button>}
      <button type="button" disabled={busy} onClick={close}>关闭</button>
    </div>
  </dialog>
}
