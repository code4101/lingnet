import { useEffect, useRef, useState } from 'react'
import { collectionPageSize, feedbackCategories, harnessLabel, harnesses, type CollectionPage, type CollectionQuery, type SessionRef } from './domain.ts'
import { api } from './client.ts'
import { FeedbackSummary } from './FeedbackFields.tsx'
import { FeedbackContext } from './FeedbackContext.tsx'
import { FeedbackTaxonomyEditor } from './FeedbackTaxonomyEditor.tsx'
import { useFeedbackTaxonomy } from './use-feedback-taxonomy.ts'

const stamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function MessageCollection({ close, openMessage }: {
  close(): void; openMessage(session: SessionRef, message: string): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { taxonomy, refreshTaxonomy } = useFeedbackTaxonomy()
  const [draft, setDraft] = useState<CollectionQuery>({})
  const [query, setQuery] = useState<CollectionQuery>({})
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<CollectionPage>()
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const exportRequest = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    dialog.current?.showModal()
    return () => exportRequest.current?.abort()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let loading = false
    async function refresh() {
      if (loading) return
      loading = true
      try {
        const result = await api.collection(query, offset, controller.signal)
        if (!controller.signal.aborted) { setPage(result); setError('') }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setPage(undefined)
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally { loading = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [query, offset])

  function changePage(next: number) {
    setPage(undefined)
    setError('')
    setOffset(next)
  }
  async function download() {
    if (exportRequest.current) return
    const controller = new AbortController()
    exportRequest.current = controller
    setExporting(true)
    setExportError('')
    try {
      const data = await api.exportFeedback(query, controller.signal)
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url
      link.download = 'lingnet-feedback.jsonl'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (cause) {
      if (!controller.signal.aborted) setExportError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      exportRequest.current = undefined
      if (!controller.signal.aborted) setExporting(false)
    }
  }
  return <dialog ref={dialog} className="folder-editor message-collection" aria-labelledby="message-collection-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <h2 id="message-collection-title">评论收藏</h2>
    <form className="collection-filters" onSubmit={event => {
      event.preventDefault()
      changePage(0)
      const allFeedback = draft.kind !== 'favorite'
      setQuery({ ...draft, q: draft.q?.trim(), tag: allFeedback ? draft.tag?.trim() : undefined,
        category: allFeedback ? draft.category?.trim() : undefined })
    }}>
      <label>类型<select value={draft.kind ?? ''} onChange={event => setDraft({ ...draft, kind: (event.target.value || undefined) as CollectionQuery['kind'] })}>
        <option value="">全部</option><option value="comment">评论</option><option value="favorite">收藏</option>
      </select></label>
      <label>运行器<select value={draft.ai ?? ''} onChange={event => setDraft({ ...draft, ai: (event.target.value || undefined) as CollectionQuery['ai'] })}>
        <option value="">全部</option>{harnesses.map(ai => <option value={ai} key={ai}>{harnessLabel[ai]}</option>)}
      </select></label>
      <label>消息角色<select value={draft.role ?? ''} onChange={event => setDraft({ ...draft, role: (event.target.value || undefined) as CollectionQuery['role'] })}>
        <option value="">全部</option><option value="user">提问</option><option value="assistant">回复</option>
      </select></label>
      <label>标签<input value={draft.tag ?? ''} maxLength={80} list="collection-tags" disabled={draft.kind === 'favorite'}
        onChange={event => setDraft({ ...draft, tag: event.target.value })} /></label>
      <datalist id="collection-tags">{taxonomy?.tags.map(row => <option key={row.tag} value={row.tag} />)}</datalist>
      <label>类别<input value={draft.category ?? ''} maxLength={120} list="collection-categories" disabled={draft.kind === 'favorite'}
        onChange={event => setDraft({ ...draft, category: event.target.value })} /></label>
      <datalist id="collection-categories">{(taxonomy?.categories.map(row => [row.key, row.label]) ?? Object.entries(feedbackCategories)).map(([key, title]) =>
        <option key={key} value={key} label={title} />)}</datalist>
      <label>关键词<input type="search" value={draft.q ?? ''} maxLength={200} onChange={event => setDraft({ ...draft, q: event.target.value })} /></label>
      <button type="submit">搜索</button>
    </form>
    {taxonomy && (taxonomy.categoriesWritable || taxonomy.tagsWritable) && <FeedbackTaxonomyEditor taxonomy={taxonomy} changed={() => {
      refreshTaxonomy()
      changePage(0)
      setQuery(previous => ({ ...previous }))
    }} />}
    {error ? <p role="alert">{error}</p> : !page ? <p role="status">正在读取…</p> : <>
      <ol className="comment-list">
        {page.items.map(item => <li className="comment-card" key={`${item.kind}/${item.id}`}>
          <div>
            <div className="comment-meta">
              <span>{item.kind === 'favorite' ? '收藏' : item.tag || '评论'}</span>
              {item.at !== null && <time>{stamp.format(item.at)}</time>}
            </div>
            {item.remark && <p>{item.remark}</p>}
            {item.feedback && <FeedbackSummary value={item.feedback} categories={taxonomy?.categories} />}
            {item.remark || item.feedback ? (item.text && <blockquote>{item.text}</blockquote>) : <p>{item.text || '附件消息'}</p>}
            <span className="comment-meta">{item.name}</span>
            {item.hasSnapshot && <FeedbackContext session={item.session} message={item.message} comment={item.id} />}
          </div>
          <button type="button" onClick={() => openMessage(item.session, item.message)}>跳到原消息</button>
        </li>)}
      </ol>
      {!page.items.length && <p>暂无匹配的评论或收藏</p>}
    </>}
    {exportError && <p role="alert">{exportError}</p>}
    <div className="folder-editor-actions">
      {(offset > 0 || page?.nextOffset != null) && <>
        <button type="button" disabled={!offset} onClick={() => changePage(Math.max(0, offset - collectionPageSize))}>上一页</button>
        <button type="button" disabled={page?.nextOffset == null} onClick={() => {
          if (page?.nextOffset != null) changePage(page.nextOffset)
        }}>下一页</button>
      </>}
      {query.kind !== 'favorite' && <button type="button" disabled={exporting || !page} onClick={() => void download()}>
        {exporting ? '正在导出…' : '导出评论 JSONL'}
      </button>}
      <button type="button" onClick={close}>关闭</button>
    </div>
  </dialog>
}
