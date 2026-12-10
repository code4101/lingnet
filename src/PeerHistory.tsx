import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from './client.ts'
import type { PeerConversation, PeerHistoryMessage, PeerHistoryPage, PeerSpeedTest } from './peer-messages.ts'
import { peerUploadChunkBytes } from './peer-messages.ts'

const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const status: Record<PeerHistoryMessage['status'], string> = {
  received: '已收到', receiving: '接收中', sending: '发送中', sent: '已送达', unconfirmed: '送达待确认', failed: '失败', cancelled: '已取消',
}

type MessageDraft = { text: string; id?: string }
type FileActivity = { name: string; done: number; size: number; stage: 'upload' | 'sending' | 'fetching' }
type FilePath = { mode: 'fetch' | 'local'; value: string }

export function PeerHistory({ token, initialPeer, canSendPath, onBack, onRead, archiveOnly }: {
  token: string; initialPeer?: string; canSendPath?: boolean; onBack?: () => void; onRead?: () => void; archiveOnly?: boolean
}) {
  const [threads, setThreads] = useState<PeerConversation[]>()
  const [active, setActive] = useState(initialPeer)
  const [history, setHistory] = useState<PeerHistoryPage>()
  const [drafts, setDrafts] = useState(() => new Map<string, MessageDraft>())
  const [busy, setBusy] = useState(false)
  const [upload, setUpload] = useState<FileActivity>()
  const [filePath, setFilePath] = useState<FilePath>()
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const changing = useRef(false)
  const revision = useRef(0)
  const timeline = useRef<HTMLOListElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const fileMenu = useRef<HTMLDetailsElement>(null)
  const cancelFile = useRef<(() => void) | undefined>(undefined)
  const followLatest = useRef(true)
  const peer = threads?.find(item => item.key === active)
  const draft = active ? drafts.get(active) : undefined

  useLayoutEffect(() => {
    if (followLatest.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight
  }, [history])

  function merge(page: PeerHistoryPage) {
    setHistory(current => {
      if (!current) return page
      const newest = new Set(page.items.map(item => item.key))
      if (!current.items.some(item => newest.has(item.key))) return page
      return { items: [...current.items.filter(item => !newest.has(item.key)), ...page.items], nextBefore: current.nextBefore }
    })
  }

  useEffect(() => {
    const controller = new AbortController()
    const client = api.peerMessages(token)
    let refreshing = false
    async function refresh() {
      if (refreshing || changing.current || document.visibilityState === 'hidden') return
      refreshing = true
      const requested = revision.current
      try {
        const [list, page] = await Promise.all([client.list(controller.signal), active ? client.page(active, undefined, controller.signal) : undefined])
        if (!controller.signal.aborted && requested === revision.current) {
          setThreads(list)
          if (page) merge(page)
        }
      } catch (error) {
        if (!controller.signal.aborted && requested === revision.current) setError(error instanceof Error ? error.message : '节点消息读取失败')
      } finally { refreshing = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => { clearInterval(timer); controller.abort() }
  }, [token, active])

  function select(key?: string) {
    setError('')
    setNotice('')
    setHistory(undefined)
    setFilePath(undefined)
    setActive(key)
    followLatest.current = true
  }

  function setDraft(key: string, value?: MessageDraft) {
    setDrafts(previous => {
      const next = new Map(previous)
      if (value?.text) next.set(key, value)
      else next.delete(key)
      return next
    })
  }

  async function run(operation: () => Promise<void>) {
    if (changing.current) return
    changing.current = true
    revision.current++
    setBusy(true)
    setError('')
    setNotice('')
    try { await operation() }
    catch (error) { setError(error instanceof Error ? error.message : '节点消息操作失败') }
    finally { changing.current = false; setBusy(false) }
  }

  async function markRead() {
    const client = api.peerMessages(token)
    await client.read(active!)
    const [list, page] = await Promise.all([client.list(), client.page(active!)])
    setThreads(list)
    merge(page)
    onRead?.()
  }

  async function deliver(key: string, peerId: string, id: string, text: string) {
    const failure = await api.peerDirectory(token).send(peerId, id, text).then(() => undefined, error => error as Error)
    const latest = await api.peerMessages(token).page(key).catch(() => undefined)
    if (latest) merge(latest)
    if (failure && !latest?.items.some(item => item.kind === 'text' && item.direction === 'out' && item.id === id && item.status === 'sent')) {
      throw failure
    }
    setDrafts(current => {
      if (current.get(key)?.id !== id) return current
      const next = new Map(current)
      next.delete(key)
      return next
    })
  }

  function sendText() {
    if (!active || !peer?.peerId || !draft?.text.trim() || changing.current) return
    const id = draft.id ?? crypto.randomUUID()
    setDraft(active, { text: draft.text, id })
    followLatest.current = true
    void run(() => deliver(active, peer.peerId!, id, draft.text))
  }

  async function download(id: string, name: string) {
    const blob = await api.peerMessages(token).file(id)
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = name
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function sendFiles(files: readonly File[]) {
    const id = peer?.peerId
    if (!id || !active || files.length === 0 || changing.current) return
    const key = active
    const client = api.peerDirectory(token)
    followLatest.current = true
    void run(async () => {
      const failures: string[] = []
      for (const file of files) {
        const transfer = crypto.randomUUID().replaceAll('-', '')
        const controller = new AbortController()
        cancelFile.current = () => controller.abort()
        const update = (done: number, stage: FileActivity['stage'] = 'upload') => setUpload({ name: file.name, size: file.size, done, stage })
        update(0)
        try {
          await client.offerFile(id, { id: transfer, name: file.name, size: file.size }, controller.signal)
          for (let offset = 0; offset < file.size; offset += peerUploadChunkBytes) {
            const end = Math.min(file.size, offset + peerUploadChunkBytes)
            await client.uploadFileChunk(id, transfer, offset, file.slice(offset, end), controller.signal)
            update(end)
          }
          controller.signal.throwIfAborted()
          cancelFile.current = undefined
          update(file.size, 'sending')
          await client.sendFile(id, transfer)
        } catch (error) {
          await client.cancelFile(id, transfer).catch(() => {})
          if (!controller.signal.aborted) failures.push(file.name + ' · ' + (error instanceof Error ? error.message : '发送失败'))
        } finally {
          cancelFile.current = undefined
          setUpload(undefined)
          await api.peerMessages(token).page(key).then(merge).catch(() => {})
        }
        if (controller.signal.aborted) break
      }
      if (failures.length) throw new Error(failures.join('；'))
    })
  }

  function transferPath() {
    const id = peer?.peerId
    const path = filePath?.value.trim()
    if (!active || !id || !path || changing.current) return
    const key = active
    const local = filePath?.mode === 'local'
    const transfer = crypto.randomUUID().replaceAll('-', '')
    const client = api.peerDirectory(token)
    followLatest.current = true
    setFilePath(undefined)
    void run(async () => {
      let cancellation: Promise<{ ok: true }> | undefined
      let running = true
      const refresh = async () => {
        const page = await api.peerMessages(token).page(key).catch(() => undefined)
        if (running && page) merge(page)
      }
      const timer = setInterval(() => void refresh(), 1000)
      setUpload({ name: path, stage: local ? 'sending' : 'fetching', size: 0, done: 0 })
      if (!local) cancelFile.current = () => {
        cancellation ??= client.cancelFetch(id, transfer, path)
        void cancellation.catch(error => setError(error instanceof Error ? error.message : '取消取回失败'))
      }
      try { await (local ? client.sendPath(id, transfer, path) : client.fetchFile(id, transfer, path)) }
      catch (error) {
        if (!cancellation || !await cancellation.then(() => true, () => false)) throw error
      } finally {
        clearInterval(timer)
        running = false
        cancelFile.current = undefined
        setUpload(undefined)
        await api.peerMessages(token).page(key).then(merge).catch(() => {})
      }
    })
  }

  return <section className={dragging ? 'peer-history peer-file-drop' : 'peer-history'} aria-label="节点消息记录"
    onDragOver={event => {
      if (!peer?.peerId || busy || !event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      setDragging(true)
    }} onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    }} onDrop={event => {
      if (!event.dataTransfer.files.length) return
      event.preventDefault()
      setDragging(false)
      sendFiles(Array.from(event.dataTransfer.files))
    }}>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {active ? <>
      <div className="peer-directory-toolbar">
        <button type="button" disabled={busy} onClick={onBack ?? (() => select())}>返回消息列表</button>
        <strong>{peer?.name ?? active}</strong>
        {!!peer?.unread && <button type="button" disabled={busy} onClick={() => void run(markRead)}>标为已读</button>}
        {peer?.peerId && <PeerSpeed key={peer.peerId} id={peer.peerId} token={token} />}
      </div>
      {archiveOnly && <p className="aside-empty">节点收发尚未切换，历史消息和已核验的附件可以查看。</p>}
      {history?.nextBefore && <button type="button" disabled={busy} onClick={() => void run(async () => {
        const older = await api.peerMessages(token).page(active, history.nextBefore!)
        setHistory(current => current && ({ items: [...older.items, ...current.items.filter(item => !older.items.some(row => row.key === item.key))],
          nextBefore: older.nextBefore }))
      })}>加载更早消息</button>}
      {history?.items.length === 0 && <p>暂无消息</p>}
      <ol className="peer-directory-list peer-history-timeline" ref={timeline} onScroll={event => {
        const list = event.currentTarget
        followLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80
      }}>
        {history?.items.map(item => <li key={item.key}>
          <div><span>{item.direction === 'out' ? '发出' : '收到'} · {status[item.status]}</span><time>{time.format(item.createdAt)}</time></div>
          {item.text && <p className="peer-history-text">{item.text}</p>}
          {item.file && <p title={item.file.localPath}>{item.file.download ? token ? <button type="button" disabled={busy}
            onClick={() => void run(() => download(item.file!.download!, item.file!.name))}>下载 {item.file.name}</button>
            : <a href={api.peerMessages().fileUrl(item.file.download)} download={item.file.name}>下载 {item.file.name}</a> : item.file.name}
            {item.file.canReveal && <button type="button" disabled={busy} onClick={() => void run(async () => {
              await api.peerMessages(token).reveal(item.id)
              setNotice('已请求本机文件管理器显示文件')
            })}>在文件夹中显示</button>}
          </p>}
          {item.file?.localPath && <small className="peer-history-local-path">{item.file.localPath}</small>}
          {item.file?.done !== undefined && <progress max={item.file.size || 1} value={item.file.done}
            aria-label={'传输 ' + item.file.name} />}
          {item.file?.retryFetch && peer?.peerId && !busy && <button type="button" onClick={() => void run(async () => {
            try { await api.peerDirectory(token).fetchFile(peer.peerId!, item.id, item.file!.retryFetch!) }
            finally { await api.peerMessages(token).page(active).then(merge).catch(() => {}) }
          })}>重试保存到收件目录</button>}
          {item.file?.canRetry && peer?.peerId && <button type="button" disabled={busy} onClick={() => void run(async () => {
            try { await api.peerDirectory(token).sendFile(peer.peerId!, item.id) }
            finally { await api.peerMessages(token).page(active).then(merge).catch(() => {}) }
          })}>重试文件送达</button>}
          {item.file?.canCancel && peer?.peerId && !busy && <button type="button" onClick={() => void run(async () => {
            try { await api.peerDirectory(token).cancelFile(peer.peerId!, item.id) }
            finally { await api.peerMessages(token).page(active).then(merge).catch(() => {}) }
          })}>取消未完成上传</button>}
          {item.error && <p>{item.error}</p>}
          {item.kind === 'text' && item.status === 'unconfirmed' && item.direction === 'out' && peer?.peerId &&
            <button type="button" disabled={busy} onClick={() => void run(() => deliver(active, peer.peerId!, item.id, item.text))}>重试送达</button>}
        </li>)}
      </ol>
      {upload && <div className="peer-directory-toolbar peer-file-progress">
        <span role="status">{upload.stage === 'upload' ? '上传到本机' : upload.stage === 'fetching' ? '从对方取回' : '等待对端确认'} · {upload.name}</span>
        {upload.stage === 'upload' && <progress value={upload.done} max={upload.size || 1} aria-label={'上传 ' + upload.name} />}
        {upload.stage !== 'sending' && <button type="button" onClick={() => cancelFile.current?.()}>
          {upload.stage === 'upload' ? '取消上传' : '取消取回'}
        </button>}
      </div>}
      {peer?.peerId && filePath && <form onSubmit={event => { event.preventDefault(); transferPath() }}>
        <label>{filePath.mode === 'local' ? '本机文件或目录路径' : '对端文件或目录路径'}
          <input value={filePath.value} onChange={event => setFilePath({ mode: filePath.mode, value: event.target.value })} required maxLength={4096} />
        </label>
        <div className="peer-directory-actions">
          <button type="button" onClick={() => setFilePath(undefined)}>取消</button>
          <button type="submit" disabled={!filePath.value.trim()}>{filePath.mode === 'local' ? '发送文件' : '取回'}</button>
        </div>
      </form>}
      {peer?.peerId && <form className="peer-message-compose" onSubmit={event => { event.preventDefault(); sendText() }}>
        <textarea aria-label={'发给 ' + peer.name} placeholder="输入消息" rows={2} maxLength={20_000}
          value={draft?.text ?? ''} disabled={busy} onChange={event => setDraft(active, { text: event.target.value })}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files)
            if (!files.length) return
            event.preventDefault()
            sendFiles(files)
          }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              sendText()
            }
          }} />
        <input type="file" aria-label="选择发送文件" hidden multiple ref={picker} onChange={event => {
          sendFiles(Array.from(event.currentTarget.files ?? []))
          event.currentTarget.value = ''
        }} />
        <details ref={fileMenu} className="peer-file-menu">
          <summary>文件</summary>
          <div>
            <button type="button" disabled={busy} onClick={() => { fileMenu.current?.removeAttribute('open'); picker.current?.click() }}>选择文件发送</button>
            {canSendPath && <button type="button" disabled={busy} onClick={() => {
              fileMenu.current?.removeAttribute('open')
              setFilePath({ mode: 'local', value: '' })
            }}>发送本机路径</button>}
            <button type="button" disabled={busy} onClick={() => {
              fileMenu.current?.removeAttribute('open')
              setFilePath({ mode: 'fetch', value: '' })
            }}>从对方取回</button>
          </div>
        </details>
        <button type="submit" disabled={busy || !draft?.text.trim()}>发送</button>
      </form>}
    </> : <>
      {threads?.length === 0 && <p>暂无节点消息</p>}
      <ul className="peer-directory-list">
        {threads?.map(thread => <li key={thread.key}>
          <button type="button" onClick={() => select(thread.key)}>{thread.name}</button>
          {!!thread.unread && <span className="peer-history-unread">未读 {thread.unread}</span>}
        </li>)}
      </ul>
    </>}
  </section>
}

function PeerSpeed({ id, token }: { id: string; token: string }) {
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<PeerSpeedTest>()
  const [error, setError] = useState('')
  const running = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => running.current?.abort(), [])

  async function measure() {
    if (running.current) return
    const controller = new AbortController()
    running.current = controller
    setTesting(true)
    setError('')
    setResult(undefined)
    try { setResult(await api.peerDirectory(token).speedTest(id, controller.signal)) }
    catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '节点测速未完成')
    } finally {
      running.current = undefined
      if (!controller.signal.aborted) setTesting(false)
    }
  }

  return <>
    <button className="peer-speed-button" type="button" disabled={testing} onClick={() => void measure()}>
      {testing ? '测速中' : '测速'}
    </button>
    {error && <p className="peer-speed-result" role="alert">{error}</p>}
    {result && <div className="peer-speed-result" role="status" aria-label="节点测速结果">
      <p className="peer-speed-desktop">延迟 {result.rtt_ms.min} ms · <PeerRates result={result} /></p>
      <details className="peer-speed-mobile">
        <summary>延迟 {result.rtt_ms.min} ms</summary>
        <p><PeerRates result={result} /></p>
      </details>
    </div>}
  </>
}

function PeerRates({ result }: { result: PeerSpeedTest }) {
  return <>
    下行 {result.download_mbps.single} / {result.download_mbps.parallel} Mbps（单流 / {result.streams.download} 路）
    {' · '}上行 {result.upload_mbps.single} / {result.upload_mbps.parallel} Mbps（单流 / {result.streams.upload} 路）
  </>
}
