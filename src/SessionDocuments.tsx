import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { File, Folder } from 'lucide-react'
import { createPortal } from 'react-dom'
import { api } from './client.ts'
import { ToolPanel } from './tool-panel.tsx'
import { DirectoryBrowser } from './DirectoryPicker.tsx'
import { createLongPress } from './long-press.ts'
import type { SessionDocument, SessionDocumentKind, SessionRef } from './domain.ts'

type MenuTarget = { trigger: HTMLElement; item?: SessionDocument; x: number; y: number }
const problem = (error: unknown) => error instanceof Error ? error.message : String(error)

function initialDirectory(cwd: string | undefined, roots: readonly string[]) {
  if (!cwd) return undefined
  function normalize(path: string) {
    const clean = path.replaceAll('\\', '/').replace(/\/+$/, '')
    return /^[a-z]:/i.test(clean) ? clean.toLowerCase() : clean
  }
  const path = normalize(cwd)
  return roots.some(root => path === normalize(root) || path.startsWith(normalize(root) + '/')) ? cwd : undefined
}

export function SessionDocuments({ target, cwd, roots, writable, open, close, title = '会话文件', outline }: {
  target: SessionRef; cwd?: string; roots: string[]; writable: boolean; open: boolean; close(): void
  title?: string; outline?: ReactNode
}) {
  const [items, setItems] = useState<SessionDocument[]>()
  const [picker, setPicker] = useState<{ kind: SessionDocumentKind; path?: string }>()
  const [menu, setMenu] = useState<MenuTarget>()
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const [press] = useState(createLongPress)
  const { ai, id } = target

  useEffect(() => {
    if (!open) { setMenu(undefined); setPicker(undefined); press.cancel(); return }
    const controller = new AbortController()
    void api.sessionDocuments({ ai, id }, controller.signal).then(rows => {
      if (!controller.signal.aborted) { setItems(rows); setError('') }
    }).catch(reason => {
      if (!controller.signal.aborted) { setItems(undefined); setError(problem(reason)) }
    })
    return () => { controller.abort(); press.cancel() }
  }, [open, ai, id, revision, press])

  async function change(operation: () => Promise<unknown>) {
    if (!writable || writing.current) return
    writing.current = true
    setError('')
    setBusy(true)
    try { await operation(); setRevision(before => before + 1) }
    catch (reason) { setError(problem(reason)) }
    finally { writing.current = false; setBusy(false) }
  }

  function showMenu(origin: EventTarget | null, panel: HTMLElement, x?: number, y?: number) {
    if (!writable || busy || !items) return
    const row = origin instanceof Element ? origin.closest<HTMLElement>('[data-document-path]') : null
    const trigger = row ?? panel
    const rect = trigger.getBoundingClientRect()
    setMenu({ trigger, item: items.find(item => item.path === row?.dataset.documentPath), x: x ?? rect.left, y: y ?? rect.bottom })
  }

  function add(kind: SessionDocumentKind) {
    setMenu(undefined)
    setPicker({ kind, path: initialDirectory(cwd, roots) })
  }

  return <ToolPanel title={title} close={close}>
    {outline}
    <div className="tools-content session-document-panel" tabIndex={writable ? 0 : undefined} aria-busy={busy || !items && !error}
      onTouchStart={event => { if (writable) press.touchStart(event.nativeEvent) }}
      onTouchMove={event => press.touchMove(event.nativeEvent)} onTouchEnd={press.cancel} onTouchCancel={press.cancel}
      onClickCapture={press.click}
      onContextMenu={event => {
        if (!writable || busy || !items) return
        event.preventDefault()
        showMenu(event.target, event.currentTarget, event.clientX || undefined, event.clientY || undefined)
      }}
      onKeyDown={event => {
        if ((event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) || !writable || busy || !items) return
        event.preventDefault()
        showMenu(event.target, event.currentTarget)
      }}>
      {error && <p role="alert">{error} {!items && <button type="button" className="plain" onClick={() => {
        setError(''); setRevision(before => before + 1)
      }}>重试</button>}</p>}
      {!items && !error && <p role="status">加载中…</p>}
      {items?.length === 0 && <p className="aside-empty">{writable ? '右键或长按，添加会话文件或目录' : ''}</p>}
      {!!items?.length && <ul className="session-document-list">
        {items.map(item => <li key={item.path} data-document-path={item.path}>
          {item.kind === 'file' ? <a href={api.sessionDocumentUrl(target, item.path)} title={`下载文件：${item.path}`} download>
            <File size={15} /> <span>{item.name}</span>
          </a> : writable ? <button type="button" title={`浏览目录：${item.path}`} disabled={busy} onClick={() => setPicker({ kind: 'file', path: item.path })}>
            <Folder size={15} /> <span>{item.name}</span>
          </button> : <span title={item.path}><Folder size={15} /> {item.name}</span>}
        </li>)}
      </ul>}
    </div>
    {menu && open && writable && <DocumentMenu target={menu} close={() => setMenu(undefined)} add={add}
      remove={item => {
        setMenu(undefined)
        void change(() => api.removeSessionDocument(target, item.path))
      }} />}
    {picker && open && writable && <DirectoryBrowser documentKind={picker.kind} roots={roots} initialPath={picker.path} close={() => setPicker(undefined)}
      choose={path => {
        setPicker(undefined)
        void change(() => api.addSessionDocument(target, path, picker.kind))
      }} />}
  </ToolPanel>
}

function DocumentMenu({ target, close, add, remove }: {
  target: MenuTarget; close(): void; add(kind: SessionDocumentKind): void; remove(item: SessionDocument): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current!
    element.style.left = Math.max(4, Math.min(target.x, innerWidth - element.offsetWidth - 4)) + 'px'
    element.style.top = Math.max(4, Math.min(target.y, innerHeight - element.offsetHeight - 4)) + 'px'
    element.querySelector('button')?.focus()
  }, [target])
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) close()
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [close])
  return createPortal(<div ref={ref} className="context document-menu" role="menu" aria-label="会话文件操作"
    onContextMenu={event => event.preventDefault()} onKeyDown={event => {
      if (event.key === 'Tab') { close(); return }
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        const focus = target.trigger.querySelector<HTMLElement>('a, button') ?? target.trigger
        focus.focus()
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      const buttons = [...event.currentTarget.querySelectorAll('button')]
      const active = buttons.indexOf(event.target as HTMLButtonElement)
      buttons[(active + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length]?.focus()
    }}>
    <button type="button" role="menuitem" onClick={() => add('directory')}>添加目录</button>
    <button type="button" role="menuitem" onClick={() => add('file')}>添加文件</button>
    {target.item && <><hr role="separator" /><button type="button" role="menuitem" onClick={() => remove(target.item!)}>从会话移除</button></>}
  </div>, document.body)
}

