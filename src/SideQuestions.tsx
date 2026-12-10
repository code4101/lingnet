import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Image, X } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from './client.ts'
import { imageMime, nativeAttachmentSizes } from './attachments.ts'
import { keyOf, type SessionRef } from './domain.ts'
import { formatStamp } from './session-display.ts'
import { ToolPanel } from './tool-panel.tsx'

type Entry = {
  id: string; question: string; askedAt: number; imageCount?: number; images?: string[]
  answer?: string; error?: string; pending?: boolean
}
type History = Record<string, Entry[]>
type DraftImage = { file: File; src: string }
const empty: Entry[] = []
const stamp = { format: formatStamp }
const message = (error: unknown) => error instanceof Error ? error.message : '旁问失败'

function read<T>(key: string | undefined, storage: 'localStorage' | 'sessionStorage'): Record<string, T> {
  try {
    const data = key && JSON.parse(window[storage].getItem(key) || '{}')
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* Storage may be unavailable. */ }
  return {}
}

function write(key: string | undefined, storage: 'localStorage' | 'sessionStorage', data: object) {
  if (key) try { window[storage].setItem(key, JSON.stringify(data)) } catch { /* Storage may be full. */ }
}

function cachedRows(value: unknown): Entry[] {
  return Array.isArray(value) ? value.filter(row => typeof row?.id === 'string' && typeof row.question === 'string' &&
    Number.isFinite(row.askedAt) && Math.abs(row.askedAt) <= 8.64e15 && !row.pending &&
    (row.answer === undefined || typeof row.answer === 'string') && (row.error === undefined || typeof row.error === 'string')
  ).slice(-30).map(({ id, question, askedAt, imageCount, answer, error }) =>
    ({ id, question, askedAt, imageCount: Number.isInteger(imageCount) ? imageCount : undefined, answer, error })) : []
}

function inlineImage(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('无法读取图片'))
    reader.readAsDataURL(blob)
  })
}

export function SideQuestions({ owner, session, open, close }: {
  owner?: string; session?: SessionRef; open: boolean; close: () => void
}) {
  const historyKey = owner ? 'lingnet:btw:v2:' + owner : 'lingnet:btw:local'
  const branchKey = 'lingnet:side-threads:' + (owner ?? 'local')
  const [history, setHistory] = useState<History>(() => Object.fromEntries(
    Object.entries(read<Entry[]>(historyKey, 'localStorage')).map(([key, rows]) => [key, cachedRows(rows)]),
  ))
  const [branchIds] = useState(() => read<string>(branchKey, 'sessionStorage'))
  const [resetting, setResetting] = useState<string>()
  const [error, setError] = useState<{ key: string; message: string }>()
  const requests = useRef(new Map<AbortController, string>())
  const list = useRef<HTMLDivElement>(null)
  const scope = session ? keyOf(session) : ''
  const entries = history[scope] ?? empty
  const codex = session?.ai === 'codex'
  const pending = codex && entries.some(entry => entry.pending)

  useEffect(() => () => {
    for (const control of requests.current.keys()) control.abort()
    requests.current.clear()
  }, [])
  useLayoutEffect(() => {
    if (open && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [open, entries])

  function update(key: string, change: (rows: Entry[]) => Entry[]) {
    setHistory(previous => {
      const { [key]: current = empty, ...other } = previous
      const rows = change(current)
      const retained = new Set(rows.filter(row => !row.pending).slice(-30))
      const updated = { ...other, [key]: rows.filter(row => row.pending || retained.has(row)) }
      return Object.fromEntries(Object.entries(updated).filter(([, records], index, all) =>
        index >= all.length - 50 || records.some(row => row.pending)))
    })
  }

  function persist(key: string, change: (rows: Entry[]) => Entry[]) {
    const { [key]: rows, ...other } = read<Entry[]>(historyKey, 'localStorage')
    const next = change(cachedRows(rows)).slice(-30)
    write(historyKey, 'localStorage', Object.fromEntries(Object.entries({ ...other, [key]: next })
      .filter(([, stored]) => Array.isArray(stored) && stored.length).slice(-50)))
  }

  function submit(question: string, images: string[]) {
    if (!session || resetting === scope || (codex && [...requests.current.values()].includes(scope))) return false
    if (!question && !images.length) return false
    const control = new AbortController()
    const entry = { id: crypto.randomUUID(), question, images, askedAt: Date.now() }
    requests.current.set(control, scope)
    setError(undefined)
    update(scope, rows => [...rows, { ...entry, pending: true }])
    function finish(result: Pick<Entry, 'answer' | 'error'>) {
      if (control.signal.aborted) return
      update(scope, rows => rows.map(row => row.id === entry.id ? { ...row, ...result, pending: false } : row))
      persist(scope, rows => [...rows, { id: entry.id, question, askedAt: entry.askedAt, imageCount: images.length, ...result }])
    }
    const sideId = codex && typeof branchIds[scope] === 'string' ? branchIds[scope] : undefined
    void api.askSide(session, { question, images: images.map(src => src.slice(src.indexOf(',') + 1)), sideId }, control.signal)
      .then(result => {
        if (!control.signal.aborted && codex && result.sideId) {
          branchIds[scope] = result.sideId
          write(branchKey, 'sessionStorage', branchIds)
        }
        finish({ answer: result.answer })
      }).catch(reason => finish({ error: message(reason) })).finally(() => requests.current.delete(control))
    return true
  }

  async function restart() {
    if (!session || resetting || [...requests.current.values()].includes(scope)) return
    const control = new AbortController()
    requests.current.set(control, scope)
    setResetting(scope)
    setError(undefined)
    try {
      if (typeof branchIds[scope] === 'string') await api.closeSide(session, branchIds[scope], control.signal)
      if (control.signal.aborted) return
      delete branchIds[scope]
      write(branchKey, 'sessionStorage', branchIds)
      update(scope, () => [])
      persist(scope, () => [])
    } catch (reason) {
      if (!control.signal.aborted) setError({ key: scope, message: message(reason) })
    } finally {
      requests.current.delete(control)
      if (!control.signal.aborted) setResetting(undefined)
    }
  }

  if (!session) return null
  return <ToolPanel title="旁问" className="tools side-questions" hidden={!open} close={close} closeLabel="关闭旁问"
    action={<>
      <small title={codex ? '独立临时分支，可连续追问；不打断主任务、不写回主会话。空闲 30 分钟或服务重启后需重新开始。'
        : '每条旁问独立，带主会话上下文，不继承之前的旁问；不打断主任务、不写回主会话。'}>{codex ? '/side · 可追问' : '/btw · 单轮'}</small>
      {codex && <button type="button" className="plain side-reset" onClick={() => void restart()} disabled={pending || !!resetting}>重新开始</button>}
    </>}>
    <div ref={list} className="tools-content side-history" aria-live="polite">
      {entries.map(entry => <article key={entry.id}>
        <div className="side-question" tabIndex={0}>
          {!!entry.images?.length && <div className="side-images">{entry.images.map((src, index) =>
            <img src={src} alt={'提问图片 ' + (index + 1)} key={index} />)}</div>}
          {!entry.images?.length && !!entry.imageCount && <span>图片 ×{entry.imageCount} </span>}
          {entry.question}
          {!entry.pending && <button type="button" className="icon" aria-label="移除此条旁问"
            title={codex ? '移除显示记录（分支上下文仍保留）' : '删除'} onClick={() => {
              const keep = (rows: Entry[]) => rows.filter(row => row.id !== entry.id)
              update(scope, keep)
              persist(scope, keep)
            }}><X size={14} /></button>}
          <time dateTime={new Date(entry.askedAt).toISOString()}>{stamp.format(entry.askedAt)}</time>
        </div>
        {entry.pending ? <p role="status">在读会话上下文…</p>
          : entry.error ? <p role="alert">{entry.error}</p> : <Markdown remarkPlugins={[remarkGfm]}>{entry.answer}</Markdown>}
      </article>)}
      {error?.key === scope && <p role="alert">{error.message}</p>}
    </div>
    <SideComposer key={scope} codex={!!codex} disabled={!!pending || resetting === scope} submit={submit} />
  </ToolPanel>
}

function SideComposer({ codex, disabled, submit }: {
  codex: boolean; disabled: boolean; submit: (question: string, images: string[]) => boolean
}) {
  const [question, setQuestion] = useState('')
  const [images, setImages] = useState<DraftImage[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const preparing = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)

  async function add(files: File[]) {
    if (preparing.current || !files.length) return
    preparing.current = true
    setLoading(true)
    setError('')
    try {
      nativeAttachmentSizes([...images.map(image => image.file), ...files])
      const added = await Promise.all(files.map(async file => {
        const mime = imageMime(new Uint8Array(await file.slice(0, 12).arrayBuffer()))
        if (!mime) throw new Error('旁问仅支持 PNG、JPEG、WebP 和 GIF 图片')
        return { file, src: await inlineImage(new Blob([file], { type: mime })) }
      }))
      setImages(previous => [...previous, ...added])
    } catch (reason) { setError(message(reason)) }
    finally { preparing.current = false; setLoading(false) }
  }

  function send() {
    if (disabled || preparing.current || !submit(question.trim(), images.map(image => image.src))) return
    setQuestion('')
    setImages([])
    setError('')
  }

  return <form className="side-composer" onSubmit={event => { event.preventDefault(); send() }}>
    {!!images.length && <div className="side-images">{images.map(({ src }, index) =>
      <span key={index}><img src={src} alt={'待发送图片 ' + (index + 1)} />
        <button type="button" className="icon" aria-label={'移除图片 ' + (index + 1)}
          onClick={() => setImages(previous => previous.filter((_, position) => position !== index))}><X size={13} /></button>
      </span>)}</div>}
    <textarea rows={3} aria-label="旁问内容" maxLength={32000} value={question}
      placeholder={disabled && codex ? '正在回答，完成后可继续追问…' : codex ? '提问或继续追问（Enter 发送，可粘贴图片）' : '顺便问一句（Enter 发送，可粘贴图片）'}
      onChange={event => setQuestion(event.target.value)}
      onPaste={event => {
        const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'))
        if (!files.length) return
        event.preventDefault()
        void add(files)
      }}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) send()
      }} />
    {error && <p role="alert">{error}</p>}
    <div className="side-compose-actions">
      <input type="file" ref={fileInput} hidden multiple accept="image/png,image/jpeg,image/webp,image/gif" onChange={event => {
        const files = [...(event.target.files ?? [])]
        event.target.value = ''
        void add(files)
      }} />
      <button type="button" className="icon" aria-label="添加旁问图片" title="添加图片" disabled={loading}
        onClick={() => fileInput.current?.click()}><Image size={17} /></button>
      <button type="submit" className="icon" aria-label="发送旁问" title="发送旁问"
        disabled={disabled || loading || (!question.trim() && !images.length)}><ArrowUp size={18} /></button>
    </div>
  </form>
}

