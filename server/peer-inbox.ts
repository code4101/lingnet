import type { DatabaseSync } from 'node:sqlite'
import type { PeerMessageNotification } from './peer-notifications.ts'
import { peerText } from './peer-text.ts'
import { ServiceError } from './repository.ts'

type RecordRow = { seq: number; id: string; sender_id: string; sender_name: string; text: string; created: number }

export class PeerInbox {
  private readonly db: DatabaseSync
  private readonly nodeId: string
  private readonly notify?: PeerMessageNotification

  constructor(db: DatabaseSync, nodeId: string, notify?: PeerMessageNotification) {
    this.db = db
    this.nodeId = nodeId
    this.notify = notify
    db.exec(`CREATE TABLE IF NOT EXISTS peer_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL,
      text TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(sender_id,id)
    )`)
  }

  receive(payload: unknown) {
    let message: ReturnType<typeof peerText>
    try { message = peerText(payload, this.nodeId) }
    catch (error) { throw new ServiceError(400, error instanceof Error ? error.message : '节点消息无效') }
    const { id, sender, text } = message
    const inserted = this.db.prepare(`INSERT INTO peer_inbox (id,sender_id,sender_name,text,created) VALUES (?,?,?,?,?)
      ON CONFLICT(sender_id,id) DO NOTHING`).run(id, sender.id, sender.display_name, text, Date.now())
    const row = this.db.prepare('SELECT * FROM peer_inbox WHERE sender_id=? AND id=?').get(sender.id, id) as unknown as RecordRow
    if (row.text !== text || row.sender_name !== sender.display_name) throw new ServiceError(409, '同一消息 ID 的内容已变更')
    if (inserted.changes) this.notify?.(row.sender_id, row.sender_name, row.text)
    return this.public(row)
  }

  page(before?: number) {
    const rows = (before === undefined
      ? this.db.prepare('SELECT * FROM peer_inbox ORDER BY seq DESC LIMIT 101').all()
      : this.db.prepare('SELECT * FROM peer_inbox WHERE seq<? ORDER BY seq DESC LIMIT 101').all(before)) as unknown as RecordRow[]
    return { items: rows.slice(0, 100).map(row => this.public(row)), nextBefore: rows.length > 100 ? rows[99]!.seq : null }
  }

  private public(row: RecordRow) {
    return { id: row.id, sender: { kind: 'device', id: row.sender_id, display_name: row.sender_name },
      direction: 'in', kind: 'text', status: 'received', text: row.text, created_at: row.created / 1000 }
  }
}
