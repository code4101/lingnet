import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { LegacyReader } from './legacy-reader.ts'
import { writeCandidate } from './legacy-stage.ts'
import { peerFileName, transferId } from './peer-file.ts'
import { peerNodeId } from './peer-identity.ts'
import { PeerInbox } from './peer-inbox.ts'
import { peerHistorySummary, PeerMessages, type ImportedPeerMessage } from './peer-messages.ts'
import { PeerTransfers } from './peer-transfers.ts'
import { Repository, ServiceError } from './repository.ts'
import { databaseName, workspaceFileDigest } from './storage-snapshot.ts'
import type { PeerConversation } from '../src/peer-messages.ts'

const format = 'lingnet-legacy-peer-history-v1'
const filename = 'legacy-peer-history.json'
const pageLimit = 500
const blockSize = 4 * 1024 * 1024
const liveArchiveLimit = 512 * 1024 * 1024
type ArchiveThread = Pick<PeerConversation, 'key' | 'name'>

function record(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('旧版节点历史响应无效')
  return value as Record<string, unknown>
}

function array(value: unknown) {
  if (!Array.isArray(value)) throw new Error('旧版节点历史响应无效')
  return value.map(record)
}

function time(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value * 1000 > 8.64e15) {
    throw new Error('旧版节点消息时间无效')
  }
  return value === 0 ? 0 : value
}

function after(seconds: number) {
  // The old API limits with a strict timestamp comparison. Include ties at the page boundary.
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, seconds)
  view.setBigUint64(0, view.getBigUint64(0) + 1n)
  return view.getFloat64(0)
}

function normalize(row: ReturnType<typeof record>, aliases: ReadonlyMap<string, string>): ImportedPeerMessage {
  const { id, peer_key, peer_name, direction, kind, status, text, error, file_name, file_path, sha256, file_size, done_bytes } = row
  if (typeof id !== 'string' || !id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id) ||
    typeof peer_key !== 'string' || !peerNodeId.test(peer_key) || typeof peer_name !== 'string' ||
    (direction !== 'in' && direction !== 'out') || (kind !== 'text' && kind !== 'file') ||
    typeof text !== 'string' || typeof error !== 'string') throw new Error('旧版节点消息字段无效')
  if (status !== 'received' && status !== 'sent' && status !== 'sending' && status !== 'receiving' &&
    status !== 'failed' && status !== 'cancelled') throw new Error('旧版节点消息状态无效')
  if (kind === 'text' && direction === 'in' && status !== 'received') throw new Error('旧版文本收件状态无效')
  if (kind === 'file' && (!transferId.test(id) || typeof file_name !== 'string' || typeof file_size !== 'number' ||
    !Number.isSafeInteger(file_size) || file_size < 0 || typeof done_bytes !== 'number' || !Number.isSafeInteger(done_bytes) ||
    done_bytes < 0 || typeof sha256 !== 'string' || (sha256 && !/^[a-f0-9]{64}$/i.test(sha256)))) {
    throw new Error('旧版节点文件字段无效')
  }
  const peerKey = aliases.get(peer_key) ?? peer_key
  const sender = row.sender == null ? {} : record(row.sender)
  const senderId = direction === 'in' && typeof sender.id === 'string' && peerNodeId.test(sender.id) ? sender.id : peerKey
  const senderName = typeof sender.display_name === 'string' && sender.display_name.trim() ? sender.display_name.trim() : senderId
  const active = status === 'sending' || status === 'receiving'
  return { id, peerKey, peerName: peer_name, senderId, senderName, direction, kind,
    status: active ? 'unconfirmed' : status, text, error: error || (active ? '旧版传输在迁移时尚未确认' : ''),
    created: time(row.created_at) * 1000, readAt: row.read_at == null ? null : time(row.read_at) * 1000,
    fileName: kind === 'file' ? peerFileName(file_name as string) : '', size: kind === 'file' ? file_size as number : 0,
    localPath: kind === 'file' && typeof file_path === 'string' && file_path.length <= 4096 && !file_path.includes('\0') &&
      isAbsolute(file_path) ? resolve(file_path) : undefined,
    sha256: kind === 'file' ? (sha256 as string).toLowerCase() : '', done: kind === 'file' ? done_bytes as number : 0 }
}

async function capture(legacy: LegacyReader) {
  const threads = array(await legacy.peerThreads())
  const names = new Map<string, unknown>()
  const aliases = new Map<string, string>()
  for (const thread of threads) {
    if (typeof thread.key !== 'string' || !peerNodeId.test(thread.key)) throw new Error('旧版节点会话 ID 无效')
    // Multiple old protocol URLs can be paired to the same remote device.
    // Keep every pairing alias and the first directory label for that conversation.
    if (!names.has(thread.key)) names.set(thread.key, thread.name || thread.key)
    if (thread.peer_id == null) continue
    if (typeof thread.peer_id !== 'string' || !peerNodeId.test(thread.peer_id) ||
      (aliases.has(thread.peer_id) && aliases.get(thread.peer_id) !== thread.key)) throw new Error('旧版节点配对映射冲突')
    aliases.set(thread.peer_id, thread.key)
  }
  const roster = archiveThreads([...names].map(([key, name]) => ({ key, name })))
  const seen = new Map<string, { state: ImportedPeerMessage; fingerprint: string }>()
  function accept(rows: ReturnType<typeof array>) {
    for (const row of rows) {
      const state = normalize(row, aliases)
      const fingerprint = createHash('sha256').update(JSON.stringify(row)).digest('hex')
      const previous = seen.get(state.id)
      if (previous && previous.fingerprint !== fingerprint) throw new Error('旧版节点消息内容在迁移期间变化')
      if (!previous) seen.set(state.id, { state, fingerprint })
    }
  }

  for (const key of names.keys()) {
    let before: number | undefined
    for (;;) {
      const rows = array(await legacy.peerHistory(key, before))
      const times = rows.map(row => time(row.created_at))
      if (rows.length > pageLimit || times.some((value, index) =>
        (before !== undefined && value >= before) || (index > 0 && value < times[index - 1]!))) {
        throw new Error('旧版节点消息分页顺序无效')
      }
      accept(rows)
      if (rows.length < pageLimit) break
      const boundary = times[0]!
      const tied = array(await legacy.peerHistory(key, after(boundary))).filter(row => time(row.created_at) === boundary)
      if (tied.length >= pageLimit) throw new Error('旧版节点消息的同一时间戳超过分页能力')
      const matching = new Set(tied.map(row => row.id))
      if (rows.some(row => row.created_at === boundary && !matching.has(row.id))) {
        throw new Error('旧版节点消息分页边界在迁移期间变化')
      }
      accept(tied)
      before = boundary
    }
  }
  const ordered = [...seen.values()].sort((a, b) => a.state.created - b.state.created || a.state.id.localeCompare(b.state.id))
  const sha256 = createHash('sha256')
  sha256.update(JSON.stringify([...names.keys()].sort())).update(JSON.stringify([...aliases].sort()))
  sha256.update(JSON.stringify(roster))
  for (const { fingerprint } of ordered) sha256.update(fingerprint)
  return { rows: ordered.map(item => item.state), sha256: sha256.digest('hex'), roster }
}

function archiveThreads(value: unknown): ArchiveThread[] {
  const threads = array(value)
  if (threads.length > 4096 || new Set(threads.map(row => row.key)).size !== threads.length) {
    throw new Error('旧版节点会话目录无效')
  }
  return threads.map(({ key, name }) => {
    if (typeof key !== 'string' || !peerNodeId.test(key) || typeof name !== 'string' ||
        !name.trim() || name.length > 480 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('旧版节点会话目录无效')
    return { key, name }
  }).sort((left, right) => left.key.localeCompare(right.key))
}

type FileObservation = { state: 'verified' | 'missing' } | { state: 'changed'; fingerprint: string }

async function observeFile(legacy: LegacyReader, row: ImportedPeerMessage, history?: PeerMessages): Promise<FileObservation> {
  const response = await legacy.peerAttachment(row.id)
  if (!response) return { state: 'missing' }
  const body = response.body!
  const advertised = response.headers.get('Content-Length')
  if (advertised !== null && !/^\d+$/.test(advertised)) {
    await body.cancel().catch(() => {})
    throw new Error('旧版节点附件长度响应无效')
  }
  if (advertised !== null && Number(advertised) !== row.size) {
    await body.cancel().catch(() => {})
    return { state: 'changed', fingerprint: 'size:' + advertised }
  }
  const reader = body.getReader()
  const hash = createHash('sha256')
  const buffer = history ? Buffer.allocUnsafe(Math.min(blockSize, row.size)) : undefined
  let received = 0, written = 0, used = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const remaining = row.size - received
      if (value.length > remaining) {
        // A chunked response may serve a replaced file without reporting its
        // size. Hash through the first excess byte to bound the comparison.
        hash.update(value.subarray(0, remaining + 1))
        return { state: 'changed', fingerprint: 'oversize:' + hash.digest('hex') }
      }
      received += value.length
      hash.update(value)
      if (!history || !buffer) continue
      for (let position = 0; position < value.length;) {
        const size = Math.min(buffer.length - used, value.length - position)
        buffer.set(value.subarray(position, position + size), used)
        used += size
        position += size
        if (used === buffer.length) {
          history.importFileChunk(row.id, written, buffer)
          written += used
          used = 0
        }
      }
    }
    if (received !== row.size) {
      if (advertised !== null) throw new Error('旧版节点文件流在读完前中断')
      return { state: 'changed', fingerprint: `size:${received}:${hash.digest('hex')}` }
    }
    if (used && history && buffer) history.importFileChunk(row.id, written, buffer.subarray(0, used))
    const digest = hash.digest('hex')
    return row.sha256 && digest !== row.sha256 ? { state: 'changed', fingerprint: 'sha256:' + digest } : { state: 'verified' }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function captureFile(legacy: LegacyReader, history: PeerMessages, row: ImportedPeerMessage) {
  const first = await observeFile(legacy, row, history)
  if (first.state !== 'changed') return first.state
  const second = await observeFile(legacy, row)
  if (second.state !== 'changed' || second.fingerprint !== first.fingerprint) {
    throw new Error('旧版节点附件在读取期间变化')
  }
  // The old download endpoint serves the current file at the recorded path.
  // A stable mismatch is evidence that those bytes are not the original transfer.
  history.discardImportedFileChunks(row.id)
  return first.state
}

export interface LegacyPeerHistorySource { origin: string; token: string }
type HistoryCounts = {
  conversations: number; messages: number; files: number; availableFiles: number; missingFiles: number
  filesWithoutSourceDigest: number; bytes: number; changedFiles?: number
}
export type LegacyPeerHistoryProof = HistoryCounts & { nodeId: string; sourceSha256: string }
export type LegacyPeerArchive = { proof: LegacyPeerHistoryProof; threads: ArchiveThread[] }

const archiveSchema = `CREATE TABLE IF NOT EXISTS legacy_peer_archive (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), proof TEXT NOT NULL, threads TEXT NOT NULL
)`

export function readLegacyPeerArchive(db: DatabaseSync): LegacyPeerArchive | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_peer_archive'").get()) return
  const row = db.prepare('SELECT proof,threads FROM legacy_peer_archive WHERE singleton=1').get() as
    { proof: string; threads: string } | undefined
  if (!row) return
  const proof = JSON.parse(row.proof) as LegacyPeerHistoryProof
  if (typeof proof.nodeId !== 'string' || !peerNodeId.test(proof.nodeId) || !/^[a-f0-9]{64}$/.test(proof.sourceSha256)) {
    throw new Error('旧版节点归档凭据无效')
  }
  return { proof, threads: archiveThreads(JSON.parse(row.threads)) }
}

export async function importLegacyPeerHistory(db: DatabaseSync, connection: LegacyPeerHistorySource, nodeId: string,
  requireOriginalNode = false, maximumBytes = Infinity): Promise<LegacyPeerHistoryProof> {
  if (!peerNodeId.test(nodeId)) throw new Error('需要目标节点 ID')
  if (!connection.token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  const legacy = new LegacyReader(connection.origin, connection.token)
  const checkNode = async () => {
    if (requireOriginalNode && await legacy.migrationNodeId() !== nodeId) throw new Error('旧版节点聊天与接管来源身份不符')
  }
  await checkNode()
  const source = await capture(legacy)
  const preserveLocations = requireOriginalNode && new URL(connection.origin).hostname === '127.0.0.1'
  new PeerInbox(db, nodeId)
  new PeerTransfers(db, nodeId)
  const history = new PeerMessages(db)
  const result = { nodeId, sourceSha256: source.sha256, conversations: new Set(source.rows.map(row => row.peerKey)).size,
    messages: source.rows.length, files: 0, availableFiles: 0, missingFiles: 0, filesWithoutSourceDigest: 0, bytes: 0, changedFiles: 0 }
  db.exec('BEGIN IMMEDIATE')
  try {
    // Without the original node binding a populated destination does not establish
    // that its receipts belong to this node. Preserve that workspace on conflict.
    if (peerHistorySummary(db).messages !== 0) throw new Error('目标工作区已有节点通信记录，需要先核对两边的接收记录')
    for (const row of source.rows) {
      history.importRecord(row)
      if (row.kind !== 'file') continue
      result.files += 1
      if (row.status !== 'received' && row.status !== 'sent') continue
      const file = await captureFile(legacy, history, row)
      history.finishImportedFile(row.id, file === 'verified', file === 'changed', preserveLocations ? row.localPath : undefined)
      if (file === 'verified') {
        result.availableFiles += 1
        result.bytes += row.size
        if (result.bytes > maximumBytes) throw new ServiceError(413, '旧版节点文件超出在线补迁容量')
        if (!row.sha256) result.filesWithoutSourceDigest += 1
      } else {
        result.missingFiles += 1
        if (file === 'changed') result.changedFiles += 1
      }
    }
    if ((await capture(legacy)).sha256 !== source.sha256) throw new Error('旧版节点历史在迁移期间变化')
    await checkNode()
    verifyImportedPeerHistory(db, result)
    db.exec(archiveSchema)
    db.prepare('INSERT INTO legacy_peer_archive VALUES (1,?,?)').run(JSON.stringify(result), JSON.stringify(source.roster))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return result
}

// Use the ordinary history importer on an isolated database. Network reads and
// attachment verification must never keep the active workspace in a write transaction.
export async function installLegacyPeerArchive(db: DatabaseSync, connection: LegacyPeerHistorySource,
  owner: string, canCommit: () => boolean): Promise<LegacyPeerArchive> {
  const already = readLegacyPeerArchive(db)
  if (already) return already
  const legacy = new LegacyReader(connection.origin, connection.token)
  const checkOwner = async () => {
    const viewer = await legacy.migrationViewer()
    if (!viewer || typeof viewer !== 'object' || !('id' in viewer) || String(viewer.id) !== owner ||
        !('superuser' in viewer) || viewer.superuser !== true) throw new ServiceError(403, '节点历史补迁需要同一宿主管理员')
  }
  await checkOwner()
  const node = await legacy.migrationNodeId()
  const cache = join(tmpdir(), 'codeyun', 'lingnet')
  mkdirSync(cache, { recursive: true })
  using scratch = mkdtempDisposableSync(join(cache, 'legacy-node-'))
  const file = join(scratch.path, 'history.sqlite')
  const staged = new DatabaseSync(file)
  let archive: LegacyPeerArchive
  try {
    await importLegacyPeerHistory(staged, connection, node, true, liveArchiveLimit)
    archive = readLegacyPeerArchive(staged)!
  } finally { staged.close() }
  await checkOwner()
  if (!canCommit()) throw new ServiceError(503, '工作区正在停派，请稍后补迁')
  const concurrent = readLegacyPeerArchive(db)
  if (concurrent) {
    if (concurrent.proof.sourceSha256 !== archive.proof.sourceSha256 || concurrent.proof.nodeId !== node) {
      throw new ServiceError(409, '已有另一份旧节点历史，请先核对来源')
    }
    return concurrent
  }

  new PeerInbox(db, node)
  new PeerTransfers(db, node)
  new PeerMessages(db)
  const source = pathToFileURL(file)
  source.searchParams.set('mode', 'ro')
  db.prepare('ATTACH DATABASE ? AS legacy_archive_copy').run(source.href)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (peerHistorySummary(db).messages !== 0) throw new ServiceError(409, '工作区已有节点记录，须先核对原有回执')
      for (const table of ['peer_inbox', 'peer_transfers', 'peer_transfer_chunks', 'peer_outbox']) {
        // Both schemas are constructed by the current storage classes. Column
        // order can differ when an existing workspace has upgraded over time.
        const fields = db.prepare(`PRAGMA legacy_archive_copy.table_info(${table})`).all().map(row => row.name).join(',')
        db.exec(`INSERT INTO ${table} (${fields}) SELECT ${fields} FROM legacy_archive_copy.${table}`)
      }
      verifyImportedPeerHistory(db, archive.proof)
      db.exec(archiveSchema)
      db.prepare('INSERT INTO legacy_peer_archive VALUES (1,?,?)').run(JSON.stringify(archive.proof), JSON.stringify(archive.threads))
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  } finally { db.exec('DETACH DATABASE legacy_archive_copy') }
  return archive
}

export function verifyImportedPeerHistory(db: DatabaseSync, value: unknown): LegacyPeerHistoryProof {
  const { nodeId, sourceSha256, conversations, messages, files, availableFiles, missingFiles, filesWithoutSourceDigest, bytes, changedFiles } = record(value)
  const counts = { conversations, messages, files, availableFiles, missingFiles, filesWithoutSourceDigest, bytes, ...(changedFiles === undefined ? {} : { changedFiles }) }
  if (typeof nodeId !== 'string' || !peerNodeId.test(nodeId) || typeof sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sourceSha256) ||
      !Object.values(counts).every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) {
    throw new Error('旧版节点历史迁移清单无效')
  }
  const actual = peerHistorySummary(db)
  if (Object.entries(counts).some(([key, count]) => actual[key] !== count)) throw new Error('旧版节点历史迁移清单计数不匹配')
  return { nodeId, sourceSha256, ...(counts as HistoryCounts) }
}

export async function stageLegacyPeerHistory(origin: string, token: string, nodeId: string, destination: string) {
  return writeCandidate(destination, async file => {
    const repo = new Repository(file)
    try {
      const { nodeId: verifiedNode, sourceSha256, ...result } = await importLegacyPeerHistory(repo.db, { origin, token }, nodeId)
      if (repo.db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('无法将旧版节点历史封存为独立数据库')
      }
      return { result, manifest: { format, nodeId: verifiedNode, sourceSha256, ...result } }
    } finally { repo.close() }
  }, filename)
}

export async function verifyLegacyPeerHistory(destination: string) {
  const root = resolve(destination)
  const manifest = join(root, filename)
  const info = await lstat(manifest)
  if (!info.isFile() || info.size > 4096) throw new Error('旧版节点历史迁移清单无效')
  const data = record(JSON.parse(await readFile(manifest, 'utf8')))
  const { databaseSha256 } = data
  if (data.format !== format || typeof databaseSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(databaseSha256)) {
    throw new Error('旧版节点历史迁移清单无效')
  }
  const file = join(root, databaseName('demo'))
  if ((await workspaceFileDigest(file)) !== databaseSha256) throw new Error('旧版节点历史候选 SHA-256 不匹配')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const { sourceSha256, ...summary } = verifyImportedPeerHistory(db, data)
    return summary
  } finally { db.close() }
}
