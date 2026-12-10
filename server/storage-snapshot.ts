import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { backupWorkspaceScope, heldBackupInstance, migrationInstance, type BackupHold } from './migration-hold.ts'
import { dshAttachmentReferenceSchema } from './repository.ts'
import { terminalQueueRevision } from './terminal-queue-plans.ts'

export const databaseName = (mode: 'demo' | 'native') => mode === 'native' ? 'native.sqlite' : 'preview.sqlite'
export type StorageMode = 'demo' | 'native'
const payload = 'workspace.sqlite'
const manifest = 'manifest.json'
const tables = ['folders', 'sessions', 'messages', 'attachments', 'queue', 'receipts',
  'memos', 'excerpts', 'native_threads', 'message_activity', 'session_agents'] as const
const additionalTables = ['attachment_owners', 'dsh_attachment_references', 'folder_layout', 'session_layout', 'session_locations', 'folder_locations', 'folder_sharing', 'draft_title_receipts',
  'folder_grants', 'folder_legacy_default', 'personal_cards', 'submission_schedules', 'queue_policy', 'queue_edit_receipts', 'queue_pauses', 'queue_autoplan', 'queue_controls', 'queue_control_history', 'queue_reconciliations', 'folder_models',
  'queue_interrupt_guides', 'queue_steered_messages', 'queue_plan_sources', 'queue_plan_transfers',
  'session_models', 'queue_models', 'folder_efforts', 'session_efforts', 'native_attempts', 'native_thread_predecessors', 'goal_wakes', 'goal_cadences',
  'session_triggers', 'session_trigger_messages', 'session_trigger_cancellations', 'session_comments', 'session_favorites', 'feedback_categories',
  'session_replies', 'session_reads', 'session_run_failures', 'chat_retry_settings',
  'peer_inbox', 'peer_transfers', 'peer_transfer_chunks', 'peer_outbox', 'legacy_peer_archive', 'peer_task_sessions', 'peer_task_turns',
  'peer_task_cancellations', 'peer_task_merges', 'peer_task_legacy_receipts', 'peer_task_takeover',
  'legacy_message_ids', 'legacy_batch_evidence', 'legacy_outbox_state', 'legacy_outbox_items',
  'legacy_session_agents',
  'legacy_receipt_sessions', 'legacy_submission_keys', 'legacy_turn_checkpoints', 'legacy_supplier_sessions', 'legacy_session_permissions',
  'session_documents', 'session_boards', 'folder_sources',
  'terminal_deliveries', 'terminal_queue', 'terminal_queue_pauses', 'terminal_queue_images', 'terminal_queue_edit_receipts', 'terminal_browser_handoffs',
  'terminal_queue_policies', 'terminal_queue_models', 'terminal_model_settings', 'terminal_queue_comments', 'terminal_queue_comment_links',
  'terminal_legacy_bindings', 'terminal_legacy_imports',
  'legacy_terminal_outbox_source', 'legacy_terminal_outbox_items', 'legacy_terminal_model_settings',
  'legacy_terminal_autoplan', 'terminal_queue_autoplan', 'terminal_queue_transfers',
  'terminal_recovery', 'terminal_recovery_images', 'terminal_history', 'terminal_tabs', 'terminal_session_reads', 'legacy_automatic_history',
  'combination_active', 'combination_pending',
  'combination_exhausted', 'combination_policies'] as const
const format = 'lingnet-workspace-v1'

async function regularFile(file: string) {
  if (!(await lstat(file)).isFile()) throw new Error('要求普通文件，不接受链接')
}

export async function workspaceFileDigest(file: string) {
  await regularFile(file)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (await lstat(file + suffix).catch(error => { if (error.code !== 'ENOENT') throw error })) {
      throw new Error('备份不是独立数据库文件')
    }
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function verifyPlanTransfers(db: DatabaseSync) {
  const invalid = db.prepare(`SELECT 1 FROM queue_plan_transfers t
    WHERE t.destination=t.source OR trim(t.task)='' OR json_type(t.inputs)<>'array'
      OR json_array_length(t.inputs) NOT BETWEEN 1 AND 100
      OR json_extract(t.inputs,'$[0].id') IS NOT t.primary_item
      OR json_array_length(t.inputs)<>(SELECT COUNT(DISTINCT json_extract(value,'$.id')) FROM json_each(t.inputs))
      OR EXISTS (
        SELECT 1 FROM json_each(t.inputs) i
        LEFT JOIN receipts r ON r.id=json_extract(i.value,'$.id')
        LEFT JOIN queue_plan_transfers p ON p.destination=json_extract(i.value,'$.prior')
        WHERE r.id IS NULL OR r.fingerprint IS NOT json_extract(i.value,'$.fingerprint')
          OR json_type(i.value,'$.text') IS NOT 'text'
          OR json_type(i.value,'$.createdAt') IS NOT 'integer'
          OR json_type(i.value,'$.attachments') IS NOT 'array'
          OR EXISTS (SELECT 1 FROM json_each(i.value,'$.attachments') f
            WHERE json_type(f.value,'$.id') IS NOT 'text'
              OR length(json_extract(f.value,'$.sha256')) IS NOT 64
              OR json_extract(f.value,'$.sha256') GLOB '*[^0-9a-f]*')
          OR (json_type(i.value,'$.prior') IS NOT NULL AND
             (p.destination IS NOT t.source OR p.primary_item IS NOT r.id OR p.rowid>=t.rowid))
      ) LIMIT 1`).get()
  if (invalid) throw new Error('排程分支原始回执或来源链不一致')
  // A later queue edit may remove a file. Verify the original digest wherever the bytes still exist.
  const files = db.prepare(`SELECT a.bytes,e.sha256 FROM (
    SELECT DISTINCT json_extract(f.value,'$.id') AS id,json_extract(f.value,'$.sha256') AS sha256
    FROM queue_plan_transfers t,json_each(t.inputs) i,json_each(i.value,'$.attachments') f
  ) e JOIN attachments a ON a.id=e.id`).iterate()
  for (const file of files) {
    if (!(file.bytes instanceof Uint8Array) || createHash('sha256').update(file.bytes).digest('hex') !== file.sha256) {
      throw new Error('排程分支原始附件摘要不一致')
    }
  }
}

function verifyTerminalPlanTransfers(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM terminal_queue_transfers LIMIT 1').get()) return
  const images = db.prepare('SELECT name,digest,bytes FROM terminal_queue_images WHERE item=? ORDER BY slot')
  const transfers = db.prepare(`SELECT t.item,t.thread,t.destination,t.source_revision,t.comments,
    q.target,q.state,q.sent,q.attempt,q.text,COALESCE(q.position,q.seq) AS position,r.session,
    EXISTS(SELECT 1 FROM terminal_history h WHERE h.target=q.target AND h.thread=t.thread) AS observed
    FROM terminal_queue_transfers t JOIN terminal_queue q ON q.id=t.item JOIN receipts r ON r.id=t.branch_item`)
  for (const transfer of transfers.iterate()) {
    const files = images.all(transfer.item!).map(({ name, digest, bytes }) => {
      if (!(bytes instanceof Uint8Array) || createHash('sha256').update(bytes).digest('hex') !== digest) {
        throw new Error('终端排程原始附件摘要不一致')
      }
      return { name: String(name), digest: String(digest) }
    })
    const revision = terminalQueueRevision(Number(transfer.attempt) - 1, Number(transfer.position), String(transfer.text), files)
    const priorRevision = JSON.stringify([Number(transfer.attempt) - 1, transfer.position, transfer.text, files])
    if (!transfer.observed || transfer.state !== 'done' || transfer.sent !== 0 || transfer.session !== transfer.destination ||
      (transfer.source_revision !== revision && transfer.source_revision !== priorRevision) ||
      !Array.isArray(JSON.parse(String(transfer.comments)))) {
      throw new Error('终端排程分支来源或回执不一致')
    }
  }
}

function inventory(db: DatabaseSync) {
  const check = db.prepare('PRAGMA quick_check').all()
  if (check.length !== 1 || check[0]?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('数据库完整性校验失败')
  }
  const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
  if (existing.has('queue_plan_transfers')) verifyPlanTransfers(db)
  if (existing.has('terminal_queue_transfers')) verifyTerminalPlanTransfers(db)
  const counted = [...tables, ...additionalTables.filter(table => existing.has(table))]
  const counts = Object.fromEntries(counted.map(table => [table, Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total)]))
  const queued = db.prepare('SELECT state, COUNT(*) AS total FROM queue GROUP BY state ORDER BY state').all()
  return { counts, queued }
}

async function createNewDirectory<T>(path: string, files: string[], operation: () => Promise<T>) {
  await mkdir(path, { mode: 0o700 })
  try { return await operation() }
  catch (error) {
    for (const name of files) await unlink(join(path, name)).catch(() => {})
    await rmdir(path).catch(() => {})
    throw error
  }
}

async function backupMetadata(folder: string) {
  const file = join(folder, manifest)
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > 4096) throw new Error('备份清单无效')
  const row = JSON.parse(await readFile(file, 'utf8'))
  if (row?.format !== format || (row.mode !== 'native' && row.mode !== 'demo')
    || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
    (row.capturedAt !== undefined && (!Number.isSafeInteger(row.capturedAt) || row.capturedAt <= 0 || row.capturedAt > 8.64e15)) ||
    (row.sourceRuntimeInstance !== undefined && !migrationInstance(row.sourceRuntimeInstance))) {
    throw new Error('备份格式无效')
  }
  return row as { format: string; mode: StorageMode; sha256: string; capturedAt?: number; sourceRuntimeInstance?: string }
}

async function checkDigest(file: string, expected: string) {
  if (await workspaceFileDigest(file) !== expected) throw new Error('备份 SHA-256 不匹配')
}

function readInventory(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return inventory(db) } finally { db.close() }
}


async function backfillDshReferences(db: DatabaseSync, source: string) {
  const cache = join(resolve(source), 'dsh-attachments')
  const stat = (path: string) => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!(await stat(cache))?.isDirectory() ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attachment_owners'").get()) return

  db.exec(dshAttachmentReferenceSchema)
  const indexed = db.prepare(`SELECT r.filename FROM dsh_attachment_references r
    JOIN attachment_owners o ON r.attachment=o.attachment AND r.session=o.session WHERE r.session=? AND r.directory=?`)
  const attachments = db.prepare(`SELECT a.id,a.bytes FROM attachments a
    JOIN attachment_owners o ON a.id=o.attachment WHERE o.session=?`)
  const remember = db.prepare('INSERT OR IGNORE INTO dsh_attachment_references VALUES (?,?,?,?)')
  db.exec('BEGIN')
  try {
    for (const { key } of db.prepare("SELECT key FROM sessions WHERE ai='dsh'").all()) {
      const session = String(key)
      const directory = join(cache, createHash('sha256').update(session).digest('hex'))
      if (!(await stat(directory))?.isDirectory()) continue
      const known = new Set(indexed.all(session, directory).map(row => row.filename))
      const unindexed = new Map<string, string[]>()
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const digest = /^([a-f0-9]{64})\.[a-z0-9]{1,12}$/.exec(entry.name)?.[1]
        if (!digest || !entry.isFile() || known.has(entry.name)) continue
        const filenames = unindexed.get(digest) ?? []
        filenames.push(entry.name)
        unindexed.set(digest, filenames)
      }
      if (!unindexed.size) continue
      for (const { id, bytes } of attachments.iterate(session)) {
        if (typeof id !== 'string' || !(bytes instanceof Uint8Array)) continue
        const digest = createHash('sha256').update(bytes).digest('hex')
        const filenames = unindexed.get(digest)
        if (!filenames) continue
        for (const filename of filenames) {
          const file = join(directory, filename)
          const info = await stat(file)
          if (!info?.isFile() || info.size !== bytes.byteLength) continue
          const existing = await readFile(file).catch(error => { if (error.code !== 'ENOENT') throw error })
          if (existing && createHash('sha256').update(existing).digest('hex') === digest) {
            remember.run(session, id, directory, filename)
          }
        }
        unindexed.delete(digest)
        if (!unindexed.size) break
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function backupWorkspace(mode: StorageMode, source: string, destination: string, hold?: BackupHold) {
  const file = join(resolve(source), databaseName(mode))
  await regularFile(file)
  const folder = resolve(destination)
  const workspace = hold ? backupWorkspaceScope(file) : undefined
  const instance = hold ? await heldBackupInstance(hold, workspace!) : undefined
  return createNewDirectory(folder, [payload, payload + '-wal', payload + '-shm', payload + '-journal', manifest, 'manifest.tmp'], async () => {
    const snapshot = join(folder, payload)
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
    try { await backup(db, snapshot) } finally { db.close() }
    const archived = new DatabaseSync(snapshot)
    let view
    try {
      archived.exec('PRAGMA journal_mode=DELETE')
      if (mode === 'native') await backfillDshReferences(archived, source)
      view = inventory(archived)
    } finally { archived.close() }
    const capturedAt = Date.now()
    const sha256 = await workspaceFileDigest(snapshot)
    const metadata = { mode, sha256, capturedAt, ...(instance ? { sourceRuntimeInstance: instance } : {}) }
    await writeFile(join(folder, 'manifest.tmp'), JSON.stringify({ format, ...metadata }), { flag: 'wx', mode: 0o600 })
    if (hold && (backupWorkspaceScope(file) !== workspace || await heldBackupInstance(hold, workspace!) !== instance)) {
      throw new Error('二代停写运行实例或工作区在复制期间变化')
    }
    await rename(join(folder, 'manifest.tmp'), join(folder, manifest))
    return { ...metadata, ...view }
  })
}

export async function verifiedWorkspaceSnapshot(source: string) {
  const folder = resolve(source)
  const { mode, sha256, capturedAt, sourceRuntimeInstance } = await backupMetadata(folder)
  const snapshot = join(folder, payload)
  await checkDigest(snapshot, sha256)
  return { snapshot, inventory: { mode, sha256, ...(capturedAt === undefined ? {} : { capturedAt }),
    ...(sourceRuntimeInstance === undefined ? {} : { sourceRuntimeInstance }), ...readInventory(snapshot) } }
}

export async function verifyWorkspace(source: string) {
  return (await verifiedWorkspaceSnapshot(source)).inventory
}

export async function restoreWorkspace(source: string, destination: string) {
  const folder = resolve(source)
  const { mode, sha256 } = await backupMetadata(folder)
  const snapshot = join(folder, payload)
  await checkDigest(snapshot, sha256)
  const candidate = resolve(destination)
  const staging = 'candidate.tmp'
  return createNewDirectory(candidate, [staging, staging + '-journal'], async () => {
    const file = join(candidate, staging)
    await copyFile(snapshot, file)
    await checkDigest(file, sha256)
    const db = new DatabaseSync(file)
    let quarantined
    let view
    try {
      inventory(db)
      db.exec('BEGIN IMMEDIATE')
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_dispatcher'").get()) {
        db.exec('DELETE FROM native_dispatcher')
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_deliveries'").get()) {
        db.exec("UPDATE terminal_deliveries SET state='uncertain',deadline=0 WHERE state='sending'")
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_queue'").get()) {
        const policies = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_queue_policies'").get()
        const models = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_queue_models'").get()
        db.exec("UPDATE terminal_queue SET state='uncertain' WHERE state<>'done'" + (policies ?
          ' AND NOT EXISTS (SELECT 1 FROM terminal_queue_policies p WHERE p.item=terminal_queue.id AND p.pause_at IS NOT NULL)' : '') +
          (models ? ' AND NOT EXISTS (SELECT 1 FROM terminal_queue_models m WHERE m.item=terminal_queue.id)' : ''))
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='terminal_recovery'").get()) {
        db.exec('UPDATE terminal_recovery SET frozen=1')
      }
      const goalColumns = db.prepare('PRAGMA table_info(goal_wakes)').all()
      if (goalColumns.length) {
        if (!goalColumns.some(row => row.name === 'held')) {
          db.exec('ALTER TABLE goal_wakes ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK(held IN (0,1))')
        }
        db.exec('UPDATE goal_wakes SET held=1')
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_triggers'").get()) {
        db.exec("UPDATE session_triggers SET data=json_set(data,'$.held',json('true'))")
      }
      db.exec("UPDATE native_threads SET reported_usage=NULL WHERE session IN (SELECT session FROM queue WHERE state='running')")
      const controls = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='queue_controls'").get()
      quarantined = Number(db.prepare(`UPDATE queue SET state='uncertain',
        error='从备份恢复，请核对原实例的发送结果' || CASE WHEN error='' THEN '' ELSE '：' || error END
        WHERE state IN ('running', 'pending', 'failed')${controls ? ' AND NOT EXISTS(SELECT 1 FROM queue_controls WHERE item=queue.id)' : ''}`).run().changes)
      db.exec('COMMIT')
      view = inventory(db)
    } finally { db.close() }
    await rename(file, join(candidate, databaseName(mode)))
    return { mode, quarantined, ...view }
  })
}
