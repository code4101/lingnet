import { useEffect, useState } from 'react'
import { api } from './client.ts'
import { folderRoles, type FolderGrants, type FolderRole } from './domain.ts'

const labels: Record<FolderRole, string> = { manage: '管理', edit: '编辑', read: '只读' }

export function FolderSharing({ id, back, saved }: { id: string; back(): void; saved(): void }) {
  const [values, setValues] = useState<Record<FolderRole, string>>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const request = new AbortController()
    void api.folderPermissions(id, request.signal).then(({ permissions }) => {
      if (!request.signal.aborted) setValues({ manage: permissions.manage.join('\n'), edit: permissions.edit.join('\n'), read: permissions.read.join('\n') })
    }).catch(problem => {
      if (!request.signal.aborted) setError(problem instanceof Error ? problem.message : String(problem))
    })
    return () => request.abort()
  }, [id])

  async function submit() {
    if (!values || busy) return
    setBusy(true); setError('')
    const grants = Object.fromEntries(folderRoles.map(role => [role,
      values[role].split(/[\n,，]+/u).map(value => value.trim()).filter(Boolean),
    ])) as FolderGrants
    try { await api.replaceFolderPermissions(id, grants); saved() }
    catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); setBusy(false) }
  }

  return <form onSubmit={event => { event.preventDefault(); void submit() }}>
    <h2 id="folder-editor-title">分组权限</h2>
    <p>每行填写一个宿主账号 ID。管理档第一位是分组拥有者。</p>
    {values && folderRoles.map(role => <label key={role}>{labels[role]}
      <textarea rows={2} value={values[role]} disabled={busy} onChange={event => setValues({ ...values, [role]: event.target.value })} />
    </label>)}
    {!values && !error && <p role="status">正在读取…</p>}
    {error && <p role="alert">{error}</p>}
    <div className="folder-editor-actions">
      <button type="button" disabled={busy} onClick={back}>返回</button>
      <button type="submit" disabled={busy || !values}>保存权限</button>
    </div>
  </form>
}
