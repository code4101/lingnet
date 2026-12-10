import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { peerUploadChunkBytes } from '../src/peer-messages.ts'
import { peerFile, transferChunkBytes, transferId } from './peer-file.ts'
import { publishReceipt, receiptFilename, receiveDirectory, receiveDirectoryPath, removeReceiptStage, stageReceipt } from './peer-inbox-files.ts'
import type { PeerMessageNotification } from './peer-notifications.ts'
import { ServiceError } from './repository.ts'

type TransferRow = { seq: number; id: string; sender_id: string; sender_name: string; name: string; text: string;
  size: number; sha256: string; status: 'receiving' | 'received' | 'sending' | 'sent' | 'unconfirmed' | 'cancelled' | 'failed';
  done: number; created: number; direction: 'in' | 'out'; file_available: number; peer_key: string | null;
  chat_transfer: string; chat_path: string; inbox_dir: string; inbox_slot: string; inbox_name: string; local_path: string }

type ChatFile = { id: string; name: string; size: number; text: string }

export class PeerTransfers {
  private readonly db: DatabaseSync
  private readonly nodeId: string
  private readonly inboxDirectory: () => string
  private readonly notify?: PeerMessageNotification
  private readonly completing = new Map<string, Promise<ReturnType<PeerTransfers['public']>>>()

  constructor(db: DatabaseSync, nodeId: string, inboxDirectory: () => string = () => '', notify?: PeerMessageNotification) {
    this.db = db
    this.nodeId = nodeId
    this.inboxDirectory = inboxDirectory
    this.notify = notify
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
      CREATE TABLE IF NOT EXISTS peer_transfers (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL,
        name TEXT NOT NULL, text TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, status TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peer_transfer_chunks (
        transfer TEXT NOT NULL REFERENCES peer_transfers(id) ON DELETE CASCADE, offset INTEGER NOT NULL,
        data BLOB NOT NULL, PRIMARY KEY(transfer,offset)
      ) WITHOUT ROWID;
      `)
      const columns = db.prepare('PRAGMA table_info(peer_transfers)').all()
      if (!columns.some(column => column.name === 'direction')) db.exec("ALTER TABLE peer_transfers ADD COLUMN direction TEXT NOT NULL DEFAULT 'in'")
      if (!columns.some(column => column.name === 'file_available')) db.exec('ALTER TABLE peer_transfers ADD COLUMN file_available INTEGER NOT NULL DEFAULT 1')
      if (!columns.some(column => column.name === 'chat_transfer')) db.exec("ALTER TABLE peer_transfers ADD COLUMN chat_transfer TEXT NOT NULL DEFAULT ''")
      if (!columns.some(column => column.name === 'chat_path')) db.exec("ALTER TABLE peer_transfers ADD COLUMN chat_path TEXT NOT NULL DEFAULT ''")
      for (const name of ['inbox_dir', 'inbox_slot', 'inbox_name', 'local_path']) {
        if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE peer_transfers ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  offer(payload: unknown) {
    let file: ReturnType<typeof peerFile>
    try { file = peerFile(payload, this.nodeId) }
    catch (error) { throw new ServiceError(400, error instanceof Error ? error.message : '节点文件元数据无效') }
    const { id, sender, name, text, size, sha256 } = file
    this.db.prepare(`INSERT INTO peer_transfers (id,sender_id,sender_name,name,text,size,sha256,status,created)
      VALUES (?,?,?,?,?,?,?,'receiving',?) ON CONFLICT(id) DO NOTHING`)
      .run(id, sender.id, sender.display_name, name, text, size, sha256, Date.now())
    const row = this.networkTransfer(id)
    if (row.sender_id !== sender.id || row.sender_name !== sender.display_name || row.name !== name ||
      row.text !== text || row.size !== size || row.sha256 !== sha256) throw new ServiceError(409, '同一传输 ID 的元数据已变更')
    if (row.status !== 'received') this.receiving(row)
    return this.public(row)
  }

  chunk(id: string, offset: number, data: Buffer) {
    return this.appendChunk(id, offset, data, () => this.networkTransfer(id), 'receiving')
  }

  private appendChunk(id: string, offset: number, data: Buffer, lookup: () => TransferRow, state: 'receiving' | 'sending') {
    if (data.length > transferChunkBytes) throw new ServiceError(413, '文件块过大')
    if (!Number.isSafeInteger(offset) || offset < 0 || !data.length) throw new ServiceError(400, '文件块无效')
    return this.atomic(() => {
      const row = lookup()
      if (data.length > row.size - offset) throw new ServiceError(400, '文件块超出范围')
      if (row.status === 'received' && row.file_available) {
        this.checkReceivedChunk(id, offset, data)
        return { ok: true }
      }
      const existing = this.chunkAt(id, offset)
      if (existing) {
        if (Buffer.compare(existing, data) !== 0) throw new ServiceError(409, '相同位置的文件块已变更')
        return { ok: true }
      }
      if (row.status !== state) throw new ServiceError(409, '传输已结束')
      const previous = this.db.prepare('SELECT offset+length(data) AS end FROM peer_transfer_chunks WHERE transfer=? AND offset<? ORDER BY offset DESC LIMIT 1')
        .get(id, offset)
      const next = this.db.prepare('SELECT 1 FROM peer_transfer_chunks WHERE transfer=? AND offset>? AND offset<?').get(id, offset, offset + data.length)
      if ((previous && Number(previous.end) > offset) || next) throw new ServiceError(409, '文件块范围重叠')
      this.db.prepare('INSERT INTO peer_transfer_chunks VALUES (?,?,?)').run(id, offset, data)
      this.db.prepare('UPDATE peer_transfers SET done=done+? WHERE id=?').run(data.length, id)
      return { ok: true }
    })
  }

  beginChatUpload(peer: string, peerName: string, input: unknown, senderName: string) {
    let file
    try {
      const data = input as ChatFile
      file = peerFile({ id: data?.id, name: data?.name, size: data?.size, text: data?.text,
        sender: { id: this.nodeId, display_name: senderName } }, peer)
    } catch (error) { throw new ServiceError(400, error instanceof Error ? error.message : '文件信息无效') }
    const { id, name, size, text } = file
    this.db.prepare(`INSERT INTO peer_transfers (id,sender_id,sender_name,name,text,size,sha256,status,created,direction,
      file_available,peer_key,peer_name,chat_transfer) VALUES (?,?,?,?,?,?,'','sending',?,'out',0,?,?,'upload') ON CONFLICT(id) DO NOTHING`)
      .run(id, this.nodeId, senderName, name, text, size, Date.now(), peer, peerName)
    const row = this.chatUpload(peer, id)
    if (row.name !== name || row.size !== size || row.text !== text) throw new ServiceError(409, '同一传输 ID 的文件信息已变更')
    if (row.status === 'cancelled') throw new ServiceError(409, '文件发送已取消')
    return { id, status: row.status }
  }

  chatUploadChunk(peer: string, id: string, offset: number, data: Buffer) {
    const row = this.chatUpload(peer, id)
    if (!Number.isSafeInteger(offset) || offset < 0 || !data.length ||
        data.length !== Math.min(peerUploadChunkBytes, row.size - offset) || offset % peerUploadChunkBytes) {
      throw new ServiceError(400, '聊天文件块范围无效')
    }
    if (row.file_available) {
      this.checkReceivedChunk(id, offset, data)
      return { ok: true }
    }
    return this.appendChunk(id, offset, data, () => this.chatUpload(peer, id), 'sending')
  }

  async chatUploadContents(peer: string, id: string) {
    let row = this.chatUpload(peer, id)
    if (!['sending', 'unconfirmed', 'sent'].includes(row.status) || row.done !== row.size) {
      throw new ServiceError(409, '本机文件尚未上传完毕')
    }
    if (!row.file_available) {
      const hash = createHash('sha256')
      for (const chunk of this.chunks(row)) {
        hash.update(chunk)
        await setImmediate()
      }
      const fixed = this.db.prepare("UPDATE peer_transfers SET sha256=?,file_available=1 WHERE id=? AND status='sending' AND file_available=0")
        .run(hash.digest('hex'), id)
      if (!fixed.changes) throw new ServiceError(409, '文件发送已取消或发生变化')
      row = this.chatUpload(peer, id)
    }
    return { ...row, chunks: () => this.chunks(row) }
  }

  recordChatSource(peer: string, id: string, source: string) {
    const row = this.chatUpload(peer, id)
    if (row.local_path && row.local_path !== source) throw new ServiceError(409, '传输 ID 已用于其他文件')
    this.db.prepare("UPDATE peer_transfers SET local_path=? WHERE id=? AND local_path='' AND status='sending'").run(source, id)
  }

  settleChatUpload(peer: string, id: string, error?: string) {
    this.chatUpload(peer, id)
    this.db.prepare("UPDATE peer_transfers SET status=?,error=? WHERE id=? AND status IN ('sending','unconfirmed') AND file_available=1")
      .run(error ? 'unconfirmed' : 'sent', error ?? '', id)
  }

  cancelChatUpload(peer: string, id: string) {
    return this.atomic(() => {
      const row = this.chatUpload(peer, id)
      if (row.status === 'cancelled') return { ok: true }
      if (row.status !== 'sending' || row.file_available) throw new ServiceError(409, '文件已交给对端，请核对送达状态')
      this.discard(id, 'cancelled')
      return { ok: true }
    })
  }

  private chatUpload(peer: string, id: string) {
    const row = this.required(id)
    if (row.direction !== 'out' || row.peer_key !== peer || row.chat_transfer !== 'upload') {
      throw new ServiceError(404, '聊天文件传输不存在')
    }
    return row
  }

  chatFetch(peer: string, id: string, path: string) {
    if (!transferId.test(id)) throw new ServiceError(400, '传输 ID 无效')
    const row = this.db.prepare('SELECT * FROM peer_transfers WHERE id=?').get(id) as TransferRow | undefined
    if (row && (row.chat_transfer !== 'fetch' || row.peer_key !== peer || row.chat_path !== path)) {
      throw new ServiceError(409, '传输 ID 已用于其他文件')
    }
    return row
  }

  beginChatFetch(peer: string, name: string, id: string, path: string, file: { name: string; size: number; sha256: string }) {
    this.db.prepare(`INSERT INTO peer_transfers (id,sender_id,sender_name,name,text,size,sha256,status,created,direction,
      file_available,peer_key,peer_name,chat_transfer,chat_path)
      VALUES (?,?,?,?,'',?,?,'receiving',?,'in',0,?,?,'fetch',?) ON CONFLICT(id) DO NOTHING`)
      .run(id, peer, name, file.name, file.size, file.sha256, Date.now(), peer, name, path)
    const row = this.chatFetch(peer, id, path)!
    if (row.status !== 'receiving' || row.name !== file.name || row.size !== file.size || row.sha256 !== file.sha256) {
      throw new ServiceError(409, '对端文件或取回状态已变化')
    }
  }

  chatFetchChunk(peer: string, id: string, path: string, offset: number, data: Buffer) {
    return this.appendChunk(id, offset, data, () => this.chatFetch(peer, id, path)!, 'receiving')
  }

  async acceptChatFetch(peer: string, id: string, path: string) {
    const row = this.chatFetch(peer, id, path)
    if (!row || row.done !== row.size) throw new ServiceError(409, '对端文件尚未取回完整')
    return (await this.acceptReceived(row)).row
  }

  failChatFetch(peer: string, id: string, path: string, state: 'failed' | 'cancelled', error = '') {
    const discarded = this.atomic(() => {
      const row = this.chatFetch(peer, id, path)
      if (!row || row.status !== 'receiving') return
      if (row.inbox_name) throw new ServiceError(409, '文件正在确认接收')
      this.discard(id, state)
      this.db.prepare('UPDATE peer_transfers SET error=? WHERE id=?').run(error, id)
      return row
    })
    if (discarded) removeReceiptStage(discarded.inbox_dir, discarded.inbox_slot)
  }

  complete(id: string) {
    const active = this.completing.get(id)
    if (active) return active
    const pending = this.finishNetworkTransfer(id).finally(() => this.completing.delete(id))
    this.completing.set(id, pending)
    return pending
  }

  private async finishNetworkTransfer(id: string) {
    const row = this.networkTransfer(id)
    if (row.status === 'received') return this.public(row)
    this.receiving(row)
    if (row.done !== row.size) throw new ServiceError(409, '文件块尚未收齐')
    const hash = createHash('sha256')
    let offset = 0
    while (offset < row.size) {
      const data = this.chunkAt(id, offset)
      if (!data) {
        this.receiving(this.required(id))
        throw new Error('收到的文件块与传输记录不一致')
      }
      hash.update(data)
      offset += data.length
      await setImmediate()
    }
    const digest = hash.digest('hex')
    if (row.sha256 && row.sha256 !== digest) {
      this.atomic(() => { this.receiving(this.required(id)); this.discard(id, 'failed') })
      throw new ServiceError(409, '校验失败：收到的内容与发送方不一致')
    }
    const receipt = await this.acceptReceived(row)
    if (receipt.newlyReceived) this.notify?.(row.sender_id, row.sender_name, '发来文件：' + row.name)
    return this.public(receipt.row)
  }

  private async acceptReceived(row: TransferRow) {
    const id = row.id
    const accept = () => this.db.prepare("UPDATE peer_transfers SET status='received',file_available=1 WHERE id=?").run(id)
    const setting = row.inbox_dir || this.inboxDirectory()
    if (!setting) return this.atomic(() => {
      const current = this.required(id)
      if (current.status === 'received') return { row: current, newlyReceived: false }
      this.receiving(current)
      accept()
      return { row: this.required(id), newlyReceived: true }
    })
    let reserved = row
    try {
      if (!reserved.inbox_dir) {
        const directory = receiveDirectoryPath(setting)
        reserved = this.atomic(() => {
          const current = this.required(id)
          if (current.status === 'received') return current
          this.receiving(current)
          if (!current.inbox_dir) this.db.prepare('UPDATE peer_transfers SET inbox_dir=?,inbox_slot=? WHERE id=?')
            .run(directory, randomUUID(), id)
          return this.required(id)
        })
      }
      if (reserved.status === 'received') return { row: reserved, newlyReceived: false }
      try { receiveDirectory(reserved.inbox_dir, true) } catch { throw new ServiceError(503, '本机收件目录暂不可用，请检查目录后重试') }
      await stageReceipt(reserved.inbox_dir, reserved.inbox_slot, row.size, this.chunks(row))
      for (let attempt = 0; attempt < 10000; attempt++) {
        const name = this.atomic(() => {
          const current = this.required(id)
          if (current.status === 'received') return undefined
          this.receiving(current)
          if (current.inbox_name) return current.inbox_name
          const name = receiptFilename(row.name, attempt)
          this.db.prepare('UPDATE peer_transfers SET inbox_name=? WHERE id=?').run(name, id)
          return name
        })
        if (name === undefined) return { row: this.required(id), newlyReceived: false }
        const complete = this.atomic(() => {
          const current = this.required(id)
          if (current.status === 'received') return 'existing'
          this.receiving(current)
          if (current.inbox_name !== name) return 'retry'
          if (!publishReceipt(reserved.inbox_dir, reserved.inbox_slot, name)) {
            this.db.prepare("UPDATE peer_transfers SET inbox_name='' WHERE id=?").run(id)
            return 'retry'
          }
          accept()
          return 'received'
        })
        if (complete !== 'retry') return { row: this.required(id), newlyReceived: complete === 'received' }
      }
      throw new Error('收件目录存在过多同名文件')
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError(503, '本机收件目录暂无法保存文件，请检查目录后重试')
    } finally {
      const current = this.required(id)
      if (current.status !== 'receiving') removeReceiptStage(current.inbox_dir, current.inbox_slot)
    }
  }

  abort(id: string) {
    const row = this.atomic(() => {
      const row = this.networkTransfer(id)
      if (row.status === 'receiving' && !row.inbox_name) this.discard(id, 'cancelled')
      else if (row.status !== 'cancelled') throw new ServiceError(409, '传输已结束')
      return row
    })
    removeReceiptStage(row.inbox_dir, row.inbox_slot)
    return { ok: true }
  }

  page(before?: number) {
    const rows = (before === undefined
      ? this.db.prepare("SELECT * FROM peer_transfers WHERE direction='in' ORDER BY seq DESC LIMIT 101").all()
      : this.db.prepare("SELECT * FROM peer_transfers WHERE direction='in' AND seq<? ORDER BY seq DESC LIMIT 101").all(before)) as TransferRow[]
    return { items: rows.slice(0, 100).map(row => this.public(row)), nextBefore: rows.length > 100 ? rows[99]!.seq : null }
  }

  download(id: string, incoming = false) {
    const row = this.required(id, incoming)
    if (!row.file_available || (row.status !== 'received' && row.status !== 'sent')) throw new ServiceError(404, '文件尚不可下载')
    return { name: row.name, size: row.size, chunks: this.chunks(row),
      location: row.inbox_name ? join(row.inbox_dir, row.inbox_name) : row.local_path || undefined }
  }

  private *chunks(row: TransferRow) {
    for (let offset = 0; offset < row.size;) {
      const data = this.chunkAt(row.id, offset)
      if (!data) throw new Error('收到的文件块与传输记录不一致')
      offset += data.length
      yield data
    }
  }

  private chunkAt(id: string, offset: number) {
    return this.db.prepare('SELECT data FROM peer_transfer_chunks WHERE transfer=? AND offset=?').get(id, offset)?.data as Uint8Array | undefined
  }

  private checkReceivedChunk(id: string, offset: number, data: Buffer) {
    const at = this.db.prepare('SELECT offset,data FROM peer_transfer_chunks WHERE transfer=? AND offset<=? ORDER BY offset DESC LIMIT 1')
    for (let checked = 0; checked < data.length;) {
      const position = offset + checked
      const row = at.get(id, position) as { offset: number; data: Uint8Array } | undefined
      if (!row) throw new Error('文件块与收件记录不一致')
      const start = position - row.offset
      const count = Math.min(row.data.length - start, data.length - checked)
      if (count <= 0) throw new Error('文件块与收件记录不一致')
      if (Buffer.compare(row.data.subarray(start, start + count), data.subarray(checked, checked + count)) !== 0) {
        throw new ServiceError(409, '相同位置的文件块已变更')
      }
      checked += count
    }
  }

  private discard(id: string, status: 'cancelled' | 'failed') {
    this.db.prepare('DELETE FROM peer_transfer_chunks WHERE transfer=?').run(id)
    this.db.prepare('UPDATE peer_transfers SET status=?,done=0 WHERE id=?').run(status, id)
  }

  private required(id: string, incoming = false) {
    if (!transferId.test(id)) throw new ServiceError(400, '传输 ID 无效')
    const row = this.db.prepare('SELECT * FROM peer_transfers WHERE id=?').get(id) as TransferRow | undefined
    if (!row || (incoming && row.direction !== 'in')) throw new ServiceError(404, '传输不存在')
    return row
  }

  private networkTransfer(id: string) {
    const row = this.required(id, true)
    if (row.chat_transfer) throw new ServiceError(404, '传输不存在')
    return row
  }

  private receiving(row: TransferRow) {
    if (row.status !== 'receiving') throw new ServiceError(409, '传输已结束')
  }

  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private public(row: TransferRow) {
    return { id: row.id, sender: { kind: 'device', id: row.sender_id, display_name: row.sender_name },
      direction: 'in', kind: 'file', status: row.status, text: row.text, created_at: row.created / 1000,
      file_name: row.name, file_size: row.size, sha256: row.sha256, done_bytes: row.done }
  }
}
