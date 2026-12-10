import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './client.ts'
import { harnesses, harnessLabel, type SessionRef } from './domain.ts'
import type { DirectoryPeer, PeerDirectoryView, PeerManagement, PeerStatus, PeerTrashItem } from './peer-directory.ts'
import { connectionFields, looksLikePairing } from './peer-directory.ts'
import { PeerHistory } from './PeerHistory.tsx'
import { PeerTasks } from './PeerTasks.tsx'
import { PeerDeviceSettings } from './PeerDeviceSettings.tsx'

const statusLabel: Record<PeerStatus, string> = {
  available: '在线', degraded: '降级', disabled: '未开启接待', unknown: '未检查', error: '连不上',
}
function runtimeLabel(runtime: string) {
  const ai = harnesses.find(id => id === (runtime === 'cc' ? 'claude-code' : runtime))
  return ai ? harnessLabel[ai] : runtime || '—'
}
const copiedPairing = '已复制本机配置（含令牌，只发给自己的设备）'
type Form = { kind: 'edit'; peer?: DirectoryPeer } | { kind: 'import'; text?: string } |
  { kind: 'remove'; peer: DirectoryPeer }

function clipboardVisible(signal: AbortSignal) {
  return !signal.aborted && !document.hidden && window.frameElement?.getClientRects().length !== 0
}

export function PeerDirectory({ mode, close, openSession, embedded = false }: {
  mode: PeerManagement; close(): void; openSession(session: SessionRef): void; embedded?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const clipboard = useRef<AbortController>(null)
  const [token, setToken] = useState('')
  const [view, setView] = useState<PeerDirectoryView>()
  const [form, setForm] = useState<Form>()
  const [busy, setBusy] = useState(false)
  const [checkingPeer, setCheckingPeer] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pairing, setPairing] = useState('')
  const [showHistory, setShowHistory] = useState<{ peer?: string }>()
  const [trash, setTrash] = useState<{ peer: DirectoryPeer; items: PeerTrashItem[] }>()
  const [taskPeer, setTaskPeer] = useState<DirectoryPeer | 'archive'>()
  const [showDevice, setShowDevice] = useState(embedded)
  const client = api.peerDirectory(token)

  useEffect(() => () => clipboard.current?.abort(), [])
  useEffect(() => {
    if (!embedded) dialog.current?.showModal()
    if (mode !== 'host') return
    const controller = new AbortController()
    void api.peerDirectory().list(controller.signal).then(setView).catch(error => {
      if (!controller.signal.aborted) setError(error.message)
    })
    return () => controller.abort()
  }, [mode, embedded])

  async function run(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try { await operation() }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  function replace(peer: DirectoryPeer) {
    setView(current => current && ({ ...current, peers: current.peers.some(item => item.id === peer.id)
      ? current.peers.map(item => item.id === peer.id ? peer : item) : [...current.peers, peer] }))
  }

  function check(peer: DirectoryPeer) {
    void run(async () => {
      setCheckingPeer(peer.id)
      try { replace(await client.check(peer.id)) } finally { setCheckingPeer('') }
    })
  }

  function clipboardSignal() {
    clipboard.current?.abort()
    clipboard.current = new AbortController()
    return clipboard.current.signal
  }

  function reportPeer(peer: DirectoryPeer, action: string) {
    replace(peer)
    setNotice(peer.status === 'error' ? `${action}「${peer.name || peer.url}」，连通检查失败`
      : `${action}「${peer.name || peer.url}」`)
  }

  function importClipboard() {
    void run(async () => {
      const signal = clipboardSignal()
      setPairing('')
      let text = ''
      try { text = (await navigator.clipboard.readText()).trim() } catch { /* Manual import remains available. */ }
      if (!clipboardVisible(signal)) return
      if (!looksLikePairing(text)) { setForm({ kind: 'import' }); return }
      setForm(undefined)
      try { reportPeer(await client.import(text), '已导入') }
      catch (error) {
        if (clipboardVisible(signal)) setForm({ kind: 'import', text })
        throw error
      }
    })
  }

  function copyPairing() {
    void run(async () => {
      setForm(undefined)
      setPairing('')
      const signal = clipboardSignal()
      const config = await client.pairing(signal).catch(error => {
        if (!signal.aborted) throw error
      })
      if (!config || !clipboardVisible(signal)) return
      const text = JSON.stringify(config, null, 2)
      try { await navigator.clipboard.writeText(text) }
      catch {
        if (clipboardVisible(signal)) {
          setPairing(text)
          setNotice('浏览器未允许访问剪贴板，可手动复制下方配置')
        }
        return
      }
      if (clipboardVisible(signal)) setNotice(copiedPairing)
    })
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const entered = String(new FormData(event.currentTarget).get('token') ?? '').trim()
    void run(async () => {
      setView(await api.peerDirectory(entered).list())
      setToken(entered)
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const get = (key: string) => String(data.get(key) ?? '')
    if (!form) return
    void run(async () => {
      if (form.kind === 'edit') {
        const connection = connectionFields(get('url'))
        const url = connection.url, token = get('token').trim() || connection.token || '', name = get('name'), notes = get('notes')
        const result = form.peer
          ? await client.update(form.peer.id, { url, name, notes, ...(token ? { token } : {}) })
          : await client.add({ url, token, name, notes })
        reportPeer(result, form.peer ? '已保存' : '已添加')
      } else if (form.kind === 'import') reportPeer(await client.import(get('config')), '已导入')
      else {
        await client.delete(form.peer.id)
        setView(current => current && ({ ...current, peers: current.peers.filter(item => item.id !== form.peer.id) }))
      }
      setForm(undefined)
    })
  }

  function showForm(next: Form) {
    setPairing('')
    setError('')
    setNotice('')
    setForm(next)
  }

  function showTrash(peer: DirectoryPeer) {
    setForm(undefined)
    setPairing('')
    void run(async () => setTrash({ peer, items: await client.trash(peer.id) }))
  }

  function showMessages(history?: { peer?: string }) {
    setForm(undefined)
    setPairing('')
    setError('')
    setNotice('')
    setShowHistory(history)
  }

  function moveToTrash(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!trash) return
    const form = event.currentTarget
    const path = String(new FormData(form).get('path') ?? '')
    if (!path.trim() || !window.confirm('将 ' + path + ' 移入 ' + (trash.peer.name || trash.peer.nodeId) + ' 的回收站？')) return
    void run(async () => {
      const records = await client.trashFile(trash.peer.id, path)
      setTrash({ ...trash, items: [...records, ...trash.items] })
      form.reset()
    })
  }

  const content = <div className="peer-directory-content">
      <header><h2 id="peer-directory-title">{embedded ? '设备设置' : '节点通讯录'}</h2>
        <button type="button" onClick={close} aria-label={embedded ? '返回会话' : '关闭节点通讯录'}>{embedded ? '返回会话' : '关闭'}</button>
      </header>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!view && mode === 'token' && <form onSubmit={unlock}>
        <label>收件管理令牌<input name="token" type="password" autoComplete="off" required maxLength={512} /></label>
        <button type="submit" disabled={busy}>打开通讯录</button>
      </form>}
      {!view && mode === 'host' && !error && <p role="status">正在读取通讯录</p>}
      {view && !trash && !taskPeer && <button className="peer-history-toggle" type="button" disabled={busy}
        onClick={() => showMessages(showHistory ? undefined : {})}>{showHistory ? '返回通讯录' : '消息记录'}</button>}
      {view && showHistory && <PeerHistory token={token} initialPeer={showHistory.peer} canSendPath={view.local.canSendPath} />}
      {taskPeer && <PeerTasks key={taskPeer === 'archive' ? taskPeer : taskPeer.id}
        peer={taskPeer === 'archive' ? undefined : taskPeer} token={token} close={() => setTaskPeer(undefined)} openSession={openSession} />}
      {view && trash && <section aria-label="节点回收站">
        <div className="peer-directory-toolbar">
          <strong>{trash.peer.name || trash.peer.nodeId} · 回收站</strong>
          <button type="button" disabled={busy} onClick={() => showTrash(trash.peer)}>刷新</button>
          <button type="button" disabled={busy} onClick={() => { setTrash(undefined); setError('') }}>返回通讯录</button>
        </div>
        <form onSubmit={moveToTrash}>
          <label>对端文件或目录路径<input name="path" required maxLength={4096} /></label>
          <button type="submit" disabled={busy}>移入回收站</button>
        </form>
        {trash.items.length === 0 ? <p>回收站为空</p> : <ul className="peer-directory-list">
          {trash.items.map(item => <li key={item.id}>
            <strong>{item.name}</strong><p>{item.path}</p>
            <button type="button" disabled={busy} aria-label={'恢复 ' + item.name} onClick={() => void run(async () => {
              await client.restoreFile(trash.peer.id, item.id)
              setTrash({ ...trash, items: trash.items.filter(entry => entry.id !== item.id) })
            })}>恢复</button>
          </li>)}
        </ul>}
      </section>}
      {view && !showHistory && !trash && !taskPeer && <>
        {!embedded && <button className="peer-history-toggle" type="button" aria-expanded={showDevice}
          onClick={() => setShowDevice(value => !value)}>本机设置</button>}
        {showDevice && <PeerDeviceSettings token={token} changed={device => {
          setView(current => current && ({ ...current, local: { ...current.local,
            name: device.config.name, canExport: !!device.config.endpoint } }))
        }} />}
        <div className="peer-directory-toolbar">
          <span>{view.local.name}</span>
          <button type="button" disabled={busy} onClick={() => showForm({ kind: 'edit' })}>添加节点</button>
          <button type="button" disabled={busy} onClick={importClipboard}>导入配对</button>
          {view.taskArchive && <button type="button" disabled={busy} onClick={() => {
            setForm(undefined); setPairing(''); setError(''); setNotice(''); setTaskPeer('archive')
          }}>旧节点任务记录</button>}
          {view.local.canExport && <button type="button" disabled={busy} onClick={copyPairing}>复制本机配置</button>}
        </div>
        {pairing && <div className="peer-directory-pairing">
          <label>本机配对配置<textarea value={pairing} readOnly rows={3} onFocus={event => event.currentTarget.select()} /></label>
          <small>配置含节点令牌，只发给自己的设备。</small>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(pairing)
            setPairing('')
            setNotice(copiedPairing)
          })}>复制</button>
          <button type="button" onClick={() => setPairing('')}>隐藏</button>
        </div>}
        {form && <form onSubmit={submit} key={form.kind + ('peer' in form ? form.peer?.id ?? '' : '')}>
          {form.kind === 'edit' && <>
            <label>节点地址<input name="url" defaultValue={form.peer?.url} required maxLength={1600}
              onPaste={event => {
                const text = event.clipboardData.getData('text').trim()
                if (text.startsWith('{') || !looksLikePairing(text)) return
                const connection = connectionFields(text)
                const secret = event.currentTarget.form?.elements.namedItem('token')
                if (!(secret instanceof HTMLInputElement)) return
                event.preventDefault()
                event.currentTarget.value = connection.url
                secret.value = connection.token ?? ''
              }} /></label>
            <label>{form.peer ? '新节点令牌' : '节点令牌'}<input name="token" type="password" maxLength={512} autoComplete="off" /></label>
            <label>节点名称<input name="name" defaultValue={form.peer?.name} maxLength={120} /></label>
            <label>备注<input name="notes" defaultValue={form.peer?.notes} maxLength={1000} /></label>
          </>}
          {form.kind === 'import' && <label>配对配置<textarea name="config" required rows={3} maxLength={8192}
            defaultValue={form.text} placeholder="连接串或配对 JSON" /></label>}
          {form.kind === 'remove' && <p>从通讯录移除 {form.peer.name || form.peer.url}？</p>}
          <div className="peer-directory-actions">
            <button type="button" disabled={busy} onClick={() => setForm(undefined)}>取消</button>
            <button type="submit" disabled={busy}>{form.kind === 'remove' ? '确认移除' : '保存'}</button>
          </div>
        </form>}
        {!view.peers.length && !form && <p>暂无配对节点</p>}
        <ul className="peer-roster">
          {view.peers.map(peer => <li key={peer.id}>
            <button type="button" className="peer-directory-check" disabled={busy}
              aria-label={`检查 ${peer.name || peer.url} 连通性`}
              title={peer.error || (peer.checkedAt ? '检查于 ' +
                new Date(peer.checkedAt).toLocaleString('zh-CN', { hour12: false }) : '未检查')}
              onClick={() => check(peer)}>{checkingPeer === peer.id ? <span role="status">检查中</span>
                : <span className="peer-directory-status" data-status={peer.status}>{statusLabel[peer.status]}</span>}</button>
            <strong>{peer.name || peer.url}</strong>
            <span className="peer-directory-runtime" title={peer.configuredRuntime && (peer.status === 'error' || !peer.checkedAt)
              ? '上次确认的接待运行器' : '接待运行器'}>
              {runtimeLabel(peer.configuredRuntime)}</span>
            <span className="peer-directory-url" title={peer.url}>{peer.url}</span>
            <div className="peer-directory-actions">
              <button type="button" disabled={busy} onClick={() => showForm({ kind: 'edit', peer })}>编辑</button>
              {peer.capabilities.includes('messages') && <button type="button" disabled={busy}
                onClick={() => showMessages({ peer: peer.nodeId })}>发消息</button>}
              {(peer.capabilities.includes('turns') || peer.capabilities.includes('turn_history')) && <button type="button" disabled={busy} onClick={() => {
                setForm(undefined); setPairing(''); setError(''); setNotice(''); setTaskPeer(peer)
              }}>节点任务</button>}
              {peer.capabilities.includes('file_trash') && <button type="button" disabled={busy}
                onClick={() => showTrash(peer)}>回收站</button>}
              <button type="button" disabled={busy} onClick={() => showForm({ kind: 'remove', peer })}>移除</button>
            </div>
            {peer.notes && <p>{peer.notes}</p>}
            {peer.error && <p role="status">{peer.error}</p>}
          </li>)}
        </ul>
      </>}
    </div>
  const classes = 'folder-editor peer-directory'
  if (embedded) return <div className={classes + ' peer-directory-embedded'}>{content}</div>
  return <dialog ref={dialog} className={classes} aria-labelledby="peer-directory-title" onCancel={event => {
    event.preventDefault()
    close()
  }}>{content}</dialog>
}
