import { useCallback, useEffect, useRef, useState } from 'react'
import { api, RequestError } from './client.ts'
import { keyOf, type Conversation, type Overview, type SessionRef, type Turn, type TurnStep } from './domain.ts'

const cacheLimit = 32

/** 实时增量落到过程记录里，正文和思考都按到达顺序接在最后一段。 */
function appendTraceStep(turn: Turn, kind: 'text' | 'thinking', text: string, at?: number): TurnStep[] | undefined {
  if (!turn.trace) return undefined
  const trace = turn.trace.map(step => ({ ...step }))
  const last = trace.at(-1)
  if (last?.kind === kind) last.text = (last.text ?? '') + text
  else trace.push({ kind, text, at: at ?? Date.now() })
  return trace
}

/** Keep the open and running conversations warm over one connection. The HTTP
 * snapshot is also the recovery point after a disconnect or a skipped chunk. */
export function useConversations(target: SessionRef | undefined, mode: Overview['mode'],
  updateOverview: () => Promise<Overview>, reportError: (text: string) => void, setOnline: (online: boolean) => void, owner?: string) {
  const scope = JSON.stringify([mode, owner])
  const [records, setRecords] = useState(() => ({ scope, data: new Map<string, Conversation>() }))
  const tracked = useRef({ target, updateOverview, reportError, setOnline, scope })
  tracked.current = { target, updateOverview, reportError, setOnline, scope }
  const running = useRef(new Map<string, SessionRef>())
  const pending = useRef(new Map<string, { again: boolean; promise: Promise<void> }>())
  const background = useRef(new AbortController())
  const cache = useRef(records)
  // 悬停预取后马上点击时不再重复下载同一份会话快照。
  const fetchedAt = useRef(new Map<string, number>())

  const save = useCallback((key: string, data: Conversation) => {
    const account = tracked.current.scope
    const next = cache.current.scope === account ? new Map(cache.current.data) : new Map<string, Conversation>()
    next.delete(key)
    next.set(key, data)
    const selected = tracked.current.target
    for (const entry of next.keys()) {
      if (next.size <= cacheLimit) break
      if (!running.current.has(entry) && (!selected || keyOf(selected) !== entry)) next.delete(entry)
    }
    cache.current = { scope: account, data: next }
    setRecords(cache.current)
  }, [])
  const refresh = useCallback((session: SessionRef, dirty = false) => {
    const key = keyOf(session)
    const pendingRead = pending.current.get(key)
    if (pendingRead) {
      pendingRead.again ||= dirty
      return pendingRead.promise
    }
    const signal = background.current.signal
    const account = tracked.current.scope
    const entry = { again: false, promise: Promise.resolve() }
    entry.promise = (async () => {
      try {
        do {
          entry.again = false
          const previous = cache.current.scope === account ? cache.current.data.get(key) : undefined
          const data = await api.conversation(session, signal, undefined, previous)
          if (signal.aborted || tracked.current.scope !== account) return
          fetchedAt.current.set(key, Date.now())
          if (data === previous) continue
          const newer = cache.current.scope === account ? cache.current.data.get(key)?.turn : undefined
          if (data.turn && newer?.id === data.turn.id) {
            if (newer.text.length > data.turn.text.length) {
              data.turn.text = newer.text
              data.turn.phase = newer.phase
              // 正文和过程记录要一起保留；只留正文会让“最后一步是不是正文”的判断
              // 跟着快照回退，正在输出的答复就会忽隐忽现。
              if (newer.trace) data.turn.trace = newer.trace
            }
            if ((newer.lastActivityAt ?? 0) > (data.turn.lastActivityAt ?? 0)) data.turn.lastActivityAt = newer.lastActivityAt
          }
          save(key, data)
        } while (entry.again)
      } catch (error) {
        if (signal.aborted || tracked.current.scope !== account) return
        if (error instanceof RequestError && [401, 403, 404].includes(error.status) && cache.current.scope === account &&
          (owner || cache.current.data.get(key)?.session.liveTerminal)) {
          const next = new Map(cache.current.data)
          next.delete(key)
          cache.current = { scope: account, data: next }
          setRecords(cache.current)
        }
        const current = tracked.current.target
        if (current && keyOf(current) === key && (cache.current.scope !== account || !cache.current.data.has(key))) {
          tracked.current.reportError(error instanceof Error ? error.message : String(error))
        }
      } finally { if (pending.current.get(key) === entry) pending.current.delete(key) }
    })()
    pending.current.set(key, entry)
    return entry.promise
  }, [owner, save])

  useEffect(() => {
    if (!mode) return
    const controller = new AbortController()
    background.current = controller
    running.current = new Map()
    let overviewTimer: ReturnType<typeof setTimeout> | undefined
    let syncing = false
    let syncAgain = false
    let recoverAgain = false
    async function sync(recover = true) {
      if (syncing) { syncAgain = true; recoverAgain ||= recover; return }
      syncing = true
      try {
        // Read the open conversation independently of catalog and background-session reads.
        const selected = tracked.current.target
        const selectedRead = selected && refresh(selected)
        const view = await tracked.current.updateOverview()
        if (controller.signal.aborted || tracked.current.scope !== scope || view.viewer?.id !== owner) return
        const next = new Map(view.sessions.filter(session => session.status === 'busy' && !session.archived)
          .map(session => [keyOf(session), session]))
        // Hosted streams redact individual events to catalog invalidations. Warm a
        // background transcript on start/finish, and reconcile ongoing ones on poll.
        const refreshes = new Map([...running.current, ...next])
        if (!recover) {
          for (const key of next.keys()) if (running.current.has(key)) refreshes.delete(key)
        }
        running.current = next
        const session = tracked.current.target
        if (session) refreshes.set(keyOf(session), session)
        if (selected) refreshes.delete(keyOf(selected))
        // In comparison mode the old API is polled. Bound upstream transcript reads.
        const targets = [...refreshes.values()].slice(-8)
        for (let i = 0; i < targets.length && !controller.signal.aborted; i += 3) {
          await Promise.all(targets.slice(i, i + 3).map(session => refresh(session)))
        }
        await selectedRead
      } catch { /* The saved conversations remain readable during an outage. */ }
      finally {
        syncing = false
        if (syncAgain && !controller.signal.aborted) {
          syncAgain = false
          if (recoverAgain) { recoverAgain = false; void sync() }
          else scheduleCatalog()
        }
      }
    }
    function scheduleCatalog() {
      if (overviewTimer || (owner && document.visibilityState !== 'visible')) return
      overviewTimer = setTimeout(() => {
        overviewTimer = undefined
        if (owner && document.visibilityState !== 'visible') return
        if (owner) void sync(false)
        else void tracked.current.updateOverview().catch(() => {})
      }, owner ? 3000 : 75)
    }
    const connect = () => api.subscribe(event => {
      if (controller.signal.aborted || tracked.current.scope !== scope) return
      if (event.type === 'ready') { void sync(); return }
      if (event.type === 'catalog') { scheduleCatalog(); return }
      const key = keyOf(event.target)
      if (event.type === 'thinking') {
        const data = cache.current.scope === scope ? cache.current.data.get(key) : undefined
        const turn = data?.turn
        if (!data || turn?.id !== event.turnId) { void refresh(event.target, true); return }
        // 思考记录封顶后服务端只发空文本心跳，不生成空步骤，只刷新阶段和活性时间。
        save(key, { ...data, turn: { ...turn, phase: 'thinking',
          trace: event.text ? appendTraceStep(turn, 'thinking', event.text, event.at) : turn.trace,
          lastActivityAt: Math.max(event.at ?? 0, turn.lastActivityAt ?? 0) || undefined } })
        return
      }
      if (event.type !== 'delta') {
        void refresh(event.target, true)
        if (event.type === 'refresh') scheduleCatalog()
        return
      }
      const data = cache.current.scope === scope ? cache.current.data.get(key) : undefined
      const turn = data?.turn
      if (!data || turn?.id !== event.turnId || turn.text.length < event.offset) {
        void refresh(event.target, true)
        return
      }
      const unseen = event.text.slice(turn.text.length - event.offset)
      if (unseen) save(key, { ...data, turn: { ...turn, phase: 'working', text: turn.text + unseen,
        trace: appendTraceStep(turn, 'text', unseen, event.at),
        lastActivityAt: Math.max(event.at ?? 0, turn.lastActivityAt ?? 0) || undefined } })
    }, online => tracked.current.setOnline(online && navigator.onLine))
    let unsubscribe = mode === 'compatibility' ? undefined : connect()
    function reconnect(event: MessageEvent) {
      if (window.parent === window || event.source !== window.parent || event.origin !== window.location.origin ||
          event.data?.type !== 'lingnet:reconnect' || mode === 'compatibility') return
      unsubscribe?.()
      unsubscribe = connect()
    }
    window.addEventListener('message', reconnect)
    function onVisible() {
      if (owner && document.visibilityState === 'visible' && navigator.onLine) void sync()
    }
    document.addEventListener('visibilitychange', onVisible)
    if (mode === 'compatibility') void sync()
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine) void sync()
    }, mode === 'compatibility' ? 5000 : 20000)
    return () => {
      controller.abort(); pending.current.clear(); clearInterval(poll); clearTimeout(overviewTimer); unsubscribe?.()
      window.removeEventListener('message', reconnect)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [mode, owner, scope, refresh, save])

  const identity = target && keyOf(target)
  useEffect(() => {
    const session = tracked.current.target
    // 预取刚完成的快照直接复用；SSE 仍在推送增量，3 秒内无需再取整份正文。
    if (mode && session && Date.now() - (fetchedAt.current.get(keyOf(session)) ?? 0) > 3000) void refresh(session)
  }, [identity, mode, scope, refresh])
  // 悬停或聚焦会话时先取一轮，点击后通常直接命中缓存。
  const cached = useCallback((session: SessionRef) =>
    cache.current.scope === tracked.current.scope && cache.current.data.has(keyOf(session)), [])
  return { current: identity && records.scope === scope ? records.data.get(identity) : undefined, refresh, cached }
}
