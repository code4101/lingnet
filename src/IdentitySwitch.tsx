import { useEffect, useMemo, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { api, setViewAs } from './client.ts'
import type { Viewer } from './domain.ts'

type Account = { id: string; name: string; superuser: boolean }

/**
 * 超管预览他人视角。预览权限是双方交集：先有自己本来能看的，再看对方能看的；
 * 写操作仍按真实登录者执行，所以这里只负责切换读取身份。
 */
export function IdentitySwitch({ viewer, close }: { viewer?: Viewer; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [accounts, setAccounts] = useState<Account[]>()
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    const controller = new AbortController()
    api.identityAccounts(controller.signal).then(({ accounts }) => {
      if (!controller.signal.aborted) setAccounts(accounts)
    }).catch(problem => {
      if (!controller.signal.aborted) setError(problem instanceof Error ? problem.message : String(problem))
    })
    return () => controller.abort()
  }, [])
  const actual = viewer?.actual
  const current = viewer?.id
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return (accounts ?? []).filter(account => account.id !== current && account.id !== actual?.id &&
      (!needle || account.name.toLowerCase().includes(needle) || account.id.includes(needle)))
  }, [accounts, query, current, actual?.id])
  const choose = (id?: string) => { setViewAs(id); location.reload() }
  return <dialog ref={dialog} className="folder-editor identity-switch" aria-labelledby="identity-switch-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="identity-switch-body">
      <h2 id="identity-switch-title">切换身份</h2>
      <p className="identity-switch-hint">以对方的可见范围查看分组和会话；权限取双方交集，写操作仍按你自己的账号执行。</p>
      {actual && <div className="identity-switch-current">
        <span>正在以 <strong>{viewer?.name}</strong> 查看</span>
        <button type="button" onClick={() => choose(undefined)}>退出预览</button>
      </div>}
      <label className="identity-switch-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" value={query} autoFocus placeholder="搜索账号" onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="identity-switch-list">
        {!accounts && !error && <p role="status">正在读取账号…</p>}
        {error && <p role="alert">{error}</p>}
        {accounts && !shown.length && <p role="status">没有匹配的账号</p>}
        {shown.map(account => <button key={account.id} type="button" className="identity-account" onClick={() => choose(account.id)}>
          <span>{account.name}</span>
          {account.superuser && <small className="identity-account-badge">超管</small>}
          <small className="identity-account-id">{account.id}</small>
        </button>)}
      </div>
      <div className="folder-editor-actions"><button type="button" onClick={close}>取消</button></div>
    </div>
  </dialog>
}
