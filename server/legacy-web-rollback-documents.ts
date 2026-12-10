import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, keyOf, type SessionDocument, type SessionRef } from '../src/domain.ts'
import { legacyDocumentReference } from './legacy-documents.ts'
import { SessionDocuments } from './session-documents.ts'

type Row = SessionDocument & { session: string; owner: string }
type Value = Omit<SessionDocument, 'path'>
type Change = SessionRef & { owner: string; path: string; expectedFolder: string | null; expected: Value | null; current: Value | null }
const key = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const order = (row: Row) => Buffer.from([row.session, row.owner, row.path].join('\0'))
function documentValue(entry: Row | undefined): Value | null {
  if (!entry) return null
  const { kind, name } = legacyDocumentReference(entry)
  return { kind, name }
}

export function projectLegacyWebDocuments(before: DatabaseSync, after: DatabaseSync): Change[] {
  const rows = (db: DatabaseSync) => SessionDocuments.available(db) ? db.prepare(`SELECT session,owner,path,kind,name FROM session_documents
    ORDER BY session COLLATE BINARY,owner COLLATE BINARY,path COLLATE BINARY`).iterate() as NodeJS.Iterator<Row> : [][Symbol.iterator]()
  const session = (db: DatabaseSync) => db.prepare(`SELECT e.ai,e.id,e.folder,e.archived,f.source FROM sessions e
    LEFT JOIN folder_sources f ON f.folder=e.folder WHERE e.key=?`)
  const mapping = before.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_account_map'").get()
    ? before.prepare('SELECT source FROM legacy_account_map WHERE target=?') : undefined
  const originalSession = session(before), currentSession = session(after)
  const original = rows(before), current = rows(after)
  const changes: Change[] = []
  let bytes = 0
  try {
    let a = original.next(), b = current.next()
    while (!a.done || !b.done) {
      const comparison = a.done ? 1 : b.done ? -1 : Buffer.compare(order(a.value), order(b.value))
      const previous = comparison <= 0 && !a.done ? a.value : undefined
      const next = comparison >= 0 && !b.done ? b.value : undefined
      if (comparison <= 0) a = original.next()
      if (comparison >= 0) b = current.next()
      if (isDeepStrictEqual(previous, next)) continue
      const row = next ?? previous!
      const owner = mapping?.get(row.owner)?.source
      if (typeof owner !== 'string' || !owner || owner.length > 160 || owner !== owner.trim() || /[\x00-\x1f\x7f]/.test(owner)) {
        throw new Error('私人文件引用回切缺少封存的旧账号映射 ' + row.owner)
      }
      const active = currentSession.get(row.session), old = originalSession.get(row.session)
      const ref = active as unknown as SessionRef | undefined
      const expectedFolder = (old?.folder ?? null) as string | null
      if (!ref || !harnesses.includes(ref.ai) || !key.test(ref.id) || keyOf(ref) !== row.session || active?.source ||
        active?.folder === 'unassigned' || old?.source || old?.archived ||
        (expectedFolder !== null && (!key.test(expectedFolder) || expectedFolder === 'unassigned'))) {
        throw new Error('私人文件引用缺少可回切的会话 ' + row.session)
      }
      const change: Change = { ai: ref.ai, id: ref.id, owner: owner === '@standalone' ? '' : owner, path: row.path, expectedFolder,
        expected: documentValue(previous), current: documentValue(next) }
      if (changes.length >= 8192 || (bytes += Buffer.byteLength(JSON.stringify(change))) > 32 * 1024 * 1024) {
        throw new Error('私人文件引用回切超出容量')
      }
      changes.push(change)
    }
  } finally {
    original.return?.()
    current.return?.()
  }
  return changes
}
