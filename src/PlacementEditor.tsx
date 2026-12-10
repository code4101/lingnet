import { useEffect, useRef, useState } from 'react'
import { keyOf, sessionRows, type Folder, type Session, type SessionPlacement } from './domain.ts'

export function PlacementEditor({ item, folders, sessions, close, place }: {
  item: Session; folders: Folder[]; sessions: Session[]; close(): void; place(placement: SessionPlacement): Promise<boolean>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [folder, setFolder] = useState(item.folder)
  const [parent, setParent] = useState(item.parent ? keyOf(item.parent) : '')
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  const byKey = new Map(sessions.map(node => [keyOf(node), node]))
  const movable = (candidate: Session) => {
    const seen = new Set([keyOf(item)])
    for (let node: Session | undefined = candidate; node; node = node.parent ? byKey.get(keyOf(node.parent)) : undefined) {
      const key = keyOf(node)
      if (seen.has(key)) return false
      seen.add(key)
    }
    return true
  }
  const choices = sessionRows(sessions.filter(node => !node.archived && node.folder === folder), new Set())
    .filter(({ session }) => movable(session))

  return <dialog className="folder-editor" aria-labelledby="placement-title" ref={dialog} onCancel={event => {
    event.preventDefault(); if (!busy) close()
  }}><form onSubmit={event => {
    event.preventDefault()
    const chosen = choices.find(({ session }) => keyOf(session) === parent)?.session
    if (busy || (parent && !chosen)) return
    setBusy(true); setConflict(false)
    void place({ sourceFolder: item.folder, folder, parent: chosen ?? null, relative: null, after: false }).then(applied => {
      if (applied) close()
      else { setBusy(false); setConflict(true) }
    })
  }}>
    <h2 id="placement-title">调整会话位置</h2>
    <label>目标分组<select value={folder} onChange={event => { setFolder(event.target.value); setParent('') }}>
      {folders.filter(group => group.writable).map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
    </select></label>
    <label>父会话<select value={parent} onChange={event => setParent(event.target.value)}>
      <option value="">分组顶层</option>
      {choices.map(({ session, depth }) => <option key={keyOf(session)} value={keyOf(session)}>{'　'.repeat(Math.min(depth, 7))}{session.name}</option>)}
    </select></label>
    {conflict && <p role="alert">位置未变更，请刷新后再试。</p>}
    <div className="folder-editor-actions">
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="submit" disabled={busy || (folder === item.folder && parent === (item.parent ? keyOf(item.parent) : ''))}>移动</button>
    </div>
  </form></dialog>
}
