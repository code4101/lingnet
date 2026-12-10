import { createHash } from 'node:crypto'
import type { Session, SessionRef } from '../src/domain.ts'
import { Repository, ServiceError, type DiaryMessageRow } from './repository.ts'

/** Asia/Shanghai has no daylight saving time, so a fixed offset is exact. */
const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const MAX_CHAIN = 100

export type DiaryActivitySource = {
  source_kind: 'lingnet'
  schema_version: 1
  date: string
  timezone: 'Asia/Shanghai'
  snapshot_at: number
  partial_day: boolean
  source_failures: never[]
  owner_id: string
  node_id: string
  series: DiarySeries[]
  turn_records: DiaryTurnRecord[]
  thread_count: number
  turn_count: number
  user_message_count: number
  assistant_message_count: number
}

type DiarySeries = {
  id: string
  session_id: string
  ai: string
  title: string
  folder_id: string
  folder_name: string
  source_session_ids: string[]
}

type DiaryTurnRecord = {
  record_key: string
  thread_id: string
  logical_session_id: string
  thread_title: string
  folder_id: string
  folder_name: string
  user_request: string
  assistant_process: string
  assistant_result: string
  original_start_at: number
  start_at: number
  end_at: number
  source_message_ids: string[]
  source_device_name: string
}

type Turn = {
  session: string
  start: number
  end?: number
  request: string
  process: string
  result: string
  ids: string[]
}

export function parseDiaryDate(date: string): { start: number; end: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) throw new ServiceError(422, '日期无效')
  const [year, month, day] = match.slice(1).map(Number)
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new ServiceError(422, '日期无效')
  }
  const start = Date.UTC(year, month - 1, day) - SHANGHAI_OFFSET_MS
  return { start, end: start + DAY_MS }
}

const keyOf = (session: SessionRef) => `${session.ai}/${session.id}`

/**
 * Assemble the host diary's source contract from LingNet's own message store.
 * Sessions are attributed to their folder owner; shared readers are not given
 * another person's diary. A turn belongs to the day its reply finished, so one
 * prompt is never repeated across midnight. Predecessor sessions are followed
 * and reported under the oldest visible ancestor, matching an in-place renewal.
 */
export function collectDailyActivity(repo: Repository, owner: string, options: {
  date: string
  nodeId: string
  nodeName?: string
  now?: number
}): DiaryActivitySource {
  const { start, end } = parseDiaryDate(options.date)
  const now = options.now ?? Date.now()
  const folderOwners = repo.diaryFolderOwners()
  const view = repo.overview(true)
  const sessions = new Map<string, Session>()
  for (const session of view.sessions) {
    if (folderOwners[session.folder] === owner) sessions.set(keyOf(session), session)
  }
  const folderNames = new Map(view.folders.map(folder => [folder.id, folder.name]))
  const chains = new Map<string, Session[]>()
  const needed = new Set<string>()
  for (const key of repo.diaryActiveSessions(start, end)) {
    const active = sessions.get(key)
    if (!active) continue
    const chain: Session[] = []
    let current: Session | undefined = active
    while (current && chain.length < MAX_CHAIN && !chain.some(item => keyOf(item) === keyOf(current!))) {
      chain.push(current)
      needed.add(keyOf(current))
      current = current.parent ? sessions.get(keyOf(current.parent)) : undefined
    }
    if (current) throw new ServiceError(500, '会话接替链过长或存在循环')
    if (chain.length) chains.set(key, chain)
  }
  if (!chains.size) return emptySource(options, owner, start, now)

  const rows = repo.diaryMessages([...needed].sort(), start, end)
  const bySession = new Map<string, DiaryMessageRow[]>()
  for (const row of rows) {
    const group = bySession.get(row.session)
    if (group) group.push(row)
    else bySession.set(row.session, [row])
  }
  const seriesByRoot = new Map<string, { head: Session; chainIds: Set<string>; records: Map<string, DiaryTurnRecord> }>()
  for (const chain of chains.values()) {
    const head = chain[0]!
    const anchor = chain[chain.length - 1]!
    const seriesId = `${options.nodeId}:${anchor.ai}:${anchor.id}`
    const group = seriesByRoot.get(seriesId) ?? { head, chainIds: new Set<string>(), records: new Map<string, DiaryTurnRecord>() }
    if (!seriesByRoot.has(seriesId)) seriesByRoot.set(seriesId, group)
    for (const item of chain) group.chainIds.add(item.id)
    for (const turn of groupTurns(chain.flatMap(item => bySession.get(keyOf(item)) ?? []))) {
      const endAt = turn.end!
      if (endAt < start || endAt >= end) continue
      const recordKey = createHash('sha256').update(`${head.ai}:${turn.session}:${turn.ids[0]}`).digest('hex').slice(0, 24)
      if (group.records.has(recordKey)) continue
      group.records.set(recordKey, {
        record_key: recordKey,
        thread_id: turn.session.slice(turn.session.indexOf('/') + 1),
        logical_session_id: seriesId,
        thread_title: head.name || head.id,
        folder_id: head.folder,
        folder_name: folderNames.get(head.folder) ?? '',
        user_request: turn.request,
        assistant_process: turn.process,
        assistant_result: turn.result,
        original_start_at: turn.start / 1000,
        start_at: Math.max(start, turn.start) / 1000,
        end_at: endAt / 1000,
        source_message_ids: turn.ids,
        source_device_name: options.nodeName || options.nodeId,
      })
    }
  }
  const series: DiarySeries[] = []
  const turnRecords: DiaryTurnRecord[] = []
  for (const [id, group] of seriesByRoot) {
    if (!group.records.size) continue
    series.push({ id, session_id: group.head.id, ai: group.head.ai, title: group.head.name || group.head.id,
      folder_id: group.head.folder, folder_name: folderNames.get(group.head.folder) ?? '',
      source_session_ids: [...group.chainIds] })
    turnRecords.push(...group.records.values())
  }
  turnRecords.sort((left, right) => left.start_at - right.start_at || left.record_key.localeCompare(right.record_key))
  return {
    source_kind: 'lingnet', schema_version: 1, date: options.date, timezone: 'Asia/Shanghai',
    snapshot_at: now / 1000, partial_day: now < end, source_failures: [], owner_id: owner, node_id: options.nodeId,
    series, turn_records: turnRecords, thread_count: series.length, turn_count: turnRecords.length,
    user_message_count: turnRecords.reduce((total, record) => total + record.source_message_ids.length, 0),
    assistant_message_count: turnRecords.filter(record => record.assistant_result).length,
  }
}

export function collectDailyOwners(repo: Repository, date: string): string[] {
  const { start, end } = parseDiaryDate(date)
  return repo.diaryOwners(start, end).sort()
}

export type WorkloadSource = {
  source: 'lingnet'
  timezone: 'Asia/Shanghai'
  snapshot_at: number
  day_seconds: Record<string, number>
}

/**
 * Calendar workload: each prompt counts from the moment it started running to
 * the reply that closed it, split across Shanghai natural days. Overlapping
 * spans inside one session are merged so a steer or a parallel prompt is not
 * counted twice; parallel sessions still add up.
 */
export function collectWorkload(repo: Repository, owner: string, options: { now?: number } = {}): WorkloadSource {
  const now = options.now ?? Date.now()
  const folderOwners = repo.diaryFolderOwners()
  const sessions = repo.overview(true).sessions.filter(session => folderOwners[session.folder] === owner)
  const rows = repo.diaryWorkloadRows(sessions.map(keyOf))
  const spans: { id: string; start: number; end: number }[] = []
  for (const [session, group] of groupBy(rows, row => row.session)) {
    const pending: { id: string; start: number; running: boolean }[] = []
    const merged: [number, number][] = []
    for (const row of group) {
      if (row.role === 'user') {
        pending.push({ id: row.id, start: row.created, running: !!row.running })
      } else if (pending.length) {
        const open = pending.shift()!
        if (row.created > open.start) mergeSpan(merged, open.start, row.created)
      }
    }
    for (const open of pending) if (open.running && now > open.start) mergeSpan(merged, open.start, now)
    merged.forEach(([start, end]) => spans.push({ id: `${session}:${start}:${end}`, start, end }))
  }
  return { source: 'lingnet', timezone: 'Asia/Shanghai', snapshot_at: now / 1000,
    day_seconds: workloadDays(spans, now) }
}

/** Daily totals in seconds, split at Shanghai midnight (fixed +08:00, no DST). */
export function workloadDays(spans: readonly { id: string; start: number; end: number }[], now: number) {
  const days: Record<string, number> = {}
  const seen = new Set<string>()
  for (const span of spans) {
    if (seen.has(span.id)) continue
    seen.add(span.id)
    let start = Number(span.start)
    const end = Math.min(now, Number(span.end))
    if (!(start > 0) || !(end > start)) continue
    while (start < end) {
      const index = Math.floor((start + SHANGHAI_OFFSET_MS) / DAY_MS)
      const boundary = (index + 1) * DAY_MS - SHANGHAI_OFFSET_MS
      const stop = Math.min(end, boundary)
      const key = new Date(index * DAY_MS).toISOString().slice(0, 10)
      days[key] = (days[key] ?? 0) + stop - start
      start = stop
    }
  }
  return Object.fromEntries(Object.keys(days).sort().map(key => [key, Math.round(days[key]!) / 1000]))
}

function mergeSpan(merged: [number, number][], start: number, end: number) {
  const last = merged.at(-1)
  if (last && start <= last[1]) last[1] = Math.max(last[1], end)
  else merged.push([start, end])
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group) group.push(item)
    else groups.set(key(item), [item])
  }
  return groups
}

function emptySource(options: { date: string; nodeId: string }, owner: string, start: number, now: number): DiaryActivitySource {
  return { source_kind: 'lingnet', schema_version: 1, date: options.date, timezone: 'Asia/Shanghai',
    snapshot_at: now / 1000, partial_day: now < start + DAY_MS, source_failures: [], owner_id: owner, node_id: options.nodeId,
    series: [], turn_records: [], thread_count: 0, turn_count: 0, user_message_count: 0, assistant_message_count: 0 }
}

/** Pair prompts with completed replies; an unfinished prompt is not a work record. */
function groupTurns(rows: DiaryMessageRow[]): Turn[] {
  const ordered = [...rows].sort((left, right) => left.created - right.created || left.seq - right.seq)
  const turns: Turn[] = []
  let current: Turn | undefined
  for (const row of ordered) {
    if (row.role === 'user') {
      if (current?.end) turns.push(current)
      current = { session: row.session, start: row.created, request: row.text, process: '', result: '', ids: [row.id] }
    } else if (current) {
      current.ids.push(row.id)
      if (row.text) {
        current.process = current.process ? `${current.process}\n${row.text}` : row.text
        current.result = row.text
        current.end = row.created
      }
    }
  }
  if (current?.end) turns.push(current)
  return turns
}
