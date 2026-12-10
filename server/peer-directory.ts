import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdtempDisposableSync, openSync } from 'node:fs'
import { mkdir, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DirectoryPeer, PeerStatus, PeerTaskSession, PeerTaskTurn, PeerTrashItem } from '../src/peer-directory.ts'
import { connectionFields } from '../src/peer-directory.ts'
import { peerUploadChunkBytes } from '../src/peer-messages.ts'
import { inspectPeer, listPeerTrash, peerConfiguredRuntime, peerEndpoint, peerFileContents, PeerTransportError, restorePeerPath, sendPeerFileContents, sendPeerText,
  testPeerSpeed, trashPeerPath } from './peer-client.ts'
import { peerNodeId, type PeerIdentity } from './peer-identity.ts'
import { PeerDevice } from './peer-device.ts'
import type { PeerMessages } from './peer-messages.ts'
import type { PeerTransfers } from './peer-transfers.ts'
import { transferId } from './peer-file.ts'
import { connectPeerTasks, peerTaskStatus } from './peer-task-client.ts'
import { ServiceError } from './repository.ts'
import type { LocalDocuments } from './session-documents.ts'

type PeerRow = { id: string; name: string; url: string; token: string; notes: string; node_id: string;
  status: PeerStatus; configured_runtime: string; capabilities: string; checked_at: number | null; error: string; revision: number }
type TaskClient = Awaited<ReturnType<typeof connectPeerTasks>>
type FileFetch = Awaited<ReturnType<typeof peerFileContents>>['proof'] & { id: string }
type FileDelivery = ReturnType<typeof sendPeerFileContents>
export const peerDirectoryFile = 'node-peers.sqlite'

export function installPeerRoster(root: string, seed: string) {
  const destination = join(root, peerDirectoryFile)
  if (existsSync(destination)) return
  if (!lstatSync(seed).isFile()) throw new Error('配对通讯录种子必须是普通文件')
  using scratch = mkdtempDisposableSync(join(root, '.peer-roster-'))
  const candidate = join(scratch.path, peerDirectoryFile)
  copyFileSync(seed, candidate, constants.COPYFILE_EXCL)
  chmodSync(candidate, 0o600)
  // The immutable seed remains intact when the running node writes its roster.
  linkSync(candidate, destination)
}

function privateDatabase(file: string) {
  if (file !== ':memory:') {
    try { closeSync(openSync(file, 'wx', 0o600)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const info = lstatSync(file)
    if (!info.isFile()) throw new Error('节点通讯录要求普通本机文件')
    if (process.platform !== 'win32' && (info.mode & 0o077)) chmodSync(file, 0o600)
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS peers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE, token TEXT NOT NULL,
        notes TEXT NOT NULL, node_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unknown',
        configured_runtime TEXT NOT NULL DEFAULT '', capabilities TEXT NOT NULL DEFAULT '[]',
        checked_at INTEGER, error TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0
      )`)
    if (!db.prepare('PRAGMA table_info(peers)').all().some(column => column.name === 'configured_runtime')) {
      db.exec("ALTER TABLE peers ADD COLUMN configured_runtime TEXT NOT NULL DEFAULT ''")
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

export function directoryUrl(value: unknown) {
  if (typeof value !== 'string') throw new ServiceError(400, '需要节点协议地址')
  try { return new URL('./', peerEndpoint(value.trim())).href.replace(/\/$/, '') }
  catch { throw new ServiceError(400, '请输入节点协议地址，非回环节点须使用 HTTPS') }
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new ServiceError(400, '节点名称或备注无效')
  return value.trim()
}

function credential(value: unknown) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value.trim())) throw new ServiceError(400, '需要有效的节点令牌')
  return value.trim()
}

function input(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError(400, '节点配置无效')
  return value as Record<string, unknown>
}

function legacyConfiguredRuntime(row: Record<string, unknown>) {
  if (typeof row.checked_at !== 'number' || !Number.isFinite(row.checked_at) || row.checked_at <= 0 ||
    !row.manifest || typeof row.manifest !== 'object') return ''
  return peerConfiguredRuntime((row.manifest as Record<string, unknown>).configured_provider)
}

function pairing(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return input(value)
  const trimmed = value.trim()
  if (trimmed.startsWith('{')) {
    try { return input(JSON.parse(trimmed)) } catch { throw new ServiceError(400, '节点配置 JSON 无效') }
  }
  const connection = connectionFields(trimmed)
  if (connection.token === undefined) throw new ServiceError(400, '连接串格式应为 地址#令牌')
  return connection
}

function publicPeer(row: PeerRow): DirectoryPeer {
  return { id: row.id, name: row.name, url: row.url, notes: row.notes, nodeId: row.node_id,
    status: row.status, configuredRuntime: row.configured_runtime, capabilities: JSON.parse(row.capabilities),
    checkedAt: row.checked_at, error: row.error }
}

const taskText = (value: unknown) => typeof value === 'string' ? value : ''

export function taskSession(row: Record<string, unknown> & { id: string }): PeerTaskSession {
  return { id: row.id, title: taskText(row.title) || row.id, status: peerTaskStatus(row.status) ? row.status : 'unknown',
    ...(row.archive_only === true ? { archived: true } : {}) }
}

export function taskTurn(row: Awaited<ReturnType<TaskClient['status']>>): PeerTaskTurn {
  const report = row.result_report && typeof row.result_report === 'object' ? row.result_report as Record<string, unknown> : undefined
  return { id: row.id, sessionId: row.session_id, instruction: taskText(row.instruction), status: row.status,
    stage: taskText(row.stage_label), reply: taskText(report?.final_message) || taskText(report?.summary),
    error: taskText(row.error_message), runtime: taskText(row.runtime), model: taskText(row.model) }
}

export class PeerDirectory {
  private readonly db: DatabaseSync
  private readonly local: string
  private readonly activeSpeedTests = new Set<string>()
  private readonly activeUploads = new Map<string, FileDelivery>()
  private readonly activePathUploads = new Map<string, { peer: string; path: string; done: FileDelivery }>()
  private readonly activeFetches = new Map<string, { peer: string; path: string; stop: AbortController; done: Promise<FileFetch> }>()

  constructor(file: string, local: string) {
    this.db = privateDatabase(file)
    this.local = local
  }

  close() { this.db.close() }

  device(node: PeerIdentity, settings: NodeJS.ProcessEnv) { return new PeerDevice(this.db, node, settings) }

  async waitFileTransfers() {
    await Promise.allSettled([...this.activeUploads.values(), ...[...this.activePathUploads.values(), ...this.activeFetches.values()].map(job => job.done)])
  }

  sendChatPath(id: string, transfer: string, request: unknown, sender: string, files: PeerTransfers, local: LocalDocuments) {
    const path = text(input(request).path, 4096)
    if (!transferId.test(transfer)) throw new ServiceError(400, '传输 ID 无效')
    const running = this.activePathUploads.get(transfer)
    if (running) {
      if (running.peer !== id || running.path !== path) throw new ServiceError(409, '传输 ID 已用于其他文件')
      return running.done
    }
    const done = this.uploadLocalPath(transfer, path, this.chatUpload(id, sender, files), local)
      .finally(() => this.activePathUploads.delete(transfer))
    this.activePathUploads.set(transfer, { peer: id, path, done })
    return done
  }

  private async uploadLocalPath(transfer: string, path: string, upload: ReturnType<PeerDirectory['chatUpload']>, local: LocalDocuments) {
    const source = await local.peerSource(path)
    try {
      upload.offer({ id: transfer, name: source.name, size: source.size })
      upload.setSource(transfer, source.sourcePath)
      const original = await source.handle.stat({ bigint: true })
      try {
        for (let offset = 0; offset < source.size; offset += peerUploadChunkBytes) {
          const length = Math.min(peerUploadChunkBytes, source.size - offset)
          const chunk = Buffer.allocUnsafe(length)
          for (let count = 0; count < length;) {
            const result = await source.handle.read(chunk, count, length - count, offset + count)
            if (!result.bytesRead) throw new ServiceError(409, '本机文件在读取时发生变化')
            count += result.bytesRead
          }
          upload.chunk(transfer, offset, chunk)
        }
        const current = await source.handle.stat({ bigint: true })
        if (original.size !== current.size || original.mtimeNs !== current.mtimeNs || original.ctimeNs !== current.ctimeNs) {
          throw new ServiceError(409, '本机文件在读取时发生变化')
        }
      } catch (error) {
        try { upload.cancel(transfer) } catch { /* A verified or sent copy remains available. */ }
        throw error
      }
      return await upload.complete(transfer)
    } finally { await source.handle.close() }
  }

  list() {
    return (this.db.prepare('SELECT * FROM peers ORDER BY rowid').all() as PeerRow[]).map(publicPeer)
  }

  pairedName(nodeId: string) {
    return this.db.prepare('SELECT name FROM peers WHERE node_id=? OR id=? ORDER BY rowid LIMIT 1').get(nodeId, nodeId)?.name as string | undefined
  }

  stageLegacyRoster(value: unknown) {
    if (!Array.isArray(value)) throw new ServiceError(400, '旧节点通讯录须是数组')
    const ids = new Set<string>(), urls = new Set<string>()
    const peers = value.map(entry => {
      const row = input(entry)
      const { id } = row
      const nodeId = row.node_id ?? ''
      if (typeof id !== 'string' || !peerNodeId.test(id) || typeof nodeId !== 'string' ||
        (nodeId && !peerNodeId.test(nodeId)) || nodeId === this.local) throw new ServiceError(400, '旧节点 ID 无效或包含本机')
      const url = directoryUrl(row.url)
      if (ids.has(id) || urls.has(url)) throw new ServiceError(409, '旧节点通讯录存在重复 ID 或地址')
      ids.add(id)
      urls.add(url)
      return { id, nodeId, url, token: credential(row.token), name: text(row.name ?? '', 120), notes: text(row.notes ?? '', 1000),
        configuredRuntime: nodeId ? legacyConfiguredRuntime(row) : '' }
    })
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.db.prepare('SELECT 1 FROM peers LIMIT 1').get()) throw new ServiceError(409, '节点迁移要求空通讯录')
      const insert = this.db.prepare('INSERT INTO peers (id,url,token,name,notes,node_id,configured_runtime) VALUES (?,?,?,?,?,?,?)')
      for (const peer of peers) insert.run(peer.id, peer.url, peer.token, peer.name, peer.notes, peer.nodeId, peer.configuredRuntime)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return { peers: peers.length, withIdentity: peers.filter(peer => peer.nodeId).length }
  }

  backfillLegacyRuntimes(value: unknown) {
    if (!Array.isArray(value)) throw new ServiceError(400, '旧节点通讯录须是数组')
    const evidence = value.flatMap(entry => {
      const row = input(entry)
      const runtime = legacyConfiguredRuntime(row)
      if (!runtime) return []
      if (typeof row.id !== 'string' || !peerNodeId.test(row.id) || typeof row.node_id !== 'string' ||
        !peerNodeId.test(row.node_id) || row.node_id === this.local) throw new ServiceError(400, '旧节点身份无效')
      return [{ id: row.id, nodeId: row.node_id, url: directoryUrl(row.url), token: credential(row.token), runtime }]
    })
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // Retain historical display metadata only for the same, still-paired device.
      const update = this.db.prepare(`UPDATE peers SET configured_runtime=?
        WHERE id=? AND node_id=? AND url=? AND token=? AND configured_runtime='' AND status IN ('unknown','error')`)
      let restored = 0
      for (const { id, nodeId, url, token, runtime } of evidence) restored += Number(update.run(runtime, id, nodeId, url, token).changes)
      this.db.exec('COMMIT')
      return { observed: evidence.length, restored }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  add(value: unknown) {
    const data = input(value)
    const connection = data.connection ? pairing(data.connection) : data
    return this.insert(directoryUrl(connection.url), credential(connection.token),
      text(data.name ?? '', 120), text(data.notes ?? '', 1000), '')
  }

  import(value: unknown) {
    const data = pairing(value)
    const url = directoryUrl(data.url)
    const token = credential(data.token)
    const name = text(data.name ?? '', 120)
    const nodeId = data.node_id || ''
    if (typeof nodeId !== 'string' || (nodeId && !peerNodeId.test(nodeId))) throw new ServiceError(400, '节点 ID 无效')
    if (nodeId === this.local) throw new ServiceError(400, '这是本机配对配置')
    const byUrl = this.db.prepare('SELECT * FROM peers WHERE url=?').get(url) as PeerRow | undefined
    const byNode = nodeId
      ? this.db.prepare('SELECT * FROM peers WHERE node_id=? ORDER BY rowid LIMIT 1').get(nodeId) as PeerRow | undefined
      : undefined
    if (byUrl && ((byNode && byNode.id !== byUrl.id) || (nodeId && byUrl.node_id && byUrl.node_id !== nodeId))) {
      throw new ServiceError(409, '地址与已配对节点身份冲突')
    }
    const existing = byUrl || byNode
    if (!existing) return this.insert(url, token, name, '', nodeId)
    return this.save(existing, url, token, existing.name || name, existing.notes, existing.node_id || nodeId)
  }

  update(id: string, value: unknown) {
    const before = this.row(id)
    const data = input(value)
    return this.save(before, data.url == null ? before.url : directoryUrl(data.url),
      data.token == null ? before.token : credential(data.token),
      data.name == null ? before.name : text(data.name, 120),
      data.notes == null ? before.notes : text(data.notes, 1000), before.node_id)
  }

  remove(id: string) {
    if (!this.db.prepare('DELETE FROM peers WHERE id=?').run(id).changes) throw new ServiceError(404, '节点已移除')
    return { ok: true }
  }

  async check(id: string) {
    const claimed = this.db.prepare('UPDATE peers SET revision=revision+1 WHERE id=? RETURNING *').get(id) as PeerRow | undefined
    if (!claimed) throw new ServiceError(404, '节点已移除')
    let name = claimed.name
    let nodeId = claimed.node_id
    let status: PeerStatus = 'error'
    let configuredRuntime = ''
    let keepRuntime = 0
    let capabilities = '[]'
    let error = ''
    try {
      const peer = await inspectPeer(claimed.url, claimed.token, nodeId || undefined)
      if (peer.id === this.local) throw new Error('不能与本机配对')
      name ||= peer.name
      nodeId = peer.id
      status = peer.status
      configuredRuntime = peer.configuredRuntime
      capabilities = JSON.stringify(peer.capabilities)
    } catch (failure) {
      error = failure instanceof Error ? failure.message : '节点连通检查失败'
      if (failure instanceof PeerTransportError) keepRuntime = 1
    }
    this.db.prepare(`UPDATE peers SET name=?,node_id=?,status=?,
      configured_runtime=CASE WHEN ? THEN configured_runtime ELSE ? END,capabilities=?,error=?,checked_at=?
      WHERE id=? AND revision=?`).run(name, nodeId, status, keepRuntime, configuredRuntime, capabilities, error, Date.now(), id, claimed.revision)
    return publicPeer(this.row(id))
  }

  async sendText(id: string, request: unknown, senderName: string, history: PeerMessages) {
    const peer = this.row(id)
    if (!peer.node_id) throw new ServiceError(409, '请先检查节点身份')
    const { messageId, message } = input(request)
    if (typeof messageId !== 'string' || !peerNodeId.test(messageId) || typeof message !== 'string' ||
      !message.trim() || [...message].length > 20_000) throw new ServiceError(400, '节点消息无效')
    const normalized = message.trim()
    try {
      return await history.send(peer.node_id, peer.name || peer.node_id, messageId, normalized,
        () => sendPeerText(peer.url, peer.token, peer.node_id, messageId, this.local, senderName, normalized))
    } catch (error) {
      if (error instanceof ServiceError) throw error
      throw new ServiceError(502, error instanceof Error ? error.message : '节点消息送达待核对')
    }
  }

  async speedTest(id: string, signal: AbortSignal) {
    const peer = this.row(id)
    if (!peer.node_id) throw new ServiceError(409, '请先检查节点身份')
    if (this.activeSpeedTests.has(peer.node_id)) throw new ServiceError(409, '此节点正在测速')
    this.activeSpeedTests.add(peer.node_id)
    try { return await testPeerSpeed(peer.url, peer.token, peer.node_id, signal) }
    catch (error) { throw new ServiceError(502, error instanceof Error ? error.message : '节点测速未完成') }
    finally { this.activeSpeedTests.delete(peer.node_id) }
  }

  chatUpload(id: string, sender: string, files: PeerTransfers) {
    const peer = this.row(id)
    const key = peer.node_id
    if (!key) throw new ServiceError(409, '请先检查节点身份')
    return {
      offer: (input: unknown) => files.beginChatUpload(key, peer.name || key, input, sender),
      setSource: (transfer: string, source: string) => files.recordChatSource(key, transfer, source),
      chunk: (transfer: string, offset: number, data: Buffer) => files.chatUploadChunk(key, transfer, offset, data),
      complete: (transfer: string) => {
        const request = key + ':' + transfer
        const existing = this.activeUploads.get(request)
        if (existing) return existing
        const operation = files.chatUploadContents(key, transfer).then(async row => {
          if (row.status === 'sent') {
            return { id: transfer, destination: key, status: 'received', name: row.name, size: row.size, sha256: row.sha256 }
          }
          try {
            const current = this.row(id)
            if (current.node_id !== key) throw new Error('节点身份已变化，请核对后重试')
            const receipt = await sendPeerFileContents(current.url, current.token, key, {
              id: transfer, name: row.name, size: row.size, sha256: row.sha256, text: row.text,
              sender: { id: row.sender_id, display_name: row.sender_name },
            }, row.chunks)
            files.settleChatUpload(key, transfer)
            return receipt
          } catch (error) {
            const message = error instanceof Error && error.message || '文件送达待核对'
            files.settleChatUpload(key, transfer, message)
            throw new ServiceError(502, message)
          }
        }).finally(() => this.activeUploads.delete(request))
        this.activeUploads.set(request, operation)
        return operation
      },
      cancel: (transfer: string) => files.cancelChatUpload(key, transfer),
    }
  }

  fetchChatFile(id: string, transfer: string, value: unknown, files: PeerTransfers): Promise<FileFetch> {
    const peer = this.row(id)
    const key = peer.node_id
    if (!key) throw new ServiceError(409, '请先检查节点身份')
    const path = text(input(value).path, 4096)
    if (!path) throw new ServiceError(400, '请填写对端文件路径')
    const active = this.activeFetches.get(transfer)
    if (active) {
      if (active.peer !== key || active.path !== path) throw new ServiceError(409, '传输 ID 已用于其他文件')
      return active.done
    }
    const saved = files.chatFetch(key, transfer, path)
    const receipt = (row: NonNullable<typeof saved>): FileFetch =>
      ({ id: transfer, source: key, status: 'received', name: row.name, size: row.size, sha256: row.sha256 })
    if (saved?.status === 'received' && saved.file_available) {
      return Promise.resolve(receipt(saved))
    }
    if (saved && saved.status !== 'receiving') throw new ServiceError(409, '此取回请求已结束，请重新发起')
    const stop = new AbortController()
    const done = (async () => {
      if (saved?.inbox_slot) return receipt(await files.acceptChatFetch(key, transfer, path))
      try {
        const source = await peerFileContents(peer.url, peer.token, key, path, stop.signal)
        stop.signal.throwIfAborted()
        files.beginChatFetch(key, peer.name || key, transfer, path, source.proof)
        let offset = 0
        for await (const chunk of source.chunks()) {
          files.chatFetchChunk(key, transfer, path, offset, chunk)
          offset += chunk.length
        }
        stop.signal.throwIfAborted()
      } catch (error) {
        const message = error instanceof Error && error.message || '对端文件取回失败'
        files.failChatFetch(key, transfer, path, stop.signal.aborted ? 'cancelled' : 'failed', stop.signal.aborted ? '' : message)
        throw new ServiceError(stop.signal.aborted ? 409 : 502, stop.signal.aborted ? '取回已取消' : message)
      }
      return receipt(await files.acceptChatFetch(key, transfer, path))
    })().finally(() => this.activeFetches.delete(transfer))
    this.activeFetches.set(transfer, { peer: key, path, stop, done })
    return done
  }

  cancelChatFetch(id: string, transfer: string, value: unknown, files: PeerTransfers) {
    const { node_id: key } = this.row(id)
    if (!key) throw new ServiceError(409, '请先检查节点身份')
    const path = text(input(value).path, 4096)
    const active = this.activeFetches.get(transfer)
    if (active && (active.peer !== key || active.path !== path)) throw new ServiceError(409, '传输 ID 已用于其他文件')
    const saved = files.chatFetch(key, transfer, path)
    if (!active && !saved) throw new ServiceError(409, '取回请求尚未开始')
    if (saved?.status === 'received') throw new ServiceError(409, '文件已经取回')
    files.failChatFetch(key, transfer, path, 'cancelled')
    active?.stop.abort()
    return { ok: true }
  }

  async fileTrash(id: string, action?: { move: string } | { restore: string }): Promise<PeerTrashItem[]> {
    const peer = this.row(id)
    if (!peer.node_id) throw new ServiceError(409, '请先检查节点身份')
    try {
      if (action && 'restore' in action) {
        await restorePeerPath(peer.url, peer.token, peer.node_id, action.restore)
        return []
      }
      const records = action ? [await trashPeerPath(peer.url, peer.token, peer.node_id, action.move)]
        : await listPeerTrash(peer.url, peer.token, peer.node_id)
      return records.map(({ id, path, name, dir, size, deleted_at }) =>
        ({ id, path, name, dir, size, deleted_at }))
    } catch (error) {
      throw new ServiceError(502, error instanceof Error ? error.message : '节点回收站暂不可用')
    }
  }

  listTasks(id: string) {
    return this.withTasks(id, async client => (await client.list()).map(taskSession))
  }

  readTaskSession(id: string, sessionId: string) {
    return this.withTasks(id, async client => {
      const session = await client.session(sessionId)
      return { ...taskSession(session), turns: session.turns.map(taskTurn) }
    })
  }

  submitTask(id: string, value: unknown, senderName: string) {
    const { requestId, sessionId, task } = input(value)
    if (typeof requestId !== 'string' || !peerNodeId.test(requestId) ||
      (sessionId !== undefined && (typeof sessionId !== 'string' || !peerNodeId.test(sessionId)))) {
      throw new ServiceError(400, '节点任务编号无效')
    }
    return this.withTasks(id, async client => taskTurn(await client.submit(requestId, task, {
      id: this.local, name: senderName, kind: 'user',
    }, sessionId)))
  }

  cancelTask(id: string, turnId: string) {
    return this.withTasks(id, async client => taskTurn(await client.cancel(turnId)))
  }

  private async withTasks<T>(id: string, operation: (client: TaskClient) => Promise<T>) {
    const peer = this.row(id)
    if (!peer.node_id) throw new ServiceError(409, '请先检查节点身份')
    try { return await operation(await connectPeerTasks(peer.url, peer.token, peer.node_id)) }
    catch (error) {
      const status = error instanceof PeerTransportError && [400, 403, 404, 409, 422].includes(error.status ?? 0) ? error.status! : 502
      throw new ServiceError(status, error instanceof Error ? error.message : '节点任务暂不可用')
    }
  }

  private insert(url: string, token: string, name: string, notes: string, nodeId: string) {
    const id = randomUUID()
    if (!this.db.prepare(`INSERT INTO peers (id,url,token,name,notes,node_id) VALUES (?,?,?,?,?,?)
      ON CONFLICT(url) DO NOTHING`).run(id, url, token, name, notes, nodeId).changes) throw new ServiceError(409, '已连接过这个地址')
    return this.check(id)
  }

  private save(before: PeerRow, url: string, token: string, name: string, notes: string, nodeId: string) {
    const result = this.db.prepare(`UPDATE peers SET url=?,token=?,name=?,notes=?,node_id=?,revision=revision+1,
      status='unknown',configured_runtime='',capabilities='[]',error='',checked_at=NULL WHERE id=? AND revision=?
      AND NOT EXISTS (SELECT 1 FROM peers WHERE url=? AND id<>?)`)
      .run(url, token, name, notes, nodeId, before.id, before.revision, url, before.id)
    if (!result.changes) {
      if (this.row(before.id).revision !== before.revision) throw new ServiceError(409, '节点配置已更新，请刷新后重试')
      throw new ServiceError(409, '已连接过这个地址')
    }
    return this.check(before.id)
  }

  private row(id: string) {
    const row = this.db.prepare('SELECT * FROM peers WHERE id=?').get(id) as PeerRow | undefined
    if (!row) throw new ServiceError(404, '节点已移除')
    return row
  }
}

export function backfillLegacyPeerRuntimes(value: unknown, workspace: string, local: string) {
  const file = join(resolve(workspace), peerDirectoryFile)
  if (!peerNodeId.test(local) || !lstatSync(file).isFile()) throw new ServiceError(400, '需要现有的节点通讯录和节点 ID')
  const directory = new PeerDirectory(file, local)
  try { return directory.backfillLegacyRuntimes(value) } finally { directory.close() }
}

export async function stagePeerDirectory(value: unknown, destination: string, local: string) {
  if (!peerNodeId.test(local)) throw new ServiceError(400, '需要目标节点 ID')
  const folder = resolve(destination)
  const file = join(folder, peerDirectoryFile)
  await mkdir(folder, { mode: 0o700 })
  try {
    const directory = new PeerDirectory(file, local)
    try { return directory.stageLegacyRoster(value) } finally { directory.close() }
  } catch (error) {
    await unlink(file).catch(() => {})
    await rmdir(folder).catch(() => {})
    throw error
  }
}
