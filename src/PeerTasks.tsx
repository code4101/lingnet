import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, RequestError } from './client.ts'
import { harnessLabel, keyOf, type SessionRef } from './domain.ts'
import type { DirectoryPeer, PeerTaskConversation, PeerTaskInput, PeerTaskSession, PeerTaskType } from './peer-directory.ts'

const statusLabel: Record<PeerTaskSession['status'], string> = {
  pending: '排队中', running: '运行中', completed: '已完成', failed: '失败', unknown: '状态未知',
}
const taskTypes: Record<PeerTaskType, string> = { ask: '询问', diagnose: '排查', delegate: '委托修改', repair: '修复' }
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const active = (status: PeerTaskSession['status']) => status === 'pending' || status === 'running'

async function submissionKey(peerId: string, task: PeerTaskInput, sessionId: string | undefined) {
  const data = new TextEncoder().encode(JSON.stringify([location.pathname, peerId, sessionId, task]))
  const hash = await crypto.subtle.digest('SHA-256', data)
  return 'lingnet.peer-task.' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

type Screen = { kind: 'list' } | { kind: 'new' } | { kind: 'session'; id: string }

export function PeerTasks({ peer, token, close, openSession }: {
  peer?: DirectoryPeer; token: string; close(): void; openSession(session: SessionRef): void
}) {
  const [screen, setScreen] = useState<Screen>({ kind: 'list' })
  const [sessions, setSessions] = useState<PeerTaskSession[]>()
  const [conversation, setConversation] = useState<PeerTaskConversation>()
  const [compose, setCompose] = useState(false)
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const pending = useRef(new Map<string, string>())
  const sessionId = screen.kind === 'session' ? screen.id : undefined
  const peerId = peer?.id
  const canSubmit = !!peer?.capabilities.includes('turns')

  useEffect(() => {
    if (screen.kind === 'new') return
    const controller = new AbortController()
    const client = api.peerDirectory(token)
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        if (sessionId) {
          const next = peerId ? await client.taskSession(peerId, sessionId, controller.signal)
            : await client.archivedTask(sessionId, controller.signal)
          if (controller.signal.aborted) return
          setConversation(next)
          if (canSubmit && !next.archived && next.turns.some(turn => active(turn.status))) timer = setTimeout(load, 2000)
        } else {
          const next = peerId ? await client.tasks(peerId, controller.signal) : await client.archivedTasks(controller.signal)
          if (controller.signal.aborted) return
          setSessions(next)
        }
        setLoadError('')
      } catch (error) {
        if (controller.signal.aborted) return
        setLoadError(message(error))
        if (error instanceof RequestError && [401, 403, 404].includes(error.status)) {
          if (sessionId) setConversation(undefined)
          else setSessions(undefined)
        } else if (sessionId && peerId) timer = setTimeout(load, 5000)
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [peerId, token, screen.kind, sessionId, reload, canSubmit])

  function navigate(next: Screen) {
    setActionError('')
    setLoadError('')
    setCompose(false)
    setScreen(next)
  }

  async function act(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setActionError('')
    try { await operation() }
    catch (error) { setActionError(message(error)) }
    finally { setBusy(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!peer || !canSubmit) return
    const form = new FormData(event.currentTarget)
    const read = (field: string) => String(form.get(field) ?? '').trim()
    const task: PeerTaskInput = { instruction: read('instruction'), request_type: read('type') as PeerTaskType }
    if (read('title')) task.title = read('title')
    if (read('runtime')) task.runtime = read('runtime')
    if (read('model')) task.model = read('model')
    if (form.has('steer')) task.steer = true
    void act(async () => {
      const key = await submissionKey(peer.id, task, sessionId)
      let id = pending.current.get(key)
      try { id ??= sessionStorage.getItem(key) ?? undefined } catch { /* In-memory retry remains available. */ }
      id ??= crypto.randomUUID()
      pending.current.set(key, id)
      try { sessionStorage.setItem(key, id) } catch { /* Storage may be unavailable in a private context. */ }
      const turn = await api.peerDirectory(token).submitTask(peer.id, id, task, sessionId)
      pending.current.delete(key)
      try { sessionStorage.removeItem(key) } catch { /* Nothing was persisted. */ }
      navigate({ kind: 'session', id: turn.sessionId })
      setReload(value => value + 1)
    })
  }

  const current = conversation?.id === sessionId ? conversation : undefined
  const canAppend = canSubmit && !current?.archived
  const sendingDisabled = peer?.status === 'disabled'
  const label = peer ? '节点任务' : '旧节点任务记录'
  const form = peer && canSubmit && (screen.kind === 'new' || compose) && <form onSubmit={submit}>
    {screen.kind === 'new' && <label>任务标题<input name="title" maxLength={120} /></label>}
    <label>任务说明<textarea name="instruction" rows={4} required maxLength={20_000} /></label>
    <label>任务类型<select name="type" defaultValue="ask">
      {Object.entries(taskTypes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {peer.capabilities.includes('runtime_selection') && <details>
      <summary>运行器与模型</summary>
      <label>运行器<input name="runtime" maxLength={100} placeholder="使用对端默认值" /></label>
      <label>模型<input name="model" maxLength={160} placeholder="使用对端默认值" /></label>
    </details>}
    {peer.capabilities.includes('steer') && current?.turns.some(turn => turn.status === 'running') &&
      <label><input name="steer" type="checkbox" /> 并入运行中的轮次</label>}
    <div className="peer-directory-actions">
      <button type="submit" disabled={busy || sendingDisabled}>提交任务</button>
      <button type="button" disabled={busy} onClick={() => screen.kind === 'new' ? navigate({ kind: 'list' }) : setCompose(false)}>取消编辑</button>
    </div>
  </form>

  return <section className="peer-history" aria-label={label}>
    <div className="peer-directory-toolbar">
      <strong>{peer ? (peer.name || peer.nodeId) + ' · ' + label : label}</strong>
      <button type="button" disabled={busy} onClick={close}>返回通讯录</button>
      {screen.kind === 'session' && <button type="button" disabled={busy} onClick={() => navigate({ kind: 'list' })}>任务列表</button>}
      {screen.kind !== 'new' && <button type="button" disabled={busy} onClick={() => setReload(value => value + 1)}>刷新</button>}
    </div>
    {loadError && <p role="alert">{loadError}</p>}
    {actionError && <p role="alert">{actionError}</p>}
    {screen.kind === 'list' && <>
      {canSubmit && <div className="peer-directory-actions"><button type="button" disabled={busy || sendingDisabled}
        onClick={() => navigate({ kind: 'new' })}>新建任务</button></div>}
      {!sessions && !loadError && <p role="status">正在读取任务</p>}
      {sessions?.length === 0 && <p>暂无任务</p>}
      {!!sessions?.length && <ul className="peer-directory-list">
        {sessions.map(session => <li key={session.id}><div>
          <button type="button" onClick={() => navigate({ kind: 'session', id: session.id })}>{session.title}</button>
          <span>{(!canSubmit || session.archived) && active(session.status) ? '迁移时未结束 · 待核对' : statusLabel[session.status]}</span>
        </div></li>)}
      </ul>}
    </>}
    {screen.kind === 'session' && !current && !loadError && <p role="status">正在读取轮次</p>}
    {current && <>
      <div className="peer-directory-toolbar">
        <strong>{current.title}</strong>
        {canAppend && !compose && <button type="button" disabled={busy || sendingDisabled} onClick={() => setCompose(true)}>追加任务</button>}
      </div>
      {!peer && !!current.webSessions?.length && <div className="peer-directory-actions">
        {current.webSessions.map(session => <button key={keyOf(session)} type="button" onClick={() => openSession(session)}>
          打开原网页会话 · {harnessLabel[session.ai]}
        </button>)}
      </div>}
      <ol className="peer-directory-list">
        {current.turns.map(turn => <li key={turn.id}>
          <div><strong>{!canAppend && active(turn.status) ? '迁移时未结束 · 待核对'
            : turn.stage === '已取消' ? turn.stage : statusLabel[turn.status]}</strong>
            <span>{[turn.runtime, turn.model].filter(Boolean).join(' / ')}</span></div>
          <p className="peer-history-text">{turn.instruction}</p>
          {turn.reply && <p className="peer-history-text">{turn.reply}</p>}
          {turn.stage && turn.stage !== '已取消' && !turn.reply && <p>{turn.stage}</p>}
          {turn.error && turn.error !== turn.reply && <p>{turn.error}</p>}
          {canAppend && peer && active(turn.status) && peer.capabilities.includes('cancel') && <button type="button" disabled={busy}
            aria-label={'取消运行 ' + turn.instruction} onClick={() => void act(async () => {
              await api.peerDirectory(token).cancelTask(peer.id, turn.id)
              setReload(value => value + 1)
            })}>取消运行</button>}
        </li>)}
      </ol>
    </>}
    {form}
  </section>
}
