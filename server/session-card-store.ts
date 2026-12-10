import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage, Excerpt, Memo, Viewer } from '../src/domain.ts'
import { ServiceError } from './service-error.ts'

export interface MemoRow { id: string; text: string; updated: number }
export interface ExcerptRow extends MemoRow { role: ChatMessage['role'] | null; created: number | null }

/** 会话内的备忘与摘录共用同一套卡片读写；权限由调用方按宿主角色先行判定。 */
export class SessionCardStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  memoCount(session: string, viewer?: Viewer): number {
    const row = (viewer
      ? this.db.prepare("SELECT COUNT(*) AS n FROM personal_cards WHERE owner=? AND session=? AND kind='memo'").get(viewer.id, session)
      : this.db.prepare('SELECT COUNT(*) AS n FROM memos WHERE session=?').get(session))!
    return Number(row.n)
  }

  memos(session: string, viewer?: Viewer): MemoRow[] {
    const rows = viewer ? this.db.prepare(`SELECT id,text,updated FROM personal_cards
      WHERE owner=? AND session=? AND kind='memo' ORDER BY updated DESC`).all(viewer.id, session)
      : this.db.prepare('SELECT id,text,updated FROM memos WHERE session=? ORDER BY updated DESC').all(session)
    return rows as unknown as MemoRow[]
  }

  excerpts(session: string, viewer?: Viewer): ExcerptRow[] {
    const source = viewer ? 'personal_cards' : 'excerpts'
    const owner = viewer ? "AND card.owner=? AND card.kind='excerpt'" : ''
    // Read the original message metadata independently of the transcript's page.
    return this.db.prepare(`SELECT card.id,card.text,card.updated,m.role,m.created FROM ${source} AS card
      LEFT JOIN messages AS m ON m.session=card.session AND m.id=card.id
      WHERE card.session=? ${owner} ORDER BY card.updated DESC`)
      .all(session, ...(viewer ? [viewer.id] : [])) as unknown as ExcerptRow[]
  }

  saveMemo(session: string, text: string, memoId?: string, viewer?: Viewer): Memo {
    const id = memoId ?? randomUUID()
    const updatedAt = Date.now()
    if (viewer) {
      if (memoId && !this.db.prepare("SELECT 1 FROM personal_cards WHERE owner=? AND session=? AND kind='memo' AND id=?")
        .get(viewer.id, session, memoId)) throw new ServiceError(404, '这张备忘卡片已不存在')
      this.personal('memo', session, id, text, updatedAt, viewer)
    } else this.db.prepare(`INSERT INTO memos VALUES (?,?,?,?) ON CONFLICT(session,id) DO UPDATE SET text=excluded.text,updated=excluded.updated`)
      .run(session, id, text, updatedAt)
    return { id, text, updatedAt }
  }

  saveExcerpt(session: string, id: string, text: string, viewer?: Viewer): Excerpt {
    const source = this.db.prepare('SELECT role,created FROM messages WHERE session=? AND id=?').get(session, id) as
      { role: ChatMessage['role']; created: number } | undefined
    if (!source && !(viewer && this.db.prepare("SELECT 1 FROM personal_cards WHERE owner=? AND session=? AND kind='excerpt' AND id=?")
      .get(viewer.id, session, id))) throw new ServiceError(404, '原消息不存在')
    const updatedAt = Date.now()
    if (viewer) this.personal('excerpt', session, id, text, updatedAt, viewer)
    else this.db.prepare(`INSERT INTO excerpts VALUES (?,?,?,?) ON CONFLICT(session,id) DO UPDATE SET text=excluded.text,updated=excluded.updated`)
      .run(session, id, text, updatedAt)
    return { messageId: id, text, updatedAt, ...(source ? { source: { role: source.role, createdAt: source.created } } : { sourceMissing: true }) }
  }

  remove(kind: 'memo' | 'excerpt', session: string, id: string, viewer?: Viewer) {
    if (viewer) this.db.prepare('DELETE FROM personal_cards WHERE owner=? AND session=? AND kind=? AND id=?').run(viewer.id, session, kind, id)
    else this.db.prepare(`DELETE FROM ${kind === 'memo' ? 'memos' : 'excerpts'} WHERE session=? AND id=?`).run(session, id)
  }

  private personal(kind: 'memo' | 'excerpt', session: string, id: string, text: string, updated: number, viewer: Viewer) {
    this.db.prepare(`INSERT INTO personal_cards VALUES (?,?,?,?,?,?) ON CONFLICT(owner,session,kind,id)
      DO UPDATE SET text=excluded.text,updated=excluded.updated`).run(viewer.id, session, kind, id, text, updated)
  }
}
