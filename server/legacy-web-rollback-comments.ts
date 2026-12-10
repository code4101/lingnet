import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { commentTextLimit, hasFeedback, type FeedbackDetails, type FeedbackSnapshot, type SessionRef } from '../src/domain.ts'
import { defaultFeedbackTag, feedbackDetails } from './feedback-details.ts'
import { feedbackContextLimit, parseFeedbackSnapshot } from './feedback-snapshot.ts'

type CommentRow = { ai: SessionRef['ai']; sid: string; session: string; id: string; message: string; messageCreated: number;
  legacyMessage: string | null; role: 'user' | 'assistant'; remark: string; tag: string; author: string; created: number;
  updated: number | null; feedback: string | null; snapshot: string | null }
type CommentValue = Omit<FeedbackDetails, 'categoryLabels'> & { remark: string; tag: string; author: string; createdAt: number; updatedAt: number }
type CommentChange = SessionRef & { commentId: string; message: string; role: CommentRow['role']; expectedFolder: string | null;
  expected: CommentValue | null; current: CommentValue | null; snapshot?: FeedbackSnapshot; imported?: true }
const sessionId = /^[\p{L}\p{N}_-]{1,80}$/u
const messageId = /^[\p{L}\p{N}_-]{1,120}(?:#[0-9]{1,4})?$/u
const commentId = /^[a-f0-9]{32}$/
const folderId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const contextIds = ['prompt_mid', 'answer_mid', 'previous_answer_mid', 'next_prompt_mid'] as const
const emptyFeedback = { rating: '', kind: '', scope: '', categories: [], comment: '', expected: '', derived: [] } as const
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
const validText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && !value.includes('\0') && [...value].length <= limit

function comments(db: DatabaseSync) {
  return db.prepare(`SELECT entry.ai,entry.id AS sid,comment.*,msg.created AS messageCreated,msg.role,mapping.legacy_id AS legacyMessage
    FROM session_comments comment LEFT JOIN sessions entry ON entry.key=comment.session
    LEFT JOIN messages msg ON msg.id=comment.message AND msg.session=comment.session
    LEFT JOIN legacy_message_ids mapping ON mapping.message=msg.id
    WHERE comment.message IS NOT NULL ORDER BY comment.id COLLATE BINARY`).iterate() as NodeJS.Iterator<CommentRow>
}

function value(row: CommentRow): CommentValue {
  const details = feedbackDetails(row.feedback === null ? emptyFeedback : JSON.parse(row.feedback))
  const updatedAt = row.updated ?? row.created
  if (!details || !validTime(row.created) || !validTime(updatedAt) || updatedAt < row.created ||
    !validText(row.remark, commentTextLimit) || !validText(row.tag, 40) || !validText(row.author, 250) ||
    /[\u0000-\u001f\u007f]/.test(row.author) ||
    [...details.categories, details.comment, details.expected, ...details.derived].some(text => text.includes('\0')) ||
    (!row.remark.trim() && !hasFeedback(details)) ||
    (details.kind && row.role !== (details.kind === 'dislike' ? 'assistant' : 'user'))) {
    throw new Error('评论回切字段无效 ' + row.id)
  }
  return { ...details, remark: row.remark, tag: row.tag || defaultFeedbackTag(row.remark, details),
    author: row.author, createdAt: row.created, updatedAt }
}

export function projectLegacyWebComments(before: DatabaseSync, after: DatabaseSync,
  promoted: ReadonlyMap<string, string>, automatic: ReadonlySet<string> = new Set()): CommentChange[] {
  const session = (db: DatabaseSync) => db.prepare(`SELECT entry.folder,entry.archived,source.source FROM sessions entry
    LEFT JOIN folder_sources source ON source.folder=entry.folder WHERE entry.key=?`)
  const originalSession = session(before), currentSession = session(after)
  const originalId = before.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_comment_ids'").get()
    ? before.prepare('SELECT legacy_id FROM legacy_comment_ids WHERE id=?') : undefined
  const mapping = before.prepare('SELECT legacy_id FROM legacy_message_ids WHERE session=? AND message=?')
  const left = comments(before), right = comments(after)
  const changes: CommentChange[] = []
  const selectedIds = new Set<string>()
  let bytes = 0
  try {
    let old = left.next(), current = right.next()
    while (!old.done || !current.done) {
      const order = old.done ? 1 : current.done ? -1 : Buffer.compare(Buffer.from(old.value.id), Buffer.from(current.value.id))
      const previous = order <= 0 ? old.value as CommentRow : undefined
      const next = order >= 0 ? current.value as CommentRow : undefined
      if (order <= 0) old = left.next()
      if (order >= 0) current = right.next()
      if (previous && next && isDeepStrictEqual(previous, next)) continue
      const row = (previous ?? next)!
      const original = originalSession.get(row.session), active = currentSession.get(row.session)
      const expectedFolder = (original?.folder ?? null) as string | null
      const branch = automatic.has(row.session)
      const cleaned = row.id.replaceAll('-', '')
      const id = previous ? originalId?.get(row.id)?.legacy_id : promoted.get(row.id) ??
        (branch && !commentId.test(cleaned) ? createHash('sha256').update(row.session + '\n' + row.id).digest('hex').slice(0, 32) : cleaned)
      const message = row.legacyMessage ?? row.message
      if ((row.ai !== 'codex' && row.ai !== 'claude-code') || !sessionId.test(row.sid) || !messageId.test(message) ||
        typeof id !== 'string' || !commentId.test(id) || (row.role !== 'user' && row.role !== 'assistant') ||
        !active || (active.source && !(branch && !original && active.source === 'automatic')) ||
        active.folder === 'unassigned' || original?.source || original?.archived ||
        (expectedFolder !== null && !folderId.test(expectedFolder)) ||
        (previous && next && (next.session !== previous.session || next.message !== previous.message ||
          next.role !== previous.role || next.created !== previous.created || next.snapshot !== previous.snapshot)) ||
        changes.length >= 8192) throw new Error('评论回切缺少原编号或会话证据 ' + row.id)
      const change: CommentChange = { ai: row.ai, id: row.sid, commentId: id, message, role: row.role, expectedFolder,
        expected: previous ? value(previous) : null, current: next ? value(next) : null }
      if (isDeepStrictEqual(change.expected, change.current)) continue
      if (selectedIds.has(id)) throw new Error('回切包内旧评论编号冲突 ' + id)
      selectedIds.add(id)
      if (!previous && next) {
        const snapshot = parseFeedbackSnapshot(next.snapshot ? JSON.parse(next.snapshot) : null, row.role)
        if (!snapshot || !validTime(snapshot.ts) || snapshot.ts !== row.messageCreated ||
          [snapshot.text, snapshot.prompt, snapshot.answer, snapshot.previous_answer, snapshot.next_prompt]
            .some(text => text !== undefined && !validText(text, feedbackContextLimit)) ||
          (snapshot.cwd !== undefined && !validText(snapshot.cwd, 4096)) ||
          (snapshot.tools && (snapshot.tools.length > 512 || snapshot.tools.some(tool => !validText(tool, 512))))) {
          throw new Error('评论回切缺少可核实的上下文 ' + row.id)
        }
        for (const field of contextIds) {
          const id = snapshot[field]
          if (id !== undefined) {
            const legacy = String(mapping.get(row.session, id)?.legacy_id ?? id)
            if (!messageId.test(legacy)) throw new Error('评论上下文消息编号无效 ' + id)
            snapshot[field] = legacy
          }
        }
        change.snapshot = snapshot
        if (!row.legacyMessage) change.imported = true
      }
      if ((bytes += Buffer.byteLength(JSON.stringify(change))) > 32 * 1024 * 1024) throw new Error('评论回切超出容量')
      changes.push(change)
    }
  } finally {
    left.return?.()
    right.return?.()
  }
  return changes
}
