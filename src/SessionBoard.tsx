import { useEffect, useRef, useState } from 'react'
import { Bot } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api } from './client.ts'
import { useSharedMarkdown } from './SharedMarkdown.ts'
import { ToolPanel } from './tool-panel.tsx'
import type { SessionBoardState, SessionRef } from './domain.ts'
import type { PlateEditorHandle } from 'virtual:codeyun-plate-editor'

type PlateEditor = NonNullable<typeof import('virtual:codeyun-plate-editor')['PlateEditor']>
type Status = { kind: 'loading' | 'saved' | 'saving' | 'off' | 'ai' | 'conflict' | 'error'; text?: string }
type Conflict = { content: string; revision: string }

const pollDelay = 2000
const saveDelay = 700
const problem = (error: unknown) => error instanceof Error ? error.message : String(error)

function BoardMarkdown({ text }: { text: string }) {
  const Renderer = useSharedMarkdown()
  return <div className="card-markdown board-markdown">
    {Renderer ? <Renderer text={text} /> : <Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown>}
  </div>
}

/**
 * 画板是会话里的 Markdown 工作状态空间。启用后服务端把画板 skill 注入运行上下文，
 * AI 用普通文件工具读写同一份文件；面板靠 revision 轮询发现 AI 的修改。
 */
export function SessionBoard({ session, writable, hosted, open, close }: {
  session: SessionRef; writable: boolean; hosted: boolean; open: boolean; close(): void
}) {
  const { ai, id } = session
  const [FormEditor, setFormEditor] = useState<PlateEditor>()
  const [draft, setDraft] = useState('')
  const [path, setPath] = useState('')
  const [file, setFile] = useState('')
  const [configured, setConfigured] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [editing, setEditing] = useState(false)
  const [status, setStatus] = useState<Status>({ kind: 'loading' })
  const [conflict, setConflict] = useState<Conflict>()
  const editor = useRef<PlateEditorHandle>(null)
  const draftRef = useRef('')
  const revisionRef = useRef('')
  const configuredRef = useRef(false)
  const enabledRef = useRef(false)
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const conflictRef = useRef(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const confirmedEnabled = useRef(false)
  const desiredEnabled = useRef<boolean | undefined>(undefined)
  const syncingEnabled = useRef(false)

  useEffect(() => {
    if (!hosted || !open) return
    const controller = new AbortController()
    void (async () => {
      try {
        const { PlateEditor } = await import('virtual:codeyun-plate-editor')
        if (!PlateEditor || controller.signal.aborted) return
        // 独立宿主不提供 CodeYun 的 Plate 编辑器时退回普通 textarea。
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
        const response = await fetch('/plugins/project-graph/plate.html', { signal })
        if (response.ok && (await response.text()).includes('<title>Plate 正文</title>') && !controller.signal.aborted) {
          setFormEditor(() => PlateEditor)
        }
      } catch { /* 可选编辑器，加载失败就用 textarea。 */ }
    })()
    return () => controller.abort()
  }, [hosted, open])

  function apply(state: SessionBoardState, replace: boolean) {
    setPath(state.path)
    setFile(state.file)
    setConfigured(state.configured)
    configuredRef.current = state.configured
    setEnabled(state.enabled)
    enabledRef.current = state.enabled
    confirmedEnabled.current = state.enabled
    revisionRef.current = state.revision
    if (replace) {
      draftRef.current = state.content
      setDraft(state.content)
      dirtyRef.current = false
      conflictRef.current = false
      setConflict(undefined)
    }
  }

  async function flush(force = false) {
    if (!configuredRef.current || savingRef.current) return
    if (!force && (!dirtyRef.current || conflictRef.current)) return
    const content = draftRef.current
    savingRef.current = true
    setStatus({ kind: 'saving' })
    try {
      const result = await api.saveSessionBoard({ ai, id }, content, revisionRef.current, force)
      if (result.conflict) {
        conflictRef.current = true
        setConflict({ content: result.content ?? '', revision: result.revision })
        setStatus({ kind: 'conflict' })
        return
      }
      revisionRef.current = result.revision
      dirtyRef.current = draftRef.current !== content
      setStatus({ kind: 'saved' })
      if (dirtyRef.current) schedule()
    } catch (error) {
      setStatus({ kind: 'error', text: problem(error) })
    } finally {
      savingRef.current = false
    }
  }

  function schedule() {
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => void flush(), saveDelay)
  }

  function change(value: string) {
    draftRef.current = value
    setDraft(value)
    dirtyRef.current = true
    if (configuredRef.current && !conflictRef.current) schedule()
  }

  // 预览是常态；双击画板进入统一 Markdown 编辑器，失焦或退出后回到预览。
  function beginEdit() {
    if (writable) setEditing(true)
  }

  function endEdit() {
    setEditing(false)
    void flush()
  }

  useEffect(() => {
    // 收起面板回到预览，下次打开仍从阅读状态开始。
    if (!open) { setEditing(false); clearTimeout(saveTimer.current); return }
    const controller = new AbortController()
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function initialize() {
      try {
        let state = await api.sessionBoard({ ai, id }, controller.signal)
        // 第一次打开画板就启用共享；用户之后手动关掉则保持关闭。
        if (!state.configured && writable) state = await api.configureSessionBoard({ ai, id }, true)
        if (cancelled) return
        apply(state, true)
        setStatus({ kind: state.enabled ? 'saved' : 'off' })
      } catch (error) {
        if (!cancelled) setStatus({ kind: 'error', text: problem(error) })
        return
      }
      timer = setTimeout(poll, pollDelay)
    }

    async function poll() {
      if (cancelled) return
      try {
        const state = await api.sessionBoard({ ai, id }, controller.signal)
        if (cancelled) return
        // 本地开关意图还没对齐时，以用户最后一次操作为准，避免轮询把复选框弹回去。
        if (!syncingEnabled.current && desiredEnabled.current === undefined) {
          setEnabled(state.enabled)
          enabledRef.current = state.enabled
          confirmedEnabled.current = state.enabled
        }
        if (savingRef.current) { /* 自己的写入还没落盘，下一轮再比较。 */ }
        else if (state.revision !== revisionRef.current) {
          if (!dirtyRef.current && !savingRef.current) {
            revisionRef.current = state.revision
            draftRef.current = state.content
            setDraft(state.content)
            setStatus({ kind: 'ai' })
          } else {
            conflictRef.current = true
            setConflict({ content: state.content, revision: state.revision })
            setStatus({ kind: 'conflict' })
          }
        }
      } catch { /* 轮询失败不打断编辑，下一轮再试。 */ }
      finally { if (!cancelled) timer = setTimeout(poll, pollDelay) }
    }

    void initialize()
    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
      clearTimeout(saveTimer.current)
      // 关闭面板或切换会话前把最后一次输入送出去；失败时保留在下次打开后的人工确认里。
      if (dirtyRef.current && !conflictRef.current) void flush().catch(() => {})
    }
  }, [open, ai, id, writable])

  function toggleEnabled(next: boolean) {
    if (!writable) return
    // 开关是异步对齐：界面立即跟手，后台只负责把最后一次意图同步给服务端。
    setEnabled(next)
    enabledRef.current = next
    desiredEnabled.current = next
    setStatus({ kind: 'saving' })
    void syncEnabled()
  }

  async function syncEnabled() {
    if (syncingEnabled.current) return
    syncingEnabled.current = true
    try {
      while (desiredEnabled.current !== undefined) {
        const next = desiredEnabled.current
        desiredEnabled.current = undefined
        try {
          const state = await api.configureSessionBoard({ ai, id }, next)
          setConfigured(state.configured)
          configuredRef.current = state.configured
          setPath(state.path)
          setFile(state.file)
          // 内容可能正在保存，别用较早的 revision 覆盖本地进度。
          if (!dirtyRef.current && !savingRef.current) revisionRef.current = state.revision
          confirmedEnabled.current = state.enabled
          // 请求期间又点过就继续对齐最后一次意图，不让旧响应把界面改回去。
          if (desiredEnabled.current === undefined) {
            setEnabled(state.enabled)
            enabledRef.current = state.enabled
            setStatus({ kind: state.enabled ? 'saved' : 'off' })
          }
        } catch (error) {
          if (desiredEnabled.current === undefined) {
            setEnabled(confirmedEnabled.current)
            enabledRef.current = confirmedEnabled.current
            setStatus({ kind: 'error', text: problem(error) })
          }
        }
      }
    } finally { syncingEnabled.current = false }
  }

  function takeLatest() {
    if (!conflict) return
    revisionRef.current = conflict.revision
    draftRef.current = conflict.content
    setDraft(conflict.content)
    dirtyRef.current = false
    conflictRef.current = false
    setConflict(undefined)
    setStatus({ kind: 'saved' })
  }

  function overwrite() {
    if (!conflict) return
    conflictRef.current = false
    setConflict(undefined)
    dirtyRef.current = true
    void flush(true)
  }

  const statusText = status.kind === 'loading' ? '加载中…' : status.kind === 'saving' ? '保存中…'
    : status.kind === 'off' ? 'AI 共享已关闭' : status.kind === 'ai' ? 'AI 已更新'
    : status.kind === 'conflict' ? 'AI 有更新' : status.kind === 'error' ? status.text ?? '保存失败' : '已保存'
  return <ToolPanel title="画板" className="tools session-board" headerClassName="cards-header" close={close}>
    <div className="board-bar">
      <label className="board-share" title={path || undefined}>
        <input type="checkbox" checked={enabled} disabled={!writable || status.kind === 'loading'}
          onChange={event => toggleEnabled(event.target.checked)} />
        <Bot size={14} aria-hidden="true" /><span>AI 共享</span>
      </label>
    </div>
    {conflict && <div className="board-conflict" role="status">
      <span>AI 也改了这块画板。</span>
      <button type="button" className="plain" onClick={takeLatest}>载入最新</button>
      <button type="button" className="plain" onClick={overwrite}>覆盖</button>
    </div>}
    <div className="board-body" onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void flush() }
      else if (event.key === 'Escape' && editing) { event.preventDefault(); endEdit() }
    }}>
      {status.kind === 'loading' ? <p className="aside-empty" role="status">正在读取画板…</p>
        : editing && writable ? (FormEditor ? <FormEditor ref={editor} modelValue={draft} markdown autoFocus hideToolbar
          saveOnEnter={false} onReady={() => {}} onModelValueChange={change}
          onSave={() => void flush()} onCancel={endEdit} onError={() => setFormEditor(undefined)} />
          : <textarea aria-label="画板正文" value={draft} autoFocus spellCheck={false}
            placeholder="记录架构、上下文，或用 Mermaid 画图…"
            onChange={event => change(event.target.value)}
            onBlur={endEdit} />)
        : <div className="board-preview" onDoubleClick={writable ? beginEdit : undefined}>
          {draft ? <BoardMarkdown text={draft} />
            : <p className="board-empty">{writable ? '画板还是空的。双击开始写，也可以让 AI 把方案画到这里。' : '画板还是空的。'}</p>}
        </div>}
    </div>
    <footer className="board-foot" title={path || undefined}>
      <span className="board-file">{file || '尚未建立画板文件'}</span>
      <span className="board-status" role="status">{statusText}</span>
    </footer>
    {!configured && !writable && <p className="aside-empty">当前会话只有查看权限。</p>}
  </ToolPanel>
}
