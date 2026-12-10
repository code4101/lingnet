import { useEffect, useId, useRef, useState } from 'react'
import { Folder } from 'lucide-react'
import { api } from './client.ts'
import { ComposerPopover } from './ComposerPopover.tsx'
import type { DirectoryEntry, DirectoryPage, SessionDocumentKind, WorkingDirectories } from './domain.ts'

const browse = 'browse'
export function directoryName(path: string) { return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path }

export function DirectoryPicker({ config, label, value, disabled, compact, fallback, change, note }: {
  config: WorkingDirectories; label: string; value: string; fallback?: string; note?: string
  disabled?: boolean; compact?: boolean; change(path: string): void
}) {
  const [open, show] = useState(false)
  const roots = config.browseRoots ?? []
  const samePath = (left: string, right: string) =>
    left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase()
  const defaultPath = fallback || config.default
  const defaultLabel = directoryName(defaultPath) || '工作目录'
  const isDefault = !value || samePath(value, defaultPath)
  const title = [value || defaultPath, note].filter(Boolean).join('\n')
  if (compact) {
    // 胶囊只显示目录名，宽度按内容取；文字满了直接裁掉，不给原生 select 留箭头槽。
    // 默认目录与 choices 里的同路径项合并成一行，不额外标“默认”。
    const rows = [
      { value: '', label: defaultLabel },
      ...(value && !isDefault && !config.choices.includes(value) ? [{ value, label: directoryName(value) }] : []),
      ...config.choices.filter(path => !samePath(path, defaultPath)).map(path => ({ value: path, label: directoryName(path) })),
    ]
    return <>
      <ComposerPopover className="composer-directory-choice" label={label} title={title} disabled={disabled}
        trigger={<><span className="composer-directory-name">{isDefault ? defaultLabel : directoryName(value)}</span>
          <Folder className="composer-directory-icon" size={14} aria-hidden="true" /></>}>
        {close => <div className="directory-list" role="group" aria-label={label}>
          {rows.map(row => {
            const picked = row.value === '' ? isDefault : samePath(row.value, value)
            return <button key={row.value} type="button" role="menuitemradio" aria-checked={picked}
              title={row.value || defaultPath} className={picked ? 'picked' : undefined} onClick={() => {
                if (!picked) change(row.value)
                close()
              }}>
              <span className="check" aria-hidden="true">{picked ? '✓' : ''}</span>{row.label}
            </button>
          })}
          {roots.length > 0 && <button type="button" onClick={() => { close(); show(true) }}>
            <span className="check" aria-hidden="true" />浏览目录…</button>}
        </div>}
      </ComposerPopover>
      {open && roots.length > 0 && <DirectoryBrowser roots={roots} close={() => show(false)} choose={path => { change(path); show(false) }} />}
    </>
  }
  return <>
    <select aria-label={label} aria-description={note} title={title} disabled={disabled} value={value} onChange={event => {
      if (event.target.value === browse) show(true)
      else change(event.target.value)
    }}>
      <option value="">运行器默认目录</option>
      {value && !config.choices.includes(value) && <option value={value} title={value}>{value}</option>}
      {config.choices.map(path => <option value={path} title={path} key={path}>{path}</option>)}
      {roots.length > 0 && <option value={browse}>浏览目录…</option>}
    </select>
    {open && roots.length > 0 && <DirectoryBrowser roots={roots} close={() => show(false)} choose={path => { change(path); show(false) }} />}
  </>
}

export function DirectoryBrowser({ roots, close, choose, documentKind, initialPath }: {
  roots: string[]; documentKind?: SessionDocumentKind; initialPath?: string; close(): void; choose(path: string): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const addressId = useId()
  const [navigation, navigate] = useState({ path: initialPath || roots[0]! })
  const { path } = navigation
  const [address, setAddress] = useState('')
  const [projects, setProjects] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ path: string; query: string; page?: DirectoryPage & { files?: DirectoryEntry[] }; error?: string }>()
  const current = result?.path === path && result.query === query ? result : undefined
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    if (documentKind) return
    const controller = new AbortController()
    void api.projectDirectories(controller.signal).then(result => {
      if (!controller.signal.aborted) setProjects(result.paths)
    }).catch(() => {})
    return () => controller.abort()
  }, [documentKind])
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const load = documentKind ? api.documentDirectories : api.directories
      void load(path, query, controller.signal).then(page => {
        if (!controller.signal.aborted) setResult({ path, query, page })
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ path, query, error: error instanceof Error ? error.message : String(error) })
      })
    }, query ? 160 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [navigation, path, query, documentKind])

  function enter(next: string) {
    setAddress('')
    setResult(undefined)
    setQuery('')
    navigate({ path: next })
  }

  function enterAddress() {
    const next = address.trim().replace(/^"(.+)"$/, '$1')
    if (next) enter(next)
  }

  return <dialog ref={dialog} className="folder-editor directory-browser" aria-labelledby={heading} onCancel={event => {
    event.preventDefault(); event.stopPropagation(); close()
  }}>
    <h2 id={heading}>{documentKind === 'file' ? '选择会话文件' : documentKind === 'directory' ? '选择会话目录' : '选择工作目录'}</h2>
    <label>开放根目录<select aria-label="开放根目录" value={roots.includes(path) ? path : ''} onChange={event => enter(event.target.value)}>
      {!roots.includes(path) && <option value="" disabled>返回根目录…</option>}
      {roots.map(root => <option value={root} key={root}>{root}</option>)}
    </select></label>
    {projects.length > 0 && <label>工程快捷入口<select aria-label="工程快捷入口" value={projects.includes(path) ? path : ''}
      onChange={event => enter(event.target.value)}>
      <option value="" disabled>选择工程…</option>
      {projects.map(project => <option value={project} title={project} key={project}>{project}</option>)}
    </select></label>}
    <div className="folder-directory-setting"><label htmlFor={addressId}>目录路径</label><div className="directory-address">
      <input id={addressId} value={address} maxLength={4096} placeholder={current?.page?.path ?? path} spellCheck={false}
        onChange={event => setAddress(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          enterAddress()
        }} />
      <button type="button" disabled={!address.trim()} onClick={enterAddress}>前往</button>
    </div></div>
    <label>{documentKind === 'file' ? '筛选本层文件或目录' : '筛选本层目录'}<input autoFocus value={query} maxLength={240} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} /></label>
    <nav className="directory-crumbs" aria-label="目录路径">
      {current?.page?.breadcrumbs.map((entry, index, items) => <button type="button" key={entry.path}
        aria-current={index === items.length - 1 ? 'location' : undefined} disabled={entry.path === current.page?.path}
        title={entry.path} onClick={() => enter(entry.path)}>{entry.name}</button>)}
    </nav>
    {current?.error ? <p role="alert">{current.error}</p> : !current?.page ? <p role="status">正在读取目录…</p> : <>
      <div className="directory-children" aria-label="子目录">
        {current.page.directories.map(entry => <button key={entry.path} type="button" title={entry.path}
          onClick={() => enter(entry.path)}>{entry.name}</button>)}
        {!current.page.directories.length && <p>没有匹配的子目录</p>}
      </div>
      {documentKind === 'file' && <div className="directory-children" aria-label="文件">
        {current.page.files?.map(entry => <button key={entry.path} type="button" title={entry.path}
          onClick={() => choose(entry.path)}>{entry.name}</button>)}
        {!current.page.files?.length && <p>没有匹配的文件</p>}
      </div>}
      {current.page.truncated && <p role="status">每类仅显示前 300 项，可筛选本层。</p>}
    </>}
    <div className="folder-editor-actions">
      <button type="button" onClick={close}>取消</button>
      {documentKind !== 'file' && <button type="button" disabled={!current?.page}
        onClick={() => { if (current?.page) choose(current.page.path) }}>使用当前目录</button>}
    </div>
  </dialog>
}
