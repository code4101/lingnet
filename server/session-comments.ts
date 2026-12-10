import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { commentPageSize, hasFeedback, type CommentPage, type FeedbackDetails, type FeedbackSnapshot, type SessionComment } from '../src/domain.ts'
import { defaultFeedbackTag, feedbackTagText, readFeedback, splitFeedbackTags } from './feedback-details.ts'
import { captureFeedbackSnapshot } from './feedback-snapshot.ts'
import { ServiceError } from './repository.ts'

type Phase = CommentPage['phase']

export class SessionComments {
  private readonly db: DatabaseSync
  private readonly hasComments: boolean
  private readonly hasFeedbackColumn: boolean
  private readonly hasSnapshotColumn: boolean
  constructor(db: DatabaseSync, readOnly: boolean) {
    this.db = db
    if (!readOnly) db.exec(`CREATE TABLE IF NOT EXISTS session_comments (
      id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(key),
      queued_item TEXT REFERENCES queue(id) ON DELETE CASCADE, message TEXT REFERENCES messages(id) ON DELETE CASCADE,
      remark TEXT NOT NULL, tag TEXT NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER, feedback TEXT, snapshot TEXT,
      CHECK((queued_item IS NULL) != (message IS NULL))
    );
    CREATE INDEX IF NOT EXISTS comments_queue ON session_comments(queued_item,session,created,id);
    CREATE INDEX IF NOT EXISTS comments_message ON session_comments(message,session,created,id);`)
    const columns = new Set(db.prepare('PRAGMA table_info(session_comments)').all().map(column => column.name))
    if (!readOnly) {
      for (const [name, type] of [['updated', 'INTEGER'], ['feedback', 'TEXT'], ['snapshot', 'TEXT']]) {
        if (!columns.has(name)) db.exec(`ALTER TABLE session_comments ADD COLUMN ${name} ${type}`)
        columns.add(name)
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS comments_quick_mark ON session_comments(message,json_extract(feedback,'$.kind'))
        WHERE json_extract(feedback,'$.kind') IN ('dislike','issue');`)
    }
    this.hasComments = columns.has('id')
    this.hasFeedbackColumn = columns.has('feedback')
    this.hasSnapshotColumn = columns.has('snapshot')
  }

  private get fields() {
    return "id,remark,tag,NULLIF(author,'') AS author,created AS createdAt" + (this.hasFeedbackColumn ? ',feedback' : '') +
      (this.hasSnapshotColumn ? ',snapshot IS NOT NULL AS has_snapshot' : '')
  }
  private decode(row: Record<string, unknown>) {
    const { feedback, has_snapshot, ...fields } = row
    return { ...fields, ...(feedback ? { feedback: readFeedback(feedback) } : {}), ...(has_snapshot ? { hasSnapshot: true } : {}) } as SessionComment
  }
  private scope(phase: Phase) { return `${phase === 'queue' ? 'queued_item' : 'message'}=? AND session=?` }

  moveQueued(item: string, source: string, destination: string, mergedItem: string) {
    this.db.prepare('UPDATE session_comments SET session=?,queued_item=? WHERE queued_item=? AND session=?')
      .run(destination, mergedItem, item, source)
  }

  page(session: string, item: string, phase: Phase, offset: number): CommentPage {
    const limit = commentPageSize
    const rows = this.hasComments ? this.db.prepare(`SELECT ${this.fields} FROM session_comments
      WHERE ${this.scope(phase)} ORDER BY created,id LIMIT ? OFFSET ?`).all(item, session, limit + 1, offset) : []
    return { items: rows.slice(0, limit).map(row => this.decode(row)), nextOffset: rows.length > limit ? offset + limit : null, phase }
  }

  snapshot(session: string, item: string, phase: Phase, id: string): FeedbackSnapshot | undefined {
    const value = this.hasSnapshotColumn
      ? this.db.prepare(`SELECT snapshot FROM session_comments WHERE ${this.scope(phase)} AND id=?`).get(item, session, id)?.snapshot
      : undefined
    return typeof value === 'string' ? JSON.parse(value) as FeedbackSnapshot : undefined
  }

  assignedCategories(session: string, item: string, phase: Phase, id: string) {
    const row = this.db.prepare(`SELECT feedback FROM session_comments WHERE ${this.scope(phase)} AND id=?`).get(item, session, id)
    return readFeedback(row?.feedback)?.categories ?? []
  }

  private tagged(folders?: string[], tag?: string) {
    const scope = folders ? JSON.stringify(folders) : null
    return this.db.prepare(`SELECT c.id,c.tag FROM session_comments c JOIN sessions s ON s.key=c.session
      WHERE c.message IS NOT NULL AND c.tag<>'' AND (? IS NULL OR s.folder IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR instr(',' || c.tag || ',',',' || ? || ',')>0)`).iterate(scope, scope, tag ?? null, tag ?? null)
  }

  tags(folders?: string[]) {
    const counts = new Map([['评论', 0]])
    if (this.hasComments) for (const row of this.tagged(folders)) {
      for (const tag of splitFeedbackTags(String(row.tag))) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag))
  }

  renameTag(old: string, targets: string[], folders?: string[]) {
    const rows = [...this.tagged(folders, old)]
    const save = this.db.prepare('UPDATE session_comments SET tag=? WHERE id=?')
    let changed = 0
    for (const { id, tag } of rows) {
      const value = feedbackTagText(splitFeedbackTags(String(tag)).flatMap(token => token === old ? targets : [token]))
      if (value !== tag) changed += Number(save.run(value, id!).changes)
    }
    return { changed }
  }

  add(session: string, item: string, phase: Phase, remark: string, tag: string, author: string, feedback?: FeedbackDetails) {
    const history = phase === 'history'
    const now = Date.now()
    const snapshot = history ? captureFeedbackSnapshot(this.db, session, item) : undefined
    const row = this.db.prepare(`INSERT INTO session_comments (id,session,queued_item,message,remark,tag,author,created,updated,feedback,snapshot)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING ${this.fields}`)
      .get(randomUUID(), session, history ? null : item, history ? item : null, remark,
        tag || (history ? defaultFeedbackTag(remark, feedback) : ''), author, now, now, hasFeedback(feedback) ? JSON.stringify(feedback) : null,
        snapshot ? JSON.stringify(snapshot) : null)
    const saved = row ?? this.db.prepare(`SELECT ${this.fields} FROM session_comments WHERE ${this.scope(phase)}
      AND json_extract(feedback,'$.kind')=?`).get(item, session, feedback?.kind ?? '')
    if (!saved) throw new ServiceError(409, '反馈发生冲突')
    return this.decode(saved)
  }

  importHistory(session: string, message: string, comment: SessionComment & { updatedAt?: number; snapshot?: FeedbackSnapshot }) {
    this.db.prepare(`INSERT INTO session_comments (id,session,queued_item,message,remark,tag,author,created,updated,feedback,snapshot)
      VALUES (?,?,NULL,?,?,?,?,?,?,?,?)`)
      .run(comment.id, session, message, comment.remark, comment.tag, comment.author ?? '', comment.createdAt, comment.updatedAt ?? comment.createdAt,
        comment.feedback ? JSON.stringify(comment.feedback) : null, comment.snapshot ? JSON.stringify(comment.snapshot) : null)
  }

  importQueued(session: string, item: string, comment: SessionComment) {
    this.db.prepare(`INSERT INTO session_comments (id,session,queued_item,remark,tag,author,created,updated)
      VALUES (?,?,?,?,?,?,?,?)`).run(comment.id, session, item, comment.remark, comment.tag, comment.author ?? '', comment.createdAt, comment.createdAt)
  }

  edit(session: string, item: string, phase: Phase, id: string, remark: string, tag: string, feedback?: FeedbackDetails) {
    const prior = this.db.prepare(`SELECT feedback FROM session_comments WHERE ${this.scope(phase)} AND id=?`).get(item, session, id)
    if (!prior) return false
    const previous = readFeedback(prior.feedback)
    const details = feedback ?? previous
    if (!remark && !hasFeedback(details)) return this.remove(session, item, phase, id)
    if (details?.kind && this.db.prepare(`SELECT 1 FROM session_comments WHERE ${this.scope(phase)} AND id<>?
      AND json_extract(feedback,'$.kind')=?`).get(item, session, id, details.kind)) throw new ServiceError(409, '这条消息已有同类标记')
    if (details && previous?.categoryLabels) details.categoryLabels = previous.categoryLabels
    return !!this.db.prepare(`UPDATE session_comments SET remark=?,tag=?,updated=?,feedback=? WHERE ${this.scope(phase)} AND id=?`)
      .run(remark, tag || (phase === 'history' ? defaultFeedbackTag(remark, details) : ''), Date.now(),
        hasFeedback(details) ? JSON.stringify(details) : null, item, session, id).changes
  }

  remove(session: string, item: string, phase: Phase, id: string) {
    return !!this.db.prepare(`DELETE FROM session_comments WHERE ${this.scope(phase)} AND id=?`).run(item, session, id).changes
  }

  delivered(session: string, item: string, message = item) {
    if (!this.db.prepare('SELECT 1 FROM session_comments WHERE queued_item=? AND session=?').get(item, session)) return
    const snapshot = captureFeedbackSnapshot(this.db, session, message)
    this.db.prepare(`UPDATE session_comments SET queued_item=NULL,message=?,tag=COALESCE(NULLIF(tag,''),'评论'),snapshot=?
      WHERE queued_item=? AND session=?`).run(message, snapshot ? JSON.stringify(snapshot) : null, item, session)
  }
}
