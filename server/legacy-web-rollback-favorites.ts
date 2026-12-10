import type { DatabaseSync } from 'node:sqlite'
import type { FeedbackSnapshot, SessionRef } from '../src/domain.ts'
import { captureFeedbackSnapshot, feedbackContextLimit } from './feedback-snapshot.ts'

type FavoriteRow = { ai: SessionRef['ai']; sid: string; session: string; message: string; legacy_id: string | null;
  role: 'user' | 'assistant'; created: number | null; folder: string; archived: number; source: string | null }
type FavoriteChange = SessionRef & { message: string; role: FavoriteRow['role']; expectedFolder: string | null;
  expected: { at: number | null } | null; current: number | null; snapshot?: FeedbackSnapshot; imported?: true }
const sessionId = /^[\p{L}\p{N}_-]{1,80}$/u
const messageId = /^[\p{L}\p{N}_-]{1,120}(?:#[0-9]{1,4})?$/u
const folderId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) &&
  value >= 0 && value <= 8.64e15
const contextIds = ['prompt_mid', 'answer_mid', 'previous_answer_mid', 'next_prompt_mid'] as const

function favorites(db: DatabaseSync) {
  return db.prepare(`SELECT session.ai,session.id AS sid,msg.session,msg.id AS message,msg.role,saved.created,
    mapping.legacy_id,session.folder,session.archived,folder.source
    FROM session_favorites saved JOIN messages msg ON msg.id=saved.message JOIN sessions session ON session.key=msg.session
    LEFT JOIN legacy_message_ids mapping ON mapping.session=msg.session AND mapping.message=msg.id
    LEFT JOIN folder_sources folder ON folder.folder=session.folder
    ORDER BY msg.id COLLATE BINARY`).iterate() as NodeJS.Iterator<FavoriteRow>
}

export function projectLegacyWebFavorites(before: DatabaseSync, after: DatabaseSync): FavoriteChange[] {
  const oldSession = before.prepare(`SELECT entry.folder,entry.archived,source.source FROM sessions entry
    LEFT JOIN folder_sources source ON source.folder=entry.folder WHERE entry.key=?`)
  const mapping = before.prepare('SELECT legacy_id FROM legacy_message_ids WHERE session=? AND message=?')
  const left = favorites(before), right = favorites(after)
  const changes: FavoriteChange[] = []
  let bytes = 0
  try {
    let old = left.next(), current = right.next()
    while (!old.done || !current.done) {
      const order = old.done ? 1 : current.done ? -1 :
        Buffer.compare(Buffer.from(old.value.message), Buffer.from(current.value.message))
      const previous = order <= 0 ? old.value as FavoriteRow : undefined
      const next = order >= 0 ? current.value as FavoriteRow : undefined
      if (order <= 0) old = left.next()
      if (order >= 0) current = right.next()
      if (previous && next && previous.created === next.created && previous.session === next.session && previous.role === next.role) continue
      const row = (previous ?? next)!
      const original = oldSession.get(row.session)
      const expectedFolder = (original?.folder ?? null) as string | null
      const identity = row.legacy_id ?? row.message
      if ((row.ai !== 'codex' && row.ai !== 'claude-code') || !sessionId.test(row.sid) || !messageId.test(identity) ||
        (row.role !== 'user' && row.role !== 'assistant') || row.source || row.folder === 'unassigned' ||
        original?.source || original?.archived || (expectedFolder !== null && !folderId.test(expectedFolder)) ||
        (previous && (!previous.legacy_id || (previous.created !== null && !validTime(previous.created)))) ||
        (next && (!validTime(next.created) || next.role !== row.role || next.session !== row.session)) || changes.length >= 8192) {
        throw new Error('收藏回切缺少旧消息、时间或会话证据 ' + row.message)
      }
      const change: FavoriteChange = { ai: row.ai, id: row.sid, message: identity, role: row.role, expectedFolder,
        expected: previous ? { at: previous.created } : null, current: next?.created ?? null }
      if (!previous && next) {
        const snapshot = captureFeedbackSnapshot(after, row.session, row.message)
        if (!snapshot || snapshot.role !== row.role || !validTime(snapshot.ts) ||
          [snapshot.text, snapshot.prompt, snapshot.answer, snapshot.previous_answer, snapshot.next_prompt]
            .some(text => text !== undefined && (text.includes('\0') || [...text].length > feedbackContextLimit)) ||
          (snapshot.cwd !== undefined && (snapshot.cwd.includes('\0') || [...snapshot.cwd].length > 4096)) ||
          (snapshot.tools && (snapshot.tools.length > 512 || snapshot.tools.some(tool => typeof tool !== 'string' ||
            tool.includes('\0') || [...tool].length > 512)))) {
          throw new Error('收藏缺少可回切的消息快照 ' + row.message)
        }
        for (const field of contextIds) {
          const id = snapshot[field]
          if (id) {
            const legacy = String(mapping.get(row.session, id)?.legacy_id ?? id)
            if (!messageId.test(legacy)) throw new Error('收藏上下文消息编号无效 ' + id)
            snapshot[field] = legacy
          }
        }
        if ((bytes += Buffer.byteLength(JSON.stringify(snapshot))) > 32 * 1024 * 1024) {
          throw new Error('收藏回切快照超出上限')
        }
        change.snapshot = snapshot
        if (!row.legacy_id) change.imported = true
      }
      changes.push(change)
    }
  } finally {
    left.return?.()
    right.return?.()
  }
  return changes
}
