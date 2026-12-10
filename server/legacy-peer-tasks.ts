import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { PeerTaskStatus } from '../src/peer-directory.ts'
import { LegacyReader } from './legacy-reader.ts'
import { taskExportRows } from './legacy-peer-task-stream.ts'
import { writeCandidate } from './legacy-stage.ts'
import { peerNodeId } from './peer-identity.ts'
import { peerTaskStatus } from './peer-task-client.ts'
import { ServiceError } from './repository.ts'
import { databaseName, workspaceFileDigest } from './storage-snapshot.ts'

const filename = 'legacy-peer-tasks.json'
const oldFormat = 'lingnet-legacy-peer-tasks-v1'
const format = 'lingnet-legacy-peer-tasks-v2'
const legacyLimit = 200
const hex = /^[a-f0-9]{64}$/

type RecordRow = Record<string, unknown>
type SessionRow = RecordRow & { id: string; local_device_id: string; title: string; peer_device_id: string; peer_name: string
  created_at: number; updated_at: number; requester_kind?: unknown; peer_ref?: unknown; runtime_threads?: unknown }
type TurnRow = RecordRow & { id: string; session_id: string; status: PeerTaskStatus }
type TaskEntry = { type: 'session' | 'turn'; row: unknown }

function record(value: unknown): RecordRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('旧版节点任务记录无效')
  return value as RecordRow
}

function time(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e12
}

function session(value: unknown, nodeId: string): SessionRow {
  const row = record(value)
  if (typeof row.id !== 'string' || !peerNodeId.test(row.id) || row.local_device_id !== nodeId ||
    typeof row.title !== 'string' || typeof row.peer_device_id !== 'string' || typeof row.peer_name !== 'string' ||
    !peerTaskStatus(row.status) || !time(row.created_at) || !time(row.updated_at)) throw new Error('旧版节点任务会话无效或节点身份不符')
  return { ...row, id: row.id, local_device_id: nodeId, title: row.title, peer_device_id: row.peer_device_id,
    peer_name: row.peer_name, created_at: Number(row.created_at), updated_at: Number(row.updated_at) }
}

function turn(value: unknown, sessionId: string): TurnRow {
  const row = record(value)
  if (typeof row.id !== 'string' || !peerNodeId.test(row.id) || row.session_id !== sessionId ||
    typeof row.instruction !== 'string' || !peerTaskStatus(row.status) || !time(row.created_at) || !time(row.updated_at)) {
    throw new Error('旧版节点任务轮次无效或会话归属不符')
  }
  record(row.requester)
  record(row.context)
  if (row.result_report != null) record(row.result_report)
  return { ...row, id: row.id, session_id: sessionId, status: row.status }
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  })).digest('hex')
}

async function* readLegacyPages(legacy: LegacyReader, nodeId: string): AsyncGenerator<TaskEntry> {
  const rows = await legacy.peerTaskSessions(legacyLimit)
  if (!Array.isArray(rows)) throw new Error('旧版节点任务目录无效')
  if (rows.length >= legacyLimit) throw new Error('旧版任务目录已达 200 条上限，无法证明导出完整')
  const headers = rows.map(row => session(row, nodeId)).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  if (new Set(headers.map(row => row.id)).size !== headers.length) throw new Error('旧版节点任务目录包含重复编号')
  for (const header of headers) {
    const { turns: entries, ...raw } = record(await legacy.peerTaskSession(header.id))
    const detail = session(raw, nodeId)
    if (fingerprint(detail) !== fingerprint(header)) throw new Error('旧版节点任务会话在读取期间变化')
    if (!Array.isArray(entries)) throw new Error('旧版节点任务详情缺少轮次')
    yield { type: 'session', row: detail }
    for (const row of entries) yield { type: 'turn', row }
  }
}

async function* readTaskExport(stream: ReadableStream<Uint8Array>, nodeId: string): AsyncGenerator<TaskEntry> {
  let started = false
  let finished = false
  let sessions = 0, turns = 0
  for await (const entry of taskExportRows(stream)) {
    const frame = record(entry)
    if (!started) {
      if (frame.type !== 'header' || frame.format !== 'lingnet-peer-tasks-v1' || frame.node_id !== nodeId) {
        throw new Error('旧版节点任务快照格式或身份不符')
      }
      started = true
    } else if (!finished && (frame.type === 'session' || frame.type === 'turn')) {
      if (frame.type === 'session') sessions++
      else turns++
      yield { type: frame.type, row: frame.row }
    } else if (!finished && frame.type === 'end' && frame.sessions === sessions && frame.turns === turns) {
      finished = true
    } else throw new Error('旧版节点任务快照顺序或计数无效')
  }
  if (!finished) throw new Error('旧版节点任务快照缺少完整结束记录')
}

async function capture(entries: AsyncIterable<TaskEntry>, nodeId: string,
  save?: { session(row: SessionRow): void; turn(row: TurnRow, ordinal: number): void }) {
  const digest = createHash('sha256')
  let header: SessionRow | undefined
  let ordinal = 0, lastCreated = 0
  let foundLast = false
  function checkLast() {
    if (header?.last_turn_id != null && !foundLast) throw new Error('旧版节点任务会话缺少最后一轮')
  }
  for await (const entry of entries) {
    if (entry.type === 'session') {
      const next = session(entry.row, nodeId)
      checkLast()
      if (header && next.id <= header.id) throw new Error('旧版节点任务会话顺序无效')
      header = next
      ordinal = 0
      lastCreated = 0
      foundLast = false
      digest.update(fingerprint(['session', header]))
      save?.session(header)
    } else {
      if (!header) throw new Error('旧版节点任务快照先于会话返回轮次')
      const row = turn(entry.row, header.id)
      const created = Number(row.created_at)
      if (created < lastCreated) throw new Error('旧版节点任务轮次顺序无效')
      lastCreated = created
      foundLast ||= row.id === header.last_turn_id
      digest.update(fingerprint(['turn', row]))
      save?.turn(row, ordinal++)
    }
  }
  checkLast()
  return digest.digest('hex')
}

function summary(db: DatabaseSync) {
  const counts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM legacy_peer_task_sessions) AS sessions,
    (SELECT COUNT(*) FROM legacy_peer_task_turns) AS turns,
    (SELECT COUNT(*) FROM legacy_peer_task_turns WHERE status IN ('pending','running')) AS needsReview,
    (SELECT COUNT(*) FROM (SELECT request_id FROM legacy_peer_task_turns
      WHERE request_id IS NOT NULL GROUP BY request_id HAVING COUNT(*) > 1)) AS requestConflicts`).get()!
  return { sessions: Number(counts.sessions), turns: Number(counts.turns), needsReview: Number(counts.needsReview),
    requestConflicts: Number(counts.requestConflicts) }
}

export async function stageLegacyPeerTasks(origin: string, token: string, nodeId: string, destination: string) {
  if (!token.trim()) throw new Error('需要授权的旧版管理令牌 LINGNET_LEGACY_TOKEN')
  const legacy = new LegacyReader(origin, token)
  return stagePeerTaskSnapshot(nodeId, destination, async () => {
    const stream = await legacy.peerTaskExport()
    if (stream) return { entries: readTaskExport(stream, nodeId) }
    return { entries: readLegacyPages(legacy, nodeId), repeat: () => readLegacyPages(legacy, nodeId) }
  })
}

export function stageLegacyPeerTaskStream(stream: ReadableStream<Uint8Array>, nodeId: string, destination: string) {
  return stagePeerTaskSnapshot(nodeId, destination, async () => ({ entries: readTaskExport(stream, nodeId) }))
}

async function stagePeerTaskSnapshot(nodeId: string, destination: string, source: () => Promise<{
  entries: AsyncIterable<TaskEntry>; repeat?: () => AsyncIterable<TaskEntry>
}>) {
  if (!peerNodeId.test(nodeId)) throw new Error('需要旧版节点 ID')
  return writeCandidate(destination, async file => {
    const db = new DatabaseSync(file)
    try {
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE legacy_peer_task_sessions (
          id TEXT PRIMARY KEY, updated REAL NOT NULL, payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE legacy_peer_task_turns (
          id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES legacy_peer_task_sessions(id),
          ordinal INTEGER NOT NULL, request_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL,
          UNIQUE(session, ordinal)
        ) STRICT;
        CREATE INDEX legacy_peer_task_request ON legacy_peer_task_turns(request_id);`)
      const saveSession = db.prepare('INSERT INTO legacy_peer_task_sessions VALUES (?,?,?)')
      const saveTurn = db.prepare('INSERT INTO legacy_peer_task_turns VALUES (?,?,?,?,?,?)')
      db.exec('BEGIN IMMEDIATE')
      const { entries, repeat } = await source()
      const sourceSha256 = await capture(entries, nodeId, {
        session(header) { saveSession.run(header.id, Number(header.updated_at), JSON.stringify(header)) },
        turn(row, ordinal) {
          const value = record(row.context).request_id
          const request = typeof value === 'string' && value ? value : null
          saveTurn.run(row.id, row.session_id, ordinal, request, String(row.status), JSON.stringify(row))
        },
      })
      if (repeat && await capture(repeat(), nodeId) !== sourceSha256) {
        throw new Error('旧版节点任务在迁移期间变化')
      }
      const result = summary(db)
      db.exec('COMMIT')
      return { manifest: { format, nodeId, sourceSha256, ...result }, result }
    } finally { db.close() }
  }, filename)
}

export async function openLegacyPeerTasks(destination: string) {
  const root = resolve(destination)
  const manifest = join(root, filename)
  const info = await lstat(manifest)
  if (!info.isFile() || info.size > 4096) throw new Error('旧版节点任务清单无效')
  const data = record(JSON.parse(await readFile(manifest, 'utf8')))
  const { nodeId, databaseSha256, sourceSha256 } = data
  const version1 = data.format === oldFormat || data.format === 'lingnet2-legacy-peer-tasks-v1'
  if ((!version1 && data.format !== format && data.format !== 'lingnet2-legacy-peer-tasks-v2') || typeof nodeId !== 'string' || !peerNodeId.test(nodeId) ||
    typeof databaseSha256 !== 'string' || !hex.test(databaseSha256) ||
    typeof sourceSha256 !== 'string' || !hex.test(sourceSha256)) throw new Error('旧版节点任务清单无效')
  const file = join(root, databaseName('demo'))
  if (await workspaceFileDigest(file) !== databaseSha256) throw new Error('旧版节点任务候选 SHA-256 不匹配')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('旧版节点任务候选完整性校验失败')
    }
    const counts = summary(db)
    if (Object.entries(counts).some(([key, count]) => data[key] !== count)) throw new Error('旧版节点任务清单计数不匹配')
    const readTurns = db.prepare('SELECT payload FROM legacy_peer_task_turns WHERE session=? ORDER BY ordinal')
    const digest = createHash('sha256')
    for (const row of db.prepare('SELECT id,payload FROM legacy_peer_task_sessions ORDER BY id').iterate()) {
      const header = session(JSON.parse(String(row.payload)), nodeId)
      if (version1) {
        const turns = readTurns.all(header.id).map(row => turn(JSON.parse(String(row.payload)), header.id))
        digest.update(fingerprint([header, turns]))
      } else {
        digest.update(fingerprint(['session', header]))
        for (const item of readTurns.iterate(header.id)) {
          digest.update(fingerprint(['turn', turn(JSON.parse(String(item.payload)), header.id)]))
        }
      }
    }
    if (digest.digest('hex') !== sourceSha256) throw new Error('旧版节点任务候选来源校验不符')
    const detail = (header: SessionRow) => ({ ...header,
      turns: readTurns.all(header.id).map(row => turn(JSON.parse(String(row.payload)), header.id)) })
    return {
      evidence: { nodeId, ...counts },
      sourceSha256,
      hasRequest: (requestId: string) => !!db.prepare('SELECT 1 FROM legacy_peer_task_turns WHERE request_id=? LIMIT 1').get(requestId),
      list: (limit = -1) => db.prepare('SELECT payload FROM legacy_peer_task_sessions ORDER BY updated DESC,id LIMIT ?').all(limit)
        .map(row => session(JSON.parse(String(row.payload)), nodeId)),
      *sessions() {
        for (const row of db.prepare('SELECT payload FROM legacy_peer_task_sessions ORDER BY id').iterate()) {
          yield detail(session(JSON.parse(String(row.payload)), nodeId))
        }
      },
      session: (id: string) => {
        if (!peerNodeId.test(id)) throw new ServiceError(400, '旧版节点任务会话编号无效')
        const row = db.prepare('SELECT payload FROM legacy_peer_task_sessions WHERE id=?').get(id)
        if (!row) throw new ServiceError(404, '旧版节点任务会话不存在')
        return detail(session(JSON.parse(String(row.payload)), nodeId))
      },
      turn: (id: string) => {
        if (!peerNodeId.test(id)) throw new ServiceError(400, '旧版节点任务轮次编号无效')
        const row = db.prepare('SELECT session,payload FROM legacy_peer_task_turns WHERE id=?').get(id)
        if (!row) throw new ServiceError(404, '旧版节点任务轮次不存在')
        return turn(JSON.parse(String(row.payload)), String(row.session))
      },
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}
