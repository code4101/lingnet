import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { harnesses, keyOf, type SessionRef } from '../src/domain.ts'

type Row = Record<string, SQLOutputValue>
type Scan = { tables: string[]; sql: string }

const relation = (name: string, key: string): Scan =>
  ({ tables: [name], sql: `SELECT ${key} AS rollback_key,* FROM ${name} ORDER BY ${key} COLLATE BINARY,rowid` })
const via = (name: string, key: string, owner: string, foreignKey: string, scope = 'session'): Scan =>
  ({ tables: [name, owner], sql: `SELECT o.${scope} AS rollback_key,r.* FROM ${name} r JOIN ${owner} o
    ON r.${key}=o.${foreignKey} ORDER BY rollback_key COLLATE BINARY,r.rowid` })
const sessions: Scan[] = [
  { tables: ['sessions'], sql: 'SELECT key AS rollback_key,ai,id,folder,name,parent,archived FROM sessions ORDER BY key COLLATE BINARY' },
  ...['session_layout', 'session_locations', 'session_models', 'session_efforts', 'session_suppliers',
    'legacy_session_permissions', 'queue', 'queue_pauses', 'messages', 'receipts', 'queue_reconciliations',
    'attachment_owners', 'session_trigger_cancellations'].map(name => relation(name, 'session')),
  ...['queue_policy', 'queue_controls', 'queue_models', 'native_attempts'].map(name =>
    via(name, name === 'native_attempts' ? 'id' : 'item', 'queue', 'id')),
  ...['queue_control_history', 'legacy_queue_resolutions', 'submission_schedules'].map(name => via(name, 'item', 'receipts', 'id')),
  via('attachment_source_types', 'attachment', 'attachment_owners', 'attachment'),
]
const unsupported = [
  ...['memos', 'excerpts',
    'queue_interrupt_guides', 'session_agents', 'legacy_turn_checkpoints',
    'legacy_outbox_state', 'legacy_receipt_sessions', 'legacy_submission_keys', 'legacy_message_ids',
    'legacy_supplier_sessions'].map(name => relation(name, 'session')),
  via('queue_steered_messages', 'message', 'messages', 'id'),
  relation('combination_policies', 'ai'),
  relation('legacy_comment_ids', 'id'),
  relation('legacy_queue_comment_ids', 'id'),
  { tables: ['personal_cards'], sql: "SELECT session AS rollback_key,* FROM personal_cards WHERE kind NOT IN ('memo','excerpt') ORDER BY session COLLATE BINARY,rowid" },
]

function* rows(db: DatabaseSync, scan: Scan, schema: ReadonlySet<string>): Generator<Row, void> {
  if (scan.tables.every(name => schema.has(name))) yield* db.prepare(scan.sql).iterate()
}

function scanChanges(before: DatabaseSync, after: DatabaseSync) {
  const catalog = (db: DatabaseSync) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String(row.name)))
  const oldSchema = catalog(before), newSchema = catalog(after)
  return (scan: Scan, changed: (id: string) => void, same: (left: Row, right: Row) => boolean = isDeepStrictEqual) => {
    const left = rows(before, scan, oldSchema), right = rows(after, scan, newSchema)
    try {
      let prev = left.next(), next = right.next()
      while (!prev.done || !next.done) {
        const prevKey = prev.done ? undefined : Buffer.from(String(prev.value.rollback_key))
        const nextKey = next.done ? undefined : Buffer.from(String(next.value.rollback_key))
        const order = !prevKey ? 1 : !nextKey ? -1 : Buffer.compare(prevKey, nextKey)
        if (order || (!prev.done && !next.done && !same(prev.value, next.value))) {
          changed((order > 0 ? nextKey : prevKey)!.toString())
        }
        if (order <= 0) prev = left.next()
        if (order >= 0) next = right.next()
      }
    } finally {
      left.return(undefined)
      right.return(undefined)
    }
  }
}

export function changedLegacyWebScope(before: DatabaseSync, after: DatabaseSync) {
  const scan = scanChanges(before, after)
  for (const data of unsupported) scan(data, key => {
    throw new Error(`无法完整回切：存在旧版导入不支持的变更 ${data.tables[0]} ${key}`)
  })

  const folders = new Set<string>()
  const access = new Set<string>()
  const targets = new Set<string>()
  let ranksChanged = false
  for (const data of [relation('folders', 'id'), ...['folder_locations', 'folder_models', 'folder_efforts', 'folder_sources',
    'folder_sidebar', 'folder_runtime_defaults', 'folder_supplier_defaults', 'folder_permission_defaults']
    .map(name => relation(name, 'folder')),
  { tables: ['folder_layout'], sql: 'SELECT folder AS rollback_key,sort,removed FROM folder_layout ORDER BY folder COLLATE BINARY' }]) {
    scan(data, key => folders.add(key))
  }
  for (const name of ['folder_sharing', 'folder_grants', 'folder_legacy_default']) {
    scan(relation(name, 'folder'), key => access.add(key))
  }
  scan({ tables: ['folder_layout'],
    sql: 'SELECT folder AS rollback_key,rank FROM folder_layout WHERE rank IS NOT NULL ORDER BY folder COLLATE BINARY' },
  () => { ranksChanged = true })
  for (const data of sessions) scan(data, key => targets.add(key))
  const oldBytes = before.prepare('SELECT bytes FROM attachments WHERE id=?')
  const currentBytes = after.prepare('SELECT bytes FROM attachments WHERE id=?')
  scan({ tables: ['attachments', 'attachment_owners'], sql: `SELECT o.session AS rollback_key,a.id,a.name,a.type
    FROM attachments a JOIN attachment_owners o ON o.attachment=a.id ORDER BY rollback_key COLLATE BINARY,a.id COLLATE BINARY` },
  key => targets.add(key), (left: Row, right: Row) => isDeepStrictEqual(left, right) &&
    isDeepStrictEqual(oldBytes.get(left.id!)?.bytes, currentBytes.get(right.id!)?.bytes))

  const find = (db: DatabaseSync, key: string) => db.prepare('SELECT ai,id FROM sessions WHERE key=?').get(key)
  const selected = [...targets].sort().map(key => {
    const row = find(after, key) ?? find(before, key)
    const ref = row as unknown as SessionRef | undefined
    if (!ref || !harnesses.includes(ref.ai) || typeof ref.id !== 'string' || keyOf(ref) !== key) {
      throw new Error('无法识别待回切会话 ' + key)
    }
    return { ai: ref.ai, id: ref.id }
  })
  return { sessions: selected, folders, access, ranksChanged }
}
