import type { DatabaseSync } from 'node:sqlite'
import type { Folder, Session, SessionComment, SessionRef } from '../src/domain.ts'
import { ServiceError } from './service-error.ts'

type Segment = { seq: number; thread: string }
type SavedTab = { target: string; thread: string; name: string; cwd: string | null; updated: number }
type SavedAutomatic = Omit<SavedTab, 'thread'> & { project: string }
export interface TerminalCommentRecord { offset: number; message: string; sha256: string }
export interface TerminalCommentBinding extends TerminalCommentRecord { comments: SessionComment[] }

export function terminalQueueComment(row: Record<string, unknown>): SessionComment {
  const { id, remark, tag, author, createdAt } = row
  return { id: String(id), remark: String(remark), tag: String(tag), createdAt: Number(createdAt),
    ...(author ? { author: String(author) } : {}) }
}

export function terminalQueueComments(db: DatabaseSync, item: string) {
  return db.prepare(`SELECT id,remark,tag,author,created AS createdAt
    FROM terminal_queue_comments WHERE item=? ORDER BY created,id`).all(item).map(terminalQueueComment)
}

export function terminalUnattachedComments(db: DatabaseSync, target: SessionRef) {
  const tables = new Set(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('terminal_queue_comments','terminal_queue_comment_links')`).all().map(row => row.name))
  if (!tables.has('terminal_queue_comments')) return []
  const rows = db.prepare(`SELECT q.id,q.text FROM terminal_queue q
    WHERE q.target=? AND q.state='done' AND EXISTS (SELECT 1 FROM terminal_queue_comments c WHERE c.item=q.id)
    ${tables.has('terminal_queue_comment_links') ? 'AND NOT EXISTS (SELECT 1 FROM terminal_queue_comment_links l WHERE l.item=q.id)' : ''}
    ORDER BY q.seq`).all(target.id)
  return rows.map(row => ({ id: String(row.id), text: String(row.text), comments: terminalQueueComments(db, String(row.id)) }))
}

export const terminalArchiveFolder: Folder = {
  id: 'local-iterm-archive', name: 'iTerm2 归档', harness: 'claude-code', color: '#6e8099',
  source: 'archive', writable: false, archived: true,
}
export const automaticArchiveFolder: Folder = {
  id: 'local-claude-archive', name: '自动会话归档', harness: 'claude-code', color: '#6e8099',
  source: 'archive', writable: false, archived: true,
}

export function archivedTerminalSession(id: string, name: string, cwd: string | null | undefined, updatedAt: number): Session {
  return { ai: 'claude-code', id, name, cwd: cwd || undefined, updatedAt, folder: terminalArchiveFolder.id,
    parent: null, status: 'idle', archived: true, liveTerminal: 'iterm2', memoCount: 0, queueCount: 0 }
}
export function archivedAutomaticSession(id: string, name: string, cwd: string | null, updatedAt: number): Session {
  return { ...archivedTerminalSession(id, name, cwd, updatedAt), folder: automaticArchiveFolder.id, liveTerminal: 'automatic' }
}

/** A cursor names a stored segment within the same visible iTerm2 session. */
export class TerminalHistory {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS terminal_history (
      seq INTEGER PRIMARY KEY, target TEXT NOT NULL, thread TEXT NOT NULL,
      UNIQUE(target,thread)
    );
    CREATE INDEX IF NOT EXISTS terminal_history_order ON terminal_history(target,seq);
    CREATE TABLE IF NOT EXISTS terminal_tabs (
      target TEXT PRIMARY KEY, thread TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT, updated INTEGER NOT NULL,
      FOREIGN KEY (target,thread) REFERENCES terminal_history(target,thread)
    );
    CREATE INDEX IF NOT EXISTS terminal_tabs_archive_order ON terminal_tabs(updated DESC,target);
    CREATE TABLE IF NOT EXISTS terminal_session_reads (
      reader TEXT NOT NULL, target TEXT NOT NULL, seen INTEGER NOT NULL,
      PRIMARY KEY(reader,target)
    );
    CREATE TABLE IF NOT EXISTS legacy_automatic_history (
      target TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS legacy_automatic_archive_order ON legacy_automatic_history(updated DESC,target);`)
    db.exec(`INSERT INTO terminal_tabs (target,thread,name,cwd,updated)
      SELECT h.target,h.thread,h.thread,NULL,0 FROM terminal_history h
      JOIN (SELECT MAX(seq) AS seq FROM terminal_history WHERE target LIKE 'local-iterm-%' GROUP BY target) latest
        ON latest.seq=h.seq WHERE NOT EXISTS (SELECT 1 FROM terminal_tabs t WHERE t.target=h.target)
        ON CONFLICT(target) DO NOTHING;`)
  }

  remember(session: Session, thread: string) {
    this.observe(session, thread)
    this.db.prepare(`INSERT INTO terminal_tabs VALUES (?,?,?,?,?) ON CONFLICT(target) DO UPDATE
      SET thread=excluded.thread,name=excluded.name,cwd=excluded.cwd,updated=excluded.updated
      WHERE terminal_tabs.thread<>excluded.thread OR terminal_tabs.name<>excluded.name
        OR terminal_tabs.cwd IS NOT excluded.cwd OR terminal_tabs.updated<>excluded.updated`)
      .run(session.id, thread, session.name, session.cwd ?? null, session.updatedAt)
  }

  archived(target: SessionRef) {
    if (target.ai !== 'claude-code') return
    const row = this.db.prepare('SELECT * FROM terminal_tabs WHERE target=?').get(target.id) as SavedTab | undefined
    if (row) return { session: archivedTerminalSession(row.target, row.name, row.cwd, row.updated), thread: row.thread }
  }

  hasSavedTabs() {
    return !!this.db.prepare('SELECT 1 FROM terminal_tabs LIMIT 1').get()
  }

  seenThrough(reader: string, target: SessionRef) {
    return this.db.prepare('SELECT seen FROM terminal_session_reads WHERE reader=? AND target=?')
      .get(reader, target.id)?.seen as number | undefined
  }

  startReading(reader: string, target: SessionRef, time: number) {
    this.db.prepare('INSERT OR IGNORE INTO terminal_session_reads VALUES (?,?,?)').run(reader, target.id, time)
  }

  markRead(reader: string, target: SessionRef, time: number) {
    return this.db.prepare('UPDATE terminal_session_reads SET seen=? WHERE reader=? AND target=? AND seen<?')
      .run(time, reader, target.id, time).changes > 0
  }

  automaticArchive(id: string) {
    const row = this.db.prepare('SELECT * FROM legacy_automatic_history WHERE target=?').get(id) as SavedAutomatic | undefined
    if (row) return { project: row.project, session: archivedAutomaticSession(row.target, row.name, row.cwd, row.updated) }
  }

  rememberAutomatic(session: Pick<Session, 'id' | 'name' | 'cwd'>, project: string, updated: number) {
    return this.db.prepare(`INSERT INTO legacy_automatic_history(target,project,name,cwd,updated) VALUES (?,?,?,?,?)
      ON CONFLICT(target) DO UPDATE SET name=excluded.name,cwd=excluded.cwd,updated=MAX(updated,excluded.updated)
      WHERE project=excluded.project AND (name<>excluded.name OR cwd IS NOT excluded.cwd OR updated<excluded.updated)`)
      .run(session.id, project, session.name, session.cwd ?? null, updated).changes > 0
  }

  hasSavedAutomatic() {
    return !!this.db.prepare('SELECT 1 FROM legacy_automatic_history LIMIT 1').get()
  }

  observe(target: SessionRef, thread: string) {
    if (this.segment(target, thread)) return
    this.db.prepare('INSERT INTO terminal_history (target,thread) VALUES (?,?) ON CONFLICT(target,thread) DO NOTHING')
      .run(target.id, thread)
  }

  segment(target: SessionRef, thread: string) {
    return this.db.prepare('SELECT seq,thread FROM terminal_history WHERE target=? AND thread=?')
      .get(target.id, thread) as Segment | undefined
  }

  comments(target: SessionRef, thread: string) {
    const bindings = new Map<number, TerminalCommentBinding>()
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='terminal_queue_comment_links'").get()) return bindings
    const rows = this.db.prepare(`SELECT l.offset,l.message,l.sha256,c.id,c.remark,c.tag,c.author,c.created AS createdAt
      FROM terminal_queue_comment_links l JOIN terminal_queue q ON q.id=l.item AND q.target=l.target AND q.thread=l.thread AND q.state='done'
      JOIN terminal_queue_comments c ON c.item=l.item
      WHERE l.target=? AND l.thread=? ORDER BY l.offset,c.created,c.id`).iterate(target.id, thread)
    for (const row of rows) {
      const offset = Number(row.offset)
      let binding = bindings.get(offset)
      if (!binding) {
        binding = { offset, message: String(row.message), sha256: String(row.sha256), comments: [] }
        bindings.set(offset, binding)
      }
      binding.comments.push(terminalQueueComment(row))
    }
    return bindings
  }

  unattachedComments(target: SessionRef) {
    return terminalUnattachedComments(this.db, target)
  }

  previous(target: SessionRef, seq: number) {
    return this.db.prepare('SELECT seq,thread FROM terminal_history WHERE target=? AND seq<? ORDER BY seq DESC LIMIT 1')
      .get(target.id, seq) as Segment | undefined
  }

  cursor(seq: number, offset?: number) {
    return 't.' + seq + '.' + (offset ?? 'end')
  }

  resolve(target: SessionRef, cursor: string) {
    const match = cursor.match(/^t\.([1-9]\d{0,15})\.(end|[1-9]\d{0,15})$/)
    const seq = Number(match?.[1])
    const offset = match?.[2] === 'end' ? undefined : Number(match?.[2])
    if (!match || !Number.isSafeInteger(seq) || (offset !== undefined && !Number.isSafeInteger(offset))) {
      throw new ServiceError(400, '终端历史游标无效')
    }
    const segment = this.db.prepare('SELECT seq,thread FROM terminal_history WHERE target=? AND seq=?')
      .get(target.id, seq) as Segment | undefined
    if (!segment) throw new ServiceError(404, '终端历史片段不可见')
    return { segment, offset }
  }
}
