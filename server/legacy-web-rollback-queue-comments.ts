import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { commentTextLimit, keyOf, type SessionRef } from '../src/domain.ts'

type Value = { remark: string; tag: string; author: string; createdAt: number }
type Row = { ai: SessionRef['ai']; sid: string; session: string; id: string; queued_item: string; remark: string;
  tag: string; author: string; created: number; feedback: string | null; snapshot: string | null }
type QueueTarget = { item: string; text: string; existingItem: boolean; completedMessage?: string }
type Change = SessionRef & Omit<QueueTarget, 'completedMessage'> & { commentId: string; expectedFolder: string | null;
  expected: Value | null; current: Value | null; delivered?: { message: string; commentId?: string } }

export function projectQueueComments(before: DatabaseSync, after: DatabaseSync,
  target: (ref: SessionRef, item: string) => QueueTarget, automatic: ReadonlySet<string> = new Set()) {
  const rows = (db: DatabaseSync) => db.prepare(`SELECT e.ai,e.id AS sid,c.session,c.id,c.queued_item,
    c.remark,c.tag,c.author,c.created,c.feedback,c.snapshot FROM session_comments c
    LEFT JOIN sessions e ON e.key=c.session WHERE c.queued_item IS NOT NULL ORDER BY c.id COLLATE BINARY`)
    .iterate() as NodeJS.Iterator<Row>
  const session = (db: DatabaseSync) => db.prepare(`SELECT e.folder,e.archived,s.source FROM sessions e
    LEFT JOIN folder_sources s ON s.folder=e.folder WHERE e.key=?`)
  const mapping = before.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='legacy_queue_comment_ids'").get()
    ? before.prepare('SELECT legacy_id FROM legacy_queue_comment_ids WHERE id=?') : undefined
  const delivered = after.prepare('SELECT message,session,created FROM session_comments WHERE id=? AND message IS NOT NULL')
  const oldSession = session(before), activeSession = session(after)
  const left = rows(before), right = rows(after)
  const changes: Change[] = []
  const promoted = new Map<string, string>()
  const ids = new Set<string>()
  let bytes = 0
  function value(row: Row | undefined): Value | null {
    if (!row) return null
    if (!row.remark.trim() || [...row.remark].length > commentTextLimit || [...row.tag].length > 40 ||
      (row.remark + row.tag).includes('\0') || [...row.author].length > 250 || /[\u0000-\u001f\u007f]/.test(row.author) ||
      row.feedback !== null || row.snapshot !== null || !Number.isSafeInteger(row.created) || row.created < 0 || row.created > 8.64e15) {
      throw new Error('排队评论回切字段无效 ' + row.id)
    }
    return { remark: row.remark, tag: row.tag, author: row.author, createdAt: row.created }
  }
  try {
    let a = left.next(), b = right.next()
    while (!a.done || !b.done) {
      const order = a.done ? 1 : b.done ? -1 : Buffer.compare(Buffer.from(a.value.id), Buffer.from(b.value.id))
      const previous = order <= 0 && !a.done ? a.value : undefined
      const next = order >= 0 && !b.done ? b.value : undefined
      if (order <= 0) a = left.next()
      if (order >= 0) b = right.next()
      if (isDeepStrictEqual(previous, next)) continue
      const row = next ?? previous!
      const ref = { ai: row.ai, id: row.sid }
      const old = oldSession.get(row.session), active = activeSession.get(row.session)
      const branch = automatic.has(row.session)
      const originalId = row.id.replaceAll('-', '')
      const legacy = previous ? mapping?.get(row.id)?.legacy_id : 'q-' +
        (branch && !/^(?:[a-f0-9]{12}|[a-f0-9]{32})$/.test(originalId)
          ? createHash('sha256').update(row.session + '\n' + row.id).digest('hex').slice(0, 32) : originalId)
      if ((ref.ai !== 'codex' && ref.ai !== 'claude-code') || !/^[\p{L}\p{N}_-]{1,80}$/u.test(ref.id) || keyOf(ref) !== row.session ||
        old?.source || old?.archived || !active || (active.source && !(branch && !old && active.source === 'automatic')) ||
        active.folder === 'unassigned' ||
        (old && (typeof old.folder !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(old.folder))) ||
        typeof legacy !== 'string' || !/^q-(?:[a-f0-9]{12}|[a-f0-9]{32})$/.test(legacy) || ids.has(legacy) ||
        (previous && next && (previous.session !== next.session || previous.queued_item !== next.queued_item ||
          previous.created !== next.created))) {
        throw new Error('排队评论回切缺少原编号、待发项或会话证据 ' + row.id)
      }
      const { completedMessage, ...queue } = target(ref, row.queued_item)
      if (previous && !queue.existingItem) throw new Error('排队评论回切缺少旧待发项 ' + row.id)
      if (!completedMessage && active.archived) throw new Error('排队评论会话已归档 ' + row.id)
      const change: Change = { ...ref, ...queue, commentId: legacy, expectedFolder: old ? String(old.folder) : null,
        expected: value(previous), current: value(next) }
      const bound = previous && !next ? delivered.get(row.id) : undefined
      if (completedMessage) {
        if (!previous || next || (bound && (bound.message !== completedMessage ||
          bound.session !== row.session || bound.created !== row.created))) {
          throw new Error('排队评论与已送达消息归属冲突 ' + row.id)
        }
        change.delivered = { message: completedMessage }
        if (bound) {
          const commentId = createHash('sha256').update('lingnet:queued-comment:' + legacy).digest('hex').slice(0, 32)
          change.delivered.commentId = commentId
          promoted.set(row.id, commentId)
        }
      } else if (bound) {
        throw new Error('排队评论回切缺少完成回执 ' + row.id)
      }
      if (isDeepStrictEqual(change.expected, change.current)) continue
      if ((bytes += Buffer.byteLength(JSON.stringify(change))) > 32 * 1024 * 1024 || changes.length >= 8192) {
        throw new Error('排队评论回切超出容量')
      }
      ids.add(legacy)
      changes.push(change)
    }
  } finally {
    left.return?.()
    right.return?.()
  }
  return { changes, promoted }
}
