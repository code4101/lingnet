import type { DatabaseSync } from 'node:sqlite'
import { collectionPageSize, type CollectionPage, type CollectionQuery } from '../src/domain.ts'
import { readFeedback } from './feedback-details.ts'
import { FeedbackCatalog } from './feedback-catalog.ts'

export class MessageCollection {
  private readonly db: DatabaseSync
  private readonly favorites: boolean
  private readonly comments: boolean
  private readonly commentsUpdated: boolean
  private readonly commentsFeedback: boolean
  private readonly commentsSnapshot: boolean

  constructor(db: DatabaseSync) {
    this.db = db
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('session_favorites','session_comments')").all()
    this.favorites = tables.some(table => table.name === 'session_favorites')
    this.comments = tables.some(table => table.name === 'session_comments')
    const columns = this.comments ? db.prepare('PRAGMA table_info(session_comments)').all() : []
    this.commentsUpdated = columns.some(column => column.name === 'updated')
    this.commentsFeedback = columns.some(column => column.name === 'feedback')
    this.commentsSnapshot = columns.some(column => column.name === 'snapshot')
  }

  static readonly schema = `CREATE TABLE IF NOT EXISTS session_favorites (
    message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, created INTEGER
  );`

  column() { return this.favorites ? 'f.message IS NOT NULL' : '0' }
  join() { return this.favorites ? 'LEFT JOIN session_favorites f ON f.message=messages.id' : '' }

  set(message: string, favorite: boolean) {
    if (favorite) this.db.prepare('INSERT OR IGNORE INTO session_favorites VALUES (?,?)').run(message, Date.now())
    else this.db.prepare('DELETE FROM session_favorites WHERE message=?').run(message)
    return { favorite }
  }

  importFavorite(message: string, created: number | null) {
    this.db.prepare('INSERT INTO session_favorites VALUES (?,?)').run(message, created)
  }

  private select(query: CollectionQuery, folders?: string[]) {
    const sources = []
    if (this.comments && query.kind !== 'favorite') sources.push(
      `SELECT 'comment' AS kind,id,message,remark,tag,${this.commentsUpdated ? 'COALESCE(updated,created)' : 'created'}
       AS at,created,${this.commentsFeedback ? 'feedback' : 'NULL AS feedback'},${this.commentsSnapshot ? 'snapshot' : 'NULL AS snapshot'}
       FROM session_comments WHERE message IS NOT NULL`)
    if (this.favorites && query.kind !== 'comment' && !query.tag && !query.category) sources.push(
      "SELECT 'favorite' AS kind,message AS id,message,NULL AS remark,NULL AS tag,created AS at,created,NULL AS feedback,NULL AS snapshot FROM session_favorites")
    if (!sources.length || folders?.length === 0) return
    const conditions: string[] = []
    const params: string[] = []
    function where(condition: string, value: string) { conditions.push(condition); params.push(value) }
    if (folders) where('s.folder IN (SELECT value FROM json_each(?))', JSON.stringify(folders))
    if (query.ai) where('s.ai=?', query.ai)
    if (query.role) where('m.role=?', query.role)
    if (query.tag) where("instr(',' || c.tag || ',', ',' || ? || ',')>0", query.tag)
    if (query.category) where("EXISTS (SELECT 1 FROM json_each(c.feedback,'$.categories') WHERE value=?)", query.category)
    if (query.q) where(`instr(lower(m.text || char(10) || COALESCE(c.remark,'') || char(10) ||
      COALESCE(json_extract(c.feedback,'$.comment'),'') || char(10) || COALESCE(json_extract(c.feedback,'$.expected'),'') ||
      char(10) || COALESCE(c.snapshot,'')),lower(?))>0`, query.q)
    const clause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''
    return { params, from: `FROM (${sources.join(' UNION ALL ')}) c
      JOIN messages m ON m.id=c.message JOIN sessions s ON s.key=m.session ${clause}
      ORDER BY c.at DESC,c.kind,c.id` }
  }

  page(query: CollectionQuery, offset: number, folders?: string[]): CollectionPage {
    const selected = this.select(query, folders)
    if (!selected) return { items: [], nextOffset: null }
    const limit = collectionPageSize
    const rows = this.db.prepare(`SELECT c.kind,c.id,s.ai,s.id AS sid,s.name,m.id AS message,m.role,
      substr(m.text,1,240) AS text,c.remark,c.tag,c.at,c.feedback,c.snapshot IS NOT NULL AS has_snapshot
      ${selected.from} LIMIT ? OFFSET ?`).all(...selected.params, limit + 1, offset) as unknown as (
        Omit<CollectionPage['items'][number], 'session' | 'feedback'> &
        { ai: CollectionPage['items'][number]['session']['ai']; sid: string; feedback: string | null; has_snapshot: number }
      )[]
    return { items: rows.slice(0, limit).map(({ ai, sid, feedback, has_snapshot, ...row }) =>
      ({ ...row, session: { ai, id: sid }, ...(feedback ? { feedback: readFeedback(feedback) } : {}),
        ...(has_snapshot ? { hasSnapshot: true } : {}) })),
      nextOffset: rows.length > limit ? offset + limit : null }
  }

  *exportFeedback(query: CollectionQuery, folders?: string[]) {
    const selected = this.select({ ...query, kind: 'comment' }, folders)
    if (!selected || query.kind === 'favorite') return
    const catalog = new Map(new FeedbackCatalog(this.db).list().map(row => [row.key, row.label]))
    const rows = this.db.prepare(`SELECT c.id,s.ai,s.id AS session_id,m.id AS message_id,m.role,
      c.remark,c.tag,c.at,c.created,c.feedback,c.snapshot ${selected.from}`).iterate(...selected.params)
    for (const row of rows) {
      const { at, created, feedback, snapshot, ...identity } = row
      const details = readFeedback(feedback)
      const categories = details?.categories ?? []
      const labels = details?.categoryLabels ?? {}
      yield Buffer.from(JSON.stringify({
        ...identity, rating: details?.rating ?? '', categories, comment: details?.comment ?? '', expected: details?.expected ?? '',
        comment_type: details?.kind ?? '', feedback_scope: details?.scope ?? '', derived: details?.derived ?? [],
        snapshot: typeof snapshot === 'string' ? JSON.parse(snapshot) : {},
        created_at: Number(created) / 1000, updated_at: Number(at) / 1000,
        category_labels: categories.map(key => catalog.get(key) ?? (Object.hasOwn(labels, key) ? labels[key] : key)),
      }) + '\n')
    }
  }
}
