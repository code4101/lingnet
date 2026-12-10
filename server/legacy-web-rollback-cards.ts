import type { DatabaseSync } from 'node:sqlite'
import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'

const cardLimit = 8192
const key = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const legacySession = /^[\p{L}\p{N}_-]{1,80}$/u
const legacyMessage = /^[\p{L}\p{N}_-]{1,120}(?:#[0-9]{1,4})?$/u
type CardRow = { session: string; owner: string; id: string; text: string; updated: number }
type CardChange = SessionRef & { owner: string; expectedFolder: string | null;
  expected: string | null; current: string | null; createdAt?: number }
type MemoChange = CardChange & { memo: string }
type ExcerptChange = CardChange & { message: string; role: 'user' | 'assistant'; ts?: number; imported?: true }

function cardRows(database: DatabaseSync, kind: 'memo' | 'excerpt') {
  return database.prepare(`SELECT session,owner,id,text,updated FROM personal_cards WHERE kind=?
    ORDER BY session COLLATE BINARY,owner COLLATE BINARY,id COLLATE BINARY`).iterate(kind) as NodeJS.Iterator<CardRow>
}

function orderKey(row: CardRow) {
  return Buffer.from(row.session + '\0' + row.owner + '\0' + row.id)
}

function validText(text: string | null, kind: 'memo' | 'excerpt') {
  return text === null || (typeof text === 'string' && !text.includes('\0') &&
    (kind === 'memo' ? !!text.trim() && [...text].length <= 20_000 : [...text].length <= 40_000))
}

function* cardChanges(before: DatabaseSync, after: DatabaseSync, kind: 'memo' | 'excerpt') {
  const label = kind === 'memo' ? '备忘' : '摘录'
  const mapped = before.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_account_map'").get()
    ? before.prepare('SELECT source FROM legacy_account_map WHERE target=?') : undefined
  const session = (database: DatabaseSync) => database.prepare(`SELECT entry.ai,entry.id,entry.archived,entry.folder,
    source.source FROM sessions entry LEFT JOIN folder_sources source ON source.folder=entry.folder WHERE entry.key=?`)
  const oldSession = session(before), currentSession = session(after)
  let changes = 0, bytes = 0
  const oldRows = cardRows(before, kind), currentRows = cardRows(after, kind)
  try {
    let old = oldRows.next(), current = currentRows.next()
    while (!old.done || !current.done) {
      const comparison = old.done ? 1 : current.done ? -1 : Buffer.compare(orderKey(old.value), orderKey(current.value))
      const prior = comparison <= 0 ? old.value as CardRow : undefined
      const next = comparison >= 0 ? current.value as CardRow : undefined
      if (comparison <= 0) old = oldRows.next()
      if (comparison >= 0) current = currentRows.next()
      const expected = prior?.text ?? null, text = next?.text ?? null
      if (expected === text) continue
      const row = (prior ?? next)!
      const legacyOwner = mapped?.get(row.owner)?.source
      if (typeof legacyOwner !== 'string' || !legacyOwner || legacyOwner.length > 160 ||
        legacyOwner !== legacyOwner.trim() || /[\x00-\x1f\x7f]/.test(legacyOwner)) {
        throw new Error(label + '回切缺少封存的旧账号映射 ' + row.owner)
      }
      const previous = oldSession.get(row.session)
      const stored = currentSession.get(row.session)
      const ref = stored as unknown as SessionRef | undefined
      const expectedFolder = (previous?.folder ?? null) as string | null
      if (!ref || !harnesses.includes(ref.ai) || !key.test(ref.id) || keyOf(ref) !== row.session || stored?.source ||
        stored?.folder === 'unassigned' || previous?.source || previous?.archived ||
        (expectedFolder !== null && (!key.test(expectedFolder) || expectedFolder === 'unassigned')) ||
        !key.test(row.id) || !validText(expected, kind) || !validText(text, kind) || ++changes > cardLimit ||
        (bytes += Buffer.byteLength(expected ?? '') + Buffer.byteLength(text ?? '')) > 32 * 1024 * 1024) {
        throw new Error(label + '回切范围或内容无效 ' + row.session)
      }
      const createdAt = prior ? undefined : next?.updated
      if (!prior && (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8.64e15)) {
        throw new Error(label + '回切缺少新卡片创建时间 ' + row.id)
      }
      const change: CardChange = { ai: ref.ai, id: ref.id, owner: legacyOwner === '@standalone' ? '' : legacyOwner,
        expectedFolder, expected, current: text, ...(createdAt === undefined ? {} : { createdAt }) }
      yield { row, change }
    }
  } finally {
    oldRows.return?.()
    currentRows.return?.()
  }
}

export function projectLegacyWebCards(before: DatabaseSync, after: DatabaseSync) {
  const memos: MemoChange[] = []
  const excerpts: ExcerptChange[] = []
  for (const { row, change } of cardChanges(before, after, 'memo')) memos.push({ ...change, memo: row.id })
  const mapped = before.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_excerpt_keys'").get()
    ? before.prepare('SELECT legacy_id,role FROM legacy_excerpt_keys WHERE owner=? AND session=? AND id=?') : undefined
  const priorMessage = before.prepare(`SELECT mapping.legacy_id,message.role FROM legacy_message_ids mapping
    JOIN messages message ON message.id=mapping.message WHERE mapping.session=? AND mapping.message=?`)
  const liveMessage = after.prepare('SELECT role,created FROM messages WHERE session=? AND id=?')
  for (const { row, change } of cardChanges(before, after, 'excerpt')) {
    const prior = mapped?.get(row.owner, row.session, row.id) ?? priorMessage.get(row.session, row.id)
    const live = liveMessage.get(row.session, row.id)
    const identity = prior?.legacy_id ?? (change.expected === null && live ? row.id : undefined)
    const role = prior?.role ?? live?.role
    if (!legacySession.test(change.id) || typeof identity !== 'string' || !legacyMessage.test(identity) ||
      (role !== 'user' && role !== 'assistant') || (change.expected === null && (!live || live.role !== role)) ||
      (live && live.role !== role)) throw new Error('摘录回切缺少原消息标识或角色 ' + row.id)
    const ts = change.expected === null ? live?.created : undefined
    if (ts !== undefined && (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0 || ts > 8.64e15)) {
      throw new Error('摘录回切缺少原消息时间 ' + row.id)
    }
    excerpts.push({ ...change, message: identity, role, ...(ts === undefined ? {} : { ts }),
      ...(!prior ? { imported: true } : {}) })
  }
  return { memos, excerpts }
}
