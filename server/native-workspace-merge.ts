import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { FeedbackCatalog } from './feedback-catalog.ts'
import { draftTitleReceiptSchema, dshAttachmentReferenceSchema, migratePriorityGuideSchema } from './repository.ts'
import { SessionDocuments } from './session-documents.ts'
import { verifiedWorkspaceSnapshot, workspaceFileDigest } from './storage-snapshot.ts'

// Copy durable web records with the same application identifiers. Runtime
// leases belong to the old process. Other state needs its domain's cutover.
const webTables = [
  'folders', 'sessions', 'folder_layout', 'session_layout', 'session_locations', 'session_suppliers',
  'folder_locations', 'folder_sources', 'folder_sharing', 'folder_grants', 'folder_legacy_default',
  'attachments', 'attachment_source_types', 'attachment_owners', 'dsh_attachment_references', 'receipts', 'draft_title_receipts',
  'submission_schedules', 'queue', 'messages', 'session_replies', 'session_reads', 'session_run_failures', 'chat_retry_settings',
  'queue_policy', 'queue_pauses', 'queue_interrupt_guides', 'queue_steered_messages', 'queue_autoplan',
  'legacy_session_permissions', 'queue_controls', 'queue_control_history', 'queue_reconciliations',
  'folder_models', 'session_models', 'folder_efforts', 'session_efforts', 'queue_models', 'native_attempts',
  'queue_plan_sources', 'queue_plan_transfers', 'native_threads', 'native_thread_predecessors', 'goal_wakes', 'goal_cadences', 'session_triggers',
  'session_trigger_messages', 'session_trigger_cancellations', 'combination_active', 'combination_pending',
  'combination_exhausted', 'combination_policies', 'message_activity', 'session_agents',
  'memos', 'excerpts', 'personal_cards', 'session_documents', 'session_comments', 'session_favorites',
  'feedback_categories',
]
const regeneratedSequence = new Set(['queue', 'messages', 'queue_reconciliations'])
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"'

function tables(db: DatabaseSync) {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
    .all().map(row => String(row.name)))
}

function orderedFolders(db: DatabaseSync) {
  return db.prepare(`SELECT f.id FROM folders f LEFT JOIN folder_layout l ON l.folder=f.id
    ORDER BY l.rank IS NULL,l.rank,f.rowid`).all().map(row => String(row.id))
}

/** Add one verified native backup to an unopened, sealed legacy takeover.
 * Work exclusively on the candidate. Keep queue states and receipt IDs intact.
 */
export async function mergeNativeWorkspace(candidate: string, backup: string) {
  const { snapshot, inventory } = await verifiedWorkspaceSnapshot(backup)
  if (inventory.mode !== 'native') throw new Error('保留二代工作区需要原生备份')
  const source = new DatabaseSync(snapshot, { readOnly: true })
  try {
    const sourceTables = tables(source)
    const marker = source.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
    if (!marker.get('host-workspace') || marker.get('legacy-history-stage')) {
      throw new Error('只允许合并已使用同一宿主账号体系的独立二代工作区')
    }
    if (source.prepare("SELECT 1 FROM queue WHERE state='running' LIMIT 1").get() ||
        source.prepare('SELECT 1 FROM queue_interrupt_guides WHERE interrupted IS NOT NULL LIMIT 1').get()) {
      throw new Error('二代工作区仍有未结算投递，请在派发停止后重新备份')
    }
    if (source.prepare('SELECT 1 FROM folders f LEFT JOIN folder_sharing s ON f.id=s.folder WHERE s.folder IS NULL LIMIT 1').get()) {
      throw new Error('二代分组缺少可保留的宿主权限')
    }
    for (const table of sourceTables) {
      if (table !== 'workspace_migrations' && table !== 'native_dispatcher' && !webTables.includes(table) &&
          source.prepare(`SELECT 1 FROM ${identifier(table)} LIMIT 1`).get()) {
        throw new Error(`二代备份的 ${table} 需通过对应功能的接管流程迁入`)
      }
    }

    const db = new DatabaseSync(candidate)
    try {
      db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON')
      const isTakeover = db.prepare('SELECT 1 FROM workspace_migrations WHERE id=?')
      if (!isTakeover.get('legacy-hosted-takeover') || isTakeover.get('legacy-hosted-takeover-started')) {
        throw new Error('必须合并到尚未启动的原生接管候选')
      }
      migratePriorityGuideSchema(db)
      const folders = [...orderedFolders(db), ...orderedFolders(source)]
      const destinationTables = tables(db)
      if (!destinationTables.has('dsh_attachment_references') && inventory.counts.dsh_attachment_references) {
        db.exec(dshAttachmentReferenceSchema)
        destinationTables.add('dsh_attachment_references')
      }
      if (!destinationTables.has('draft_title_receipts') && inventory.counts.draft_title_receipts) {
        db.exec(draftTitleReceiptSchema)
        destinationTables.add('draft_title_receipts')
      }
      if (!destinationTables.has('session_documents') && inventory.counts.session_documents) {
        new SessionDocuments(db)
        destinationTables.add('session_documents')
      }
      for (const table of webTables) {
        if (!sourceTables.has(table)) continue
        const name = identifier(table)
        const rows = source.prepare(`SELECT * FROM ${name} ORDER BY rowid`).iterate()
        for (const row of rows) {
          if (!destinationTables.has(table)) throw new Error(`接管候选缺少二代数据表 ${table}`)
          if (table === 'feedback_categories') {
            const previous = db.prepare('SELECT * FROM feedback_categories WHERE key=?').get(row.key)
            if (previous && (isDeepStrictEqual(previous, row) || FeedbackCatalog.isDefaultRow(row))) continue
          }
          const columns = Object.keys(row).filter(column => column !== 'seq' || !regeneratedSequence.has(table))
          try {
            db.prepare(`INSERT INTO ${name} (${columns.map(identifier).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
              .run(...columns.map(column => row[column]!))
          } catch (error) {
            throw new Error(`二代数据无法原样并入 ${table}，请核对编号、配置和数据格式`, { cause: error })
          }
        }
      }
      if (db.prepare(`SELECT 1 FROM receipts r JOIN legacy_submission_keys l ON r.id=l.id
        LEFT JOIN legacy_receipt_sessions s ON r.session=s.session WHERE s.session IS NULL LIMIT 1`).get()) {
        throw new Error('二代投递编号与旧版回执重叠，须核对同一请求的两边证据')
      }
      const rank = db.prepare('INSERT INTO folder_layout(folder,rank) VALUES (?,?) ON CONFLICT(folder) DO UPDATE SET rank=excluded.rank')
      folders.forEach((folder, index) => rank.run(folder, index))
      db.exec(`CREATE TABLE takeover_native_sessions (session TEXT PRIMARY KEY REFERENCES sessions(key));
        INSERT INTO takeover_native_sessions SELECT s.key FROM sessions s
          LEFT JOIN legacy_receipt_sessions l ON s.key=l.session WHERE l.session IS NULL;`)
      const count = Number(db.prepare('SELECT COUNT(*) AS n FROM takeover_native_sessions').get()?.n)
      if (count !== inventory.counts.sessions || db.prepare('PRAGMA foreign_key_check').get() ||
          await workspaceFileDigest(snapshot) !== inventory.sha256) throw new Error('二代备份内容变化或接管候选引用不完整')
      db.prepare('INSERT INTO workspace_migrations(id) VALUES (?)').run('takeover-native-backup:' + inventory.sha256)
      db.exec('COMMIT')
    } finally { db.close() }
  } finally { source.close() }
}
