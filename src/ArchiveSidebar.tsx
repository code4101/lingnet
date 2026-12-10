import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { api } from './client.ts'
import { harnesses, harnessLabel, keyOf, type ArchivePage, type Harness, type Session } from './domain.ts'
import { peerHref, selectionHref } from './router.ts'
import type { PeerConversation } from './peer-messages.ts'
import { shortSessionTime, showOverflowTitle } from './session-display.ts'
import { SessionListState } from './SessionListState.tsx'

type ArchiveResult = { key: string; page?: ArchivePage; loading?: boolean; error?: string }
type OpenSessionMenu = (session: Session, trigger: HTMLElement, point?: { x: number; y: number }) => void

function useArchivePage(enabled: boolean, ai: Harness, query: string, revision: string) {
  const key = JSON.stringify([query, revision])
  const request = useRef<AbortController | null>(null)
  const [result, setResult] = useState<ArchiveResult>()
  const shown = result?.key === key ? result : undefined

  async function fetchPage(offset: number, append: boolean) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setResult({ key, loading: true, page: append ? shown?.page : undefined })
    try {
      const page = await api.archivePage(offset, { q: query, ais: [ai] }, controller.signal)
      if (controller.signal.aborted) return
      const sessions = new Map((append ? shown?.page?.sessions ?? [] : []).map(item => [keyOf(item), item]))
      for (const item of page.sessions) sessions.set(keyOf(item), item)
      setResult({ key, page: { sessions: [...sessions.values()], nextOffset: page.nextOffset } })
    } catch (error) {
      if (!controller.signal.aborted) setResult({ key, page: append ? shown?.page : undefined,
        error: error instanceof Error ? error.message : '读取归档失败' })
    } finally { if (request.current === controller) request.current = null }
  }

  const requestFirst = useEffectEvent(() => { if (!shown?.page) void fetchPage(0, false) })
  useEffect(() => {
    if (!enabled) return
    const timer = setTimeout(requestFirst, query ? 250 : 0)
    return () => {
      clearTimeout(timer)
      const pending = request.current
      request.current = null
      if (pending) {
        pending.abort()
        setResult(previous => previous?.key === key ? { ...previous, loading: false } : previous)
      }
    }
  }, [enabled, key, query])

  return {
    page: shown?.page, error: shown?.error, loading: !!shown?.loading || (!shown?.page && !shown?.error),
    loadMore() { if (shown?.page?.nextOffset != null) void fetchPage(shown.page.nextOffset, true) },
    retry() { if (shown?.page?.nextOffset != null) void fetchPage(shown.page.nextOffset, true); else void fetchPage(0, false) },
  }
}

function ArchiveGroup({ ai, enabled, expanded, query, revision, total, selected, groups, toggle, choose, menu }: {
  ai: Harness; enabled: boolean; expanded: boolean; query: string; revision: string; selected?: Session
  total?: number
  groups: ReadonlyMap<string, string>; toggle(): void; choose(session: Session): void
  menu: OpenSessionMenu
}) {
  const body = useId()
  const { page, loading, error, loadMore, retry } = useArchivePage(enabled && expanded, ai, query, revision)
  const rows = page?.sessions ?? []
  const pinned = !query && selected?.ai === ai && !rows.some(item => keyOf(item) === keyOf(selected)) ? selected : undefined
  const visible = pinned ? [...rows, pinned] : rows
  const label = harnessLabel[ai]
  return <section className="group archive-group" aria-label={`${label} 归档`}>
    <button className="group-head archive-source" type="button" data-harness={ai} aria-label={label} aria-expanded={expanded} aria-controls={body} onClick={toggle}>
      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>{label}</span>
      {total != null && <small>{total}</small>}
    </button>
    <div id={body} hidden={!expanded}>
      {visible.map(session => {
        const active = !!selected && keyOf(selected) === keyOf(session)
        const detail = [groups.get(session.folder), session.cwd].filter(Boolean).join(' · ')
        return <div key={keyOf(session)} className={`session-row archive-row${active ? ' selected' : ''}`} data-harness={ai}>
          <a className="session-link" href={selectionHref({ session })} aria-current={active ? 'page' : undefined}
            onContextMenu={event => {
              event.preventDefault()
              menu(session, event.currentTarget, { x: event.clientX, y: event.clientY })
            }} onKeyDown={event => {
              if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
              event.preventDefault()
              menu(session, event.currentTarget)
            }} onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              choose(session)
            }} onFocus={event => {
              const name = event.currentTarget.querySelector<HTMLElement>('.session-name')
              if (name) showOverflowTitle(name, detail)
            }}><span className="session-name" onMouseEnter={event => showOverflowTitle(event.currentTarget, detail)}>{session.name}</span>
            <SessionListState session={session} />
          </a>
        </div>
      })}
      {error && <p className="aside-empty" role="alert">{error} <button type="button" className="plain" onClick={retry}>重试</button></p>}
      {loading && <p className="aside-empty" role="status">加载中…</p>}
      {!loading && !error && !visible.length && <p className="aside-empty">暂无匹配的归档会话</p>}
      {!loading && !error && page?.nextOffset != null && <button type="button" className="archive-more"
        aria-label={`继续加载 ${label} 归档`} title={`继续加载${label}归档`} onClick={loadMore}>
        <span className="more-dots" aria-hidden="true"><i /><i /><i /></span></button>}
    </div>
  </section>
}

export function ArchiveSidebar({ enabled, revision, counts, peers, activePeer, selected, groups, choose, choosePeer, menu }: {
  enabled: boolean; revision: string; selected?: Session; groups: ReadonlyMap<string, string>; choose(session: Session): void
  counts?: Partial<Record<Harness, number>>
  peers?: PeerConversation[]; activePeer?: string; choosePeer(key: string): void
  menu: OpenSessionMenu
}) {
  const [text, setText] = useState('')
  const [expanded, setExpanded] = useState<Partial<Record<Harness, boolean>>>({})
  const [peersExpanded, setPeersExpanded] = useState(!!activePeer)
  const peersBody = useId()
  const ai = selected?.ai
  const id = selected?.id
  const query = text.trim()
  const matchingPeers = peers?.filter(thread => thread.name.toLowerCase().includes(query.toLowerCase()))
  useEffect(() => { if (ai) setExpanded(previous => ({ ...previous, [ai]: true })) }, [ai, id])
  useEffect(() => { if (activePeer) setPeersExpanded(true) }, [activePeer])
  return <div hidden={!enabled}>
    <div className="archive-filters">
      <input type="search" aria-label="搜索归档" placeholder="搜索名称、目录" maxLength={200}
        value={text} onChange={event => setText(event.target.value)} />
    </div>
    {harnesses.map(ai => <ArchiveGroup key={ai} ai={ai} enabled={enabled} expanded={!!expanded[ai]} query={query} total={counts && (counts[ai] ?? 0)}
      revision={revision} groups={groups} selected={selected} choose={choose} menu={menu}
      toggle={() => setExpanded(previous => ({ ...previous, [ai]: !previous[ai] }))} />)}
    {peers && <section className="group archive-group" aria-label="工程归档">
      <button type="button" className="group-head archive-source" data-source="peer" aria-label="工程" aria-expanded={peersExpanded} aria-controls={peersBody}
        onClick={() => setPeersExpanded(expanded => !expanded)}>
        {peersExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<span>工程</span><small>{peers.length}</small>
      </button>
      <div id={peersBody} hidden={!peersExpanded}>
        {matchingPeers?.map(thread => {
          const active = thread.key === activePeer
          return <div className={`session-row archive-row${active ? ' selected' : ''}`} data-source="peer" key={thread.key}>
            <a className="session-link" href={peerHref(thread.key)} aria-current={active ? 'page' : undefined} onClick={event => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              choosePeer(thread.key)
            }}>
              <span className="session-name" title={thread.name}>{thread.name}</span>
              {thread.unread > 0 && <small className="peer-history-unread" aria-label={`未读 ${thread.unread}`}>{thread.unread}</small>}
              {thread.lastAt != null && <time title={new Date(thread.lastAt).toLocaleString()}>{shortSessionTime(thread.lastAt)}</time>}
            </a>
          </div>
        })}
        {!matchingPeers?.length && <p className="aside-empty">暂无匹配的节点消息会话</p>}
      </div>
    </section>}
  </div>
}
