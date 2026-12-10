import type { DatabaseSync } from 'node:sqlite'

import { claimTerminalRollbackTarget, projectTerminalMessage, terminalRollbackDisposition } from './legacy-terminal-rollback.ts'
import { legacyTerminalItems, legacyTerminalPauseAt, type LegacyTerminalItem } from './legacy-terminal-source.ts'
import { terminalQueueComments } from './terminal-history.ts'
import { legacyTerminalModelControl, terminalModelControl } from './terminal-model-control.ts'

type AdoptedRow = { item: string; legacy_id: string; source: string; request: string; retryable: number; target: string
  state: string; attempt: number; paused: number; latest: string | null; pauseAt: number | null; sourceObserved: number
  controlsVersion: number; model: string | null; text: string; editToken: string | null; edited: number; guide: number }

/** Project changes to queues that already exist in the stopped legacy workspace. */
export function projectInheritedTerminalRollback(db: DatabaseSync, node: string, targets: Map<string, string>, budget: { remaining: number }) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  if (!tables.has('terminal_legacy_imports') || !db.prepare('SELECT 1 FROM terminal_legacy_imports LIMIT 1').get()) return []
  if (!tables.has('legacy_terminal_outbox_source') ||
      db.prepare('SELECT node FROM legacy_terminal_outbox_source WHERE singleton=1').get()?.node !== node) {
    throw new Error('缺少已接管终端队列的一代停写来源')
  }
  const history = tables.has('terminal_tabs')
  const policies = tables.has('terminal_queue_policies')
  const models = tables.has('terminal_queue_models')
  const queueColumns = new Set(db.prepare('PRAGMA table_info(terminal_queue)').all().map(column => column.name))
  const versioned = db.prepare('PRAGMA table_info(terminal_legacy_bindings)').all().some(column => column.name === 'controls_version')
  const rows = db.prepare(`SELECT i.item,i.legacy_id,i.source,i.request,i.retryable,q.target,q.state,q.attempt,q.text,
    ${queueColumns.has('edit_token') ? 'q.edit_token' : 'NULL'} AS editToken,
    ${queueColumns.has('edited') ? 'q.edited' : '0'} AS edited,
    ${versioned ? 'b.controls_version' : '1'} AS controlsVersion,
    EXISTS(SELECT 1 FROM terminal_queue_pauses p WHERE p.target=q.target) AS paused,
    ${policies ? 'p.pause_at AS pauseAt' : 'NULL AS pauseAt'},
    ${policies ? 'COALESCE(p.guide,0)' : '0'} AS guide,
    ${models ? 'm.settings AS model' : 'NULL AS model'},
    ${history ? `t.thread AS latest, EXISTS(SELECT 1 FROM terminal_history s
      WHERE s.target=q.target AND s.thread=i.source) AS sourceObserved` : 'NULL AS latest,0 AS sourceObserved'}
    FROM terminal_legacy_imports i
    LEFT JOIN terminal_queue q ON q.id=i.item
    LEFT JOIN terminal_legacy_bindings b ON b.source=i.source
    ${policies ? 'LEFT JOIN terminal_queue_policies p ON p.item=q.id' : ''}
    ${models ? 'LEFT JOIN terminal_queue_models m ON m.item=q.id' : ''}
    ${history ? 'LEFT JOIN terminal_tabs t ON t.target=q.target' : ''}
    ORDER BY q.seq`).all() as unknown as AdoptedRow[]
  const snapshots = new Map<string, Map<unknown, LegacyTerminalItem>>()
  const bindings = db.prepare('SELECT target FROM terminal_legacy_bindings WHERE source=?')
  const outcome = db.prepare('SELECT state FROM terminal_deliveries WHERE target=? AND id=?')
  const readFiles = db.prepare('SELECT name,digest,bytes FROM terminal_queue_images WHERE item=? ORDER BY slot')
  const changes = rows.map(row => {
    let snapshot = snapshots.get(row.source)
    if (!snapshot) {
      snapshot = new Map(legacyTerminalItems(db, row.source).map(item => [item.row.id, item]))
      snapshots.set(row.source, snapshot)
    }
    const original = snapshot.get(row.legacy_id)
    const invalid = () => new Error('缺少原终端队列的接管证据 ' + row.legacy_id)
    if (!original || original.row.request_id !== row.request || row.target !== bindings.get(row.source)?.target ||
        !/^local-iterm-[\w-]{1,80}$/.test(row.target) || !Number.isSafeInteger(row.attempt) || row.attempt < 0 ||
        !['done', 'pending', 'sending', 'confirming', 'uncertain'].includes(row.state) || ![0, 1].includes(row.retryable)) throw invalid()
    snapshot.delete(row.legacy_id)
    const session = row.sourceObserved && row.latest ? row.latest : row.source
    if (!/^[A-Za-z0-9][\w.-]{0,159}$/.test(session)) throw invalid()
    if (row.state !== 'done') claimTerminalRollbackTarget(targets, session, row.target)
    const receipt = outcome.get('claude-code/' + row.target, `terminal-queue:${row.item}:${row.attempt}`)?.state
    const disposition = terminalRollbackDisposition(row.state, receipt)
    if (row.pauseAt !== null && (legacyTerminalPauseAt(original) === undefined ||
        !Number.isSafeInteger(row.pauseAt) || row.pauseAt < 0 || row.pauseAt > 8.64e15)) throw invalid()
    const { row: originalRow, paused, receipt: submitted, delivery, comments } = original
    const promoted = row.guide === 1 && originalRow.steer !== true && disposition !== 'retired'
    if (![0, 1].includes(row.guide) || (promoted && (originalRow.kind !== 'message' || !row.retryable))) throw invalid()
    const modelControl = row.model === null ? undefined : terminalModelControl(JSON.parse(row.model))
    if (row.model !== null && (!modelControl || !legacyTerminalModelControl(original) || row.pauseAt !== null)) throw invalid()
    if (![0, 1].includes(row.edited) ||
        ((row.editToken !== null || row.edited) && (originalRow.kind !== 'message' || row.pauseAt !== null ||
          row.model !== null || typeof row.text !== 'string')) ||
        (row.editToken !== null && (disposition !== 'pending' || !row.retryable || !/^[\w-]{1,128}$/.test(row.editToken)))) throw invalid()
    const edit = row.edited && disposition !== 'retired'
      ? projectTerminalMessage(row.item, row.text, readFiles.all(row.item) as Parameters<typeof projectTerminalMessage>[2], budget)
      : undefined
    const images = original.images.map(({ status, size, sha256 }) => status === 'captured' ? { status, size, sha256 } : { status })
    const current = row.controlsVersion >= 2 && tables.has('terminal_queue_comments') ? terminalQueueComments(db, row.item) : undefined
    return { id: row.legacy_id, session, paused: !!row.paused, disposition: disposition === 'pending' && !row.retryable ? 'review' : disposition,
      attempt: row.attempt, expected: { row: originalRow, paused, receipt: submitted, delivery, comments, images },
      ...(current && (current.length || comments.length) ? { comments: disposition === 'retired' ? [] : current } : {}),
      ...(modelControl && disposition !== 'retired' ? { modelControl } : {}),
      ...(row.editToken ? { editing: true } : {}),
      ...(edit ? { edit } : {}),
      ...(promoted ? { steer: true } : {}),
      ...(row.pauseAt === null ? {} : { pauseAt: row.pauseAt }) }
  })
  if ([...snapshots.values()].some(items => items.size)) throw new Error('已接管的旧终端队列记录不完整')
  return changes
}
