import type { DatabaseSync } from 'node:sqlite'

export interface SessionReadStoreHost {
  db: DatabaseSync
  /** 只读快照可能没有已读表，此时不推断未读回复。 */
  available: boolean
  atomic<T>(operation: () => T): T
}

/** 记录每个查看者最后读到的回复，并在会话列表中暴露仍未读的那条回复。 */
export class SessionReadStore {
  private readonly host: SessionReadStoreHost

  constructor(host: SessionReadStoreHost) {
    this.host = host
  }

  unreadReply(session: string, owner: string, running: boolean): string | undefined {
    if (!this.host.available || running) return undefined
    return this.host.db.prepare(`SELECT m.id FROM session_replies s
      JOIN messages m ON m.id=s.reply LEFT JOIN session_reads r ON r.session=s.session AND r.owner=?
      LEFT JOIN messages seen ON seen.id=r.reply
      WHERE s.session=? AND m.seq>COALESCE(seen.seq,0)`).get(owner, session)?.id as string | undefined
  }

  mark(session: string, message: string, owner: string): boolean {
    return this.host.atomic(() => {
      // A delayed acknowledgement covers only the reply that was displayed, even after a new reply lands.
      const result = this.host.db.prepare(`INSERT INTO session_reads (owner,session,reply)
        SELECT ?,m.session,m.id FROM messages m JOIN session_replies s ON s.session=m.session JOIN messages latest ON latest.id=s.reply
        WHERE m.id=? AND m.session=? AND m.role='assistant' AND m.seq<=latest.seq
        ON CONFLICT(owner,session) DO UPDATE SET reply=excluded.reply
        WHERE (SELECT seq FROM messages WHERE id=excluded.reply)>(SELECT seq FROM messages WHERE id=session_reads.reply)`)
        .run(owner, message, session)
      return Boolean(result.changes)
    })
  }
}
