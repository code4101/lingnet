import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { DirectoryPeer } from '../src/peer-directory.ts'
import type { PeerConversation, PeerHistoryMessage, PeerHistoryPage } from '../src/peer-messages.ts'
import { peerNodeId } from './peer-identity.ts'
import { ServiceError } from './repository.ts'

type Row = { source: number; seq: number; id: string; peer_key: string; peer_name: string; created: number;
  status: PeerHistoryMessage['status']; text: string; read_at: number | null; error: string;
  file_name: string | null; file_size: number | null; direction: 'in' | 'out'; file_available: number;
  done: number; chat_transfer: string; chat_path: string; inbox_dir: string; inbox_slot: string; inbox_name: string; local_path: string }
type Cursor = [number, number, number]
type Receipt = { id: string; destination: string; status: string }
export type ImportedPeerMessage = { id: string; peerKey: string; peerName: string; senderId: string; senderName: string;
  direction: 'in' | 'out'; kind: 'text' | 'file'; status: PeerHistoryMessage['status']; text: string; error: string;
  created: number; readAt: number | null; fileName: string; localPath?: string; size: number; sha256: string; done: number }

const timeline = (chat = true) => `
  SELECT 1 AS source,seq,id,COALESCE(peer_key,sender_id) AS peer_key,COALESCE(peer_name,sender_name) AS peer_name,
    created,'received' AS status,text,read_at,'' AS error,NULL AS file_name,NULL AS file_size,
    'in' AS direction,0 AS file_available,0 AS done,'' AS chat_transfer,'' AS chat_path,'' AS inbox_dir,'' AS inbox_slot,'' AS inbox_name,
    '' AS local_path FROM peer_inbox
  UNION ALL
  SELECT 2,seq,id,COALESCE(peer_key,sender_id),COALESCE(peer_name,sender_name),created,status,text,
    read_at,error,name,size,direction,file_available,done,
    ${chat ? 'chat_transfer,chat_path,inbox_dir,inbox_slot,inbox_name,local_path' : "'','','','','',''"} FROM peer_transfers
  UNION ALL
  SELECT 3,seq,id,peer_key,peer_name,created,status,text,NULL,error,NULL,NULL,'out',0,0,'','','','','','' FROM peer_outbox
`

export const changedLegacyFile = '旧版文件内容已变化，原件不可取回'

export function peerHistorySummary(db: DatabaseSync) {
  const messages = db.prepare(`SELECT COUNT(*) AS messages, COUNT(DISTINCT peer_key) AS conversations FROM (${timeline(false)})`).get()
  const files = db.prepare(`SELECT COUNT(*) AS files,
    COALESCE(SUM(CASE WHEN file_available=1 THEN 1 ELSE 0 END),0) AS availableFiles,
    COALESCE(SUM(CASE WHEN file_available=0 AND status IN ('received','sent') THEN 1 ELSE 0 END),0) AS missingFiles,
    COALESCE(SUM(CASE WHEN file_available=0 AND instr(error, ?) = 1 THEN 1 ELSE 0 END),0) AS changedFiles,
    COALESCE(SUM(CASE WHEN file_available=1 AND sha256='' THEN 1 ELSE 0 END),0) AS filesWithoutSourceDigest,
    COALESCE(SUM(CASE WHEN file_available=1 THEN size ELSE 0 END),0) AS bytes FROM peer_transfers`).get(changedLegacyFile)
  return { ...messages, ...files }
}

function cursor(value?: string): Cursor {
  if (value === undefined) return [Number.MAX_SAFE_INTEGER, 4, Number.MAX_SAFE_INTEGER]
  try {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw new Error()
    const input = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!Array.isArray(input) || input.length !== 3 || !Number.isFinite(input[0]) ||
      input[0] < 0 || input[0] > 8.64e15 || !Number.isSafeInteger(input[1]) || input[1] < 1 || input[1] > 3 ||
      !Number.isSafeInteger(input[2]) || input[2] < 1) throw new Error()
    return input as Cursor
  } catch { throw new ServiceError(400, '消息历史分页位置无效') }
}

function message(row: Row, desktop: boolean): PeerHistoryMessage {
  const saved = !!row.file_available && (row.status === 'received' || row.status === 'sent')
  return { id: row.id, key: row.source + ':' + row.seq, direction: row.direction,
    kind: row.source === 2 ? 'file' : 'text', status: row.status, text: row.text, createdAt: row.created, readAt: row.read_at,
    error: row.error || undefined, file: row.file_name === null ? undefined : {
      name: row.file_name, size: row.file_size!, download: saved ? row.id : undefined,
      localPath: saved ? (row.inbox_name ? join(row.inbox_dir, row.inbox_name) : row.local_path || undefined) : undefined,
      canReveal: saved && desktop || undefined,
      retryFetch: row.status === 'receiving' && row.chat_transfer === 'fetch' && row.inbox_slot ? row.chat_path : undefined,
      done: row.status === 'receiving' || row.status === 'sending' ? row.done : undefined,
      canRetry: row.chat_transfer === 'upload' && row.file_available === 1 &&
        (row.status === 'unconfirmed' || row.status === 'sending') ? true : undefined,
      canCancel: row.chat_transfer === 'upload' && row.file_available === 0 && row.status === 'sending' ? true : undefined,
    } }
}

export class PeerMessages {
  private readonly db: DatabaseSync
  private readonly inFlight = new Map<string, Promise<Receipt>>()

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of ['peer_inbox', 'peer_transfers']) {
        const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name))
        for (const field of ['read_at INTEGER', 'peer_key TEXT', 'peer_name TEXT']) {
          if (!columns.has(field.split(' ', 1)[0]!)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${field}`)
        }
        db.exec(`CREATE INDEX IF NOT EXISTS ${table}_peer_history ON ${table}(COALESCE(peer_key,sender_id),created,seq)`)
        if (table === 'peer_transfers' && !columns.has('error')) db.exec("ALTER TABLE peer_transfers ADD COLUMN error TEXT NOT NULL DEFAULT ''")
      }
      db.exec(`CREATE TABLE IF NOT EXISTS peer_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, peer_key TEXT NOT NULL, peer_name TEXT NOT NULL,
        text TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
        UNIQUE(peer_key,id)
      );
      CREATE INDEX IF NOT EXISTS peer_outbox_history ON peer_outbox(peer_key,created,seq);
      COMMIT`)
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  list(directory: DirectoryPeer[], legacyThreads: readonly Pick<PeerConversation, 'key' | 'name'>[] = []): PeerConversation[] {
    const rows = this.db.prepare(`SELECT peer_key AS key, MAX(peer_name) AS name, MAX(created) AS lastAt,
      SUM(CASE WHEN direction='in' AND status='received' AND read_at IS NULL THEN 1 ELSE 0 END) AS unread
      FROM (${timeline()}) GROUP BY peer_key`).all() as unknown as PeerConversation[]
    const threads = new Map(rows.map(row => [row.key, { ...row, name: row.name || row.key }]))
    for (const { key, name } of legacyThreads) {
      const thread = threads.get(key)
      threads.set(key, { key, name, lastAt: thread?.lastAt ?? null, unread: thread?.unread ?? 0 })
    }
    for (const peer of directory) {
      const key = peer.nodeId || peer.id
      const thread = threads.get(key)
      if (thread?.peerId) continue
      threads.set(key, { key, name: peer.name || thread?.name || key, peerId: peer.id,
        lastAt: thread?.lastAt ?? null, unread: thread?.unread ?? 0 })
    }
    return [...threads.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.name.localeCompare(b.name))
  }

  page(key: string, before?: string, desktop = false): PeerHistoryPage {
    if (!peerNodeId.test(key)) throw new ServiceError(400, '节点会话 ID 无效')
    const limit = 40
    const rows = this.db.prepare(`SELECT * FROM (${timeline()}) WHERE peer_key=? AND (created,source,seq)<(?,?,?)
      ORDER BY created DESC,source DESC,seq DESC LIMIT ?`).all(key, ...cursor(before), limit + 1) as Row[]
    const end = rows[limit - 1]
    return { items: rows.slice(0, limit).reverse().map(row => message(row, desktop)),
      nextBefore: rows.length > limit && end ? Buffer.from(JSON.stringify([end.created, end.source, end.seq])).toString('base64url') : null }
  }

  markRead(key: string) {
    if (!peerNodeId.test(key)) throw new ServiceError(400, '节点会话 ID 无效')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const now = Date.now()
      this.db.prepare('UPDATE peer_inbox SET read_at=? WHERE COALESCE(peer_key,sender_id)=? AND read_at IS NULL').run(now, key)
      this.db.prepare("UPDATE peer_transfers SET read_at=? WHERE COALESCE(peer_key,sender_id)=? AND direction='in' AND status='received' AND read_at IS NULL")
        .run(now, key)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return { ok: true }
  }

  importRecord(row: ImportedPeerMessage) {
    if (row.kind === 'file') {
      this.db.prepare(`INSERT INTO peer_transfers (id,sender_id,sender_name,name,text,size,sha256,status,done,created,
        direction,file_available,read_at,peer_key,peer_name,error) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`)
        .run(row.id, row.senderId, row.senderName, row.fileName, row.text, row.size, row.sha256, row.status, row.done,
          row.created, row.direction, row.readAt, row.peerKey, row.peerName, row.error)
    } else if (row.direction === 'in') {
      this.db.prepare('INSERT INTO peer_inbox (id,sender_id,sender_name,text,created,read_at,peer_key,peer_name) VALUES (?,?,?,?,?,?,?,?)')
        .run(row.id, row.senderId, row.senderName, row.text, row.created, row.readAt, row.peerKey, row.peerName)
    } else {
      this.db.prepare('INSERT INTO peer_outbox (id,peer_key,peer_name,text,created,status,error) VALUES (?,?,?,?,?,?,?)')
        .run(row.id, row.peerKey, row.peerName, row.text, row.created, row.status, row.error)
    }
  }

  importFileChunk(id: string, offset: number, bytes: Uint8Array) {
    this.db.prepare('INSERT INTO peer_transfer_chunks (transfer,offset,data) VALUES (?,?,?)').run(id, offset, bytes)
  }

  discardImportedFileChunks(id: string) {
    this.db.prepare('DELETE FROM peer_transfer_chunks WHERE transfer=?').run(id)
  }

  finishImportedFile(id: string, available: boolean, changed: boolean, localPath = '') {
    if (available) this.db.prepare('UPDATE peer_transfers SET file_available=1,done=size,local_path=? WHERE id=?').run(localPath, id)
    else if (changed) this.db.prepare("UPDATE peer_transfers SET error=? || CASE WHEN error='' THEN '' ELSE '；' || error END WHERE id=?")
      .run(changedLegacyFile, id)
    else this.db.prepare("UPDATE peer_transfers SET error=CASE WHEN error='' THEN '旧版文件已不存在' ELSE error END WHERE id=?").run(id)
  }

  send(peer: string, name: string, id: string, text: string, deliver: () => Promise<Receipt>) {
    this.db.prepare(`INSERT INTO peer_outbox (id,peer_key,peer_name,text,created,status)
      VALUES (?,?,?,?,?,'unconfirmed') ON CONFLICT(peer_key,id) DO NOTHING`).run(id, peer, name, text, Date.now())
    const stored = this.db.prepare('SELECT seq,text,status FROM peer_outbox WHERE peer_key=? AND id=?').get(peer, id)!
    if (stored.text !== text) throw new ServiceError(409, '同一消息 ID 的内容已变更')
    if (stored.status === 'sent') return Promise.resolve({ id, destination: peer, status: 'received' })
    const key = peer + ':' + id
    const active = this.inFlight.get(key)
    if (active) return active
    const result = deliver().then(receipt => {
      this.db.prepare("UPDATE peer_outbox SET status='sent',error='' WHERE seq=?").run(stored.seq!)
      return receipt
    }, error => {
      this.db.prepare("UPDATE peer_outbox SET error=? WHERE seq=? AND status='unconfirmed'")
        .run(error instanceof Error ? error.message : '节点消息送达待核对', stored.seq!)
      throw error
    }).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, result)
    return result
  }
}
