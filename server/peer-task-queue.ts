import type { DatabaseSync } from 'node:sqlite'
import { harnesses, type Harness, type SessionRef } from '../src/domain.ts'
import type { RunResult } from './harness.ts'
import type { PeerPermission } from '../src/peer-device.ts'
import type { NativeAttempt } from './native-recovery.ts'
import { validModelId } from './runtime-model.ts'

export const peerCancellation = '已被请求方取消'
export const peerTaskFolder = (runtime: Harness) => 'peer-tasks-' + runtime

export interface PeerTaskExecution {
  cwd?: string
  idleTimeoutMs: number
  instructions: string
  permission?: PeerPermission
}

export interface PeerTaskAdmission {
  session: SessionRef
  title: string
  requester: { kind: 'device' | 'user' | 'system'; id: string; display_name: string; session: string }
  requestType: 'ask' | 'diagnose' | 'delegate' | 'repair'
  instruction: string
  context: Record<string, unknown>
  fingerprint: string
  model: string | null
  execution?: PeerTaskExecution
}

export interface LegacyPeerTakeover {
  id: string; title: string; requester: PeerTaskAdmission['requester']; created: number; updated: number
  threads: Partial<Record<Harness, string>>
  turns: { id: string; runtime: Harness; model: string | null; requestId: string | null; created: number; started: number | null
    state: 'completed' | 'failed' | 'pending' | 'uncertain' | 'merged'; snapshot: Record<string, unknown>
    attempt?: NativeAttempt; sharedReply?: boolean; merge?: { parent: string; prompt: string } }[]
}

export function legacyPeerTaskSelection(row: Record<string, unknown>) {
  const runtime = harnesses.find(ai => ai === row.runtime)
  const model = validModelId(row.model) ? row.model : null
  return { runtime, model, runnable: !!runtime && (model !== null || row.model == null || row.model === '') }
}

export const peerTaskQueueSchema = `
  CREATE TABLE IF NOT EXISTS peer_task_sessions (
    id TEXT PRIMARY KEY, workspace_session TEXT NOT NULL UNIQUE REFERENCES sessions(key),
    title TEXT NOT NULL, requester TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS peer_task_turns (
    id TEXT PRIMARY KEY REFERENCES receipts(id), session TEXT NOT NULL REFERENCES peer_task_sessions(id),
    fingerprint TEXT NOT NULL, request TEXT NOT NULL, created INTEGER NOT NULL,
    started INTEGER, result TEXT, finished INTEGER
  );
  CREATE INDEX IF NOT EXISTS peer_task_turns_session ON peer_task_turns(session,created);
  CREATE TABLE IF NOT EXISTS peer_task_cancellations (
    turn TEXT PRIMARY KEY REFERENCES peer_task_turns(id), requested INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS peer_task_merges (
    turn TEXT PRIMARY KEY REFERENCES peer_task_turns(id), parent TEXT NOT NULL REFERENCES peer_task_turns(id),
    state TEXT NOT NULL CHECK(state IN ('sending','accepted','unknown'))
  );
  CREATE INDEX IF NOT EXISTS peer_task_merges_parent ON peer_task_merges(parent,state);
  CREATE TABLE IF NOT EXISTS peer_task_legacy_receipts (
    turn TEXT PRIMARY KEY REFERENCES peer_task_turns(id), request_id TEXT UNIQUE, snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS peer_task_takeover (node TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS peer_task_hosted_history (
    session TEXT PRIMARY KEY REFERENCES peer_task_sessions(id),
    native_threads TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS peer_task_hosted_threads (
    workspace_session TEXT PRIMARY KEY REFERENCES sessions(key),
    binding TEXT NOT NULL
  );
`

export function recordPeerTask(db: DatabaseSync, id: string, workspace: string, admission: PeerTaskAdmission, now: number) {
  const { session, title, requester, requestType, instruction, context, fingerprint, model, execution } = admission
  // Keep the first workspace as the anchor. Other runtimes use their own
  // workspace keys under the same public session ID.
  db.prepare(`INSERT INTO peer_task_sessions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,
    requester=CASE WHEN json_extract(excluded.requester,'$.session') <> ''
      THEN json_set(peer_task_sessions.requester,'$.session',json_extract(excluded.requester,'$.session'))
      ELSE peer_task_sessions.requester END`).run(session.id, workspace, title, JSON.stringify(requester), now, now)
  db.prepare('INSERT INTO peer_task_turns (id,session,fingerprint,request,created) VALUES (?,?,?,?,?)')
    .run(id, session.id, fingerprint, JSON.stringify({ requester, request_type: requestType, instruction, context, runtime: session.ai, model,
      ...(execution ? { execution } : {}) }), now)
}

export function peerTaskExecution(db: DatabaseSync, id: string): PeerTaskExecution | undefined {
  const row = db.prepare("SELECT json_extract(request,'$.execution') AS execution FROM peer_task_turns WHERE id=?").get(id)
  return row?.execution ? JSON.parse(String(row.execution)) : undefined
}

export function startPeerTask(db: DatabaseSync, id: string, now: number) {
  db.prepare('UPDATE peer_task_turns SET started=COALESCE(started,?) WHERE id=?').run(now, id)
}

const reportLists = ['findings', 'actions_taken', 'not_verified', 'suggested_next_steps'] as const

function reportListsFrom(value?: Record<string, unknown>) {
  return Object.fromEntries(reportLists.map(key => [key, Array.isArray(value?.[key]) ? value[key] : []]))
}

function replyReport(reply: string) {
  let text = reply.trim()
  const fenced = /^```(?:json)?\s*(\{[\s\S]*\})\s*```$/.exec(text)
  const candidate = fenced?.[1] ?? text
  let payload: Record<string, unknown> | undefined
  if (candidate.startsWith('{')) try {
    const parsed: unknown = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
  } catch { /* Plain or incomplete JSON remains ordinary reply text. */ }
  if (payload && (Object.hasOwn(payload, 'final_message') || Object.hasOwn(payload, 'summary'))) {
    const asText = (value: unknown) => typeof value === 'string' ? value.trim() : JSON.stringify(value)
    // The runtime completed successfully even if its report describes partial work.
    return { status: 'completed', reportStatus: String(payload.status || 'completed'),
      summary: asText(payload.summary || payload.final_message || ''),
      final_message: asText(payload.final_message || payload.summary || ''), ...reportListsFrom(payload) }
  }
  if (fenced && payload) text = JSON.stringify(payload)
  const first = text.split(/\r?\n/).map(line => line.trim().replace(/^[#>*•\s-]+/, '')).find(Boolean)
  const chars = Array.from(first ?? '（没有回复文字）')
  const summary = chars.length > 120 ? chars.slice(0, 119).join('') + '…' : chars.join('')
  return { status: 'completed', summary, final_message: text }
}

export function peerTaskSuccessReport(result: RunResult) {
  const usage = result.usage
  return { ...replyReport(result.text), ...(usage ? { usage: { input_tokens: usage.input, output_tokens: usage.output,
    cached_input_tokens: usage.cachedInput, cache_write_input_tokens: usage.cacheWriteInput, cost_usd: usage.usd } } : {}) }
}

export function publicPeerTaskReport(result: Record<string, unknown> | null) {
  if (!result) return null
  const { reportStatus, ...report } = result
  return { ...report, status: reportStatus ?? result.status }
}

export function completePeerTask(db: DatabaseSync, id: string, result: RunResult | { error: string }, now: number) {
  if (!db.prepare('SELECT 1 FROM peer_task_turns WHERE id=? AND finished IS NULL').get(id)) return
  const report = 'text' in result ? peerTaskSuccessReport(result)
    : { status: 'failed', summary: result.error, final_message: '执行失败：' + result.error, ...reportListsFrom() }
  const status = db.prepare(`UPDATE peer_task_turns SET result=?,finished=? WHERE finished IS NULL AND
    (id=? OR id IN (SELECT turn FROM peer_task_merges WHERE parent=? AND state='accepted'))`)
    .run(JSON.stringify(report), now, id, id)
  if (status.changes) db.prepare('UPDATE peer_task_sessions SET updated=? WHERE id=(SELECT session FROM peer_task_turns WHERE id=?)').run(now, id)
}

export function peerTaskTurn(db: DatabaseSync, id: string) {
  const row = db.prepare(`SELECT t.*,q.state,q.error,c.requested AS cancel_requested,m.parent,m.state AS merge_state,
    parent.request AS parent_request,parentq.state AS parent_state,parentq.error AS parent_error,
    legacy.snapshot AS legacy_snapshot FROM peer_task_turns t
    LEFT JOIN queue q ON q.id=t.id LEFT JOIN peer_task_cancellations c ON c.turn=t.id
    LEFT JOIN peer_task_merges m ON m.turn=t.id LEFT JOIN peer_task_turns parent ON parent.id=m.parent
    LEFT JOIN queue parentq ON parentq.id=m.parent LEFT JOIN peer_task_legacy_receipts legacy ON legacy.turn=t.id WHERE t.id=?`).get(id)
  if (!row) return
  const { execution: _private, ...request } = JSON.parse(String(row.request)) as { runtime: Harness; requester: PeerTaskAdmission['requester'];
    request_type: PeerTaskAdmission['requestType']; instruction: string; context: PeerTaskAdmission['context']; model: string | null;
    execution?: PeerTaskExecution }
  const result = row.result ? JSON.parse(String(row.result)) : null
  const { reportStatus, ...report } = result ?? {}
  const merged = row.merge_state === 'accepted'
  const sending = row.merge_state === 'sending'
  const state = merged ? row.parent_state : row.state
  const status = result ? result.status : sending || state === 'running' ? 'running' : state === 'pending' ? 'pending' : 'failed'
  const review = !result && !sending && (state === 'uncertain' || state == null)
  const created = Number(row.created) / 1000
  const finished = row.finished == null ? null : Number(row.finished) / 1000
  const started = row.started == null ? null : Number(row.started) / 1000
  const cancellation = row.cancel_requested != null
  const error = result ? result.status === 'failed' ? result.summary : null : review
    ? cancellation ? '取消结果待核对' : '任务送达状态待核对' : (merged ? row.parent_error : row.error) || null
  const stage = result?.status === 'failed' && result.summary === peerCancellation ? '已取消'
    : cancellation && !result ? review ? '取消待核对' : '正在停止' : sending ? '正在并入'
    : review ? '待核对' : merged ? result ? '随并入的一轮' + (status === 'completed' ? '完成' : '失败')
      : error || '已并入正在执行的一轮' : row.error || ''
  const parent = merged ? JSON.parse(String(row.parent_request)) as typeof request : undefined
  const legacy = row.legacy_snapshot ? JSON.parse(String(row.legacy_snapshot)) as Record<string, unknown> : undefined
  const preserved = legacy && (legacy.status === 'completed' || legacy.status === 'failed') ? legacy
    : legacy && !legacyPeerTaskSelection(legacy).runnable ? { runtime: legacy.runtime, model: legacy.model } : undefined
  return { ...request, ...(parent ? { runtime: parent.runtime, model: parent.model,
    context: { ...request.context, merged_into: row.parent } } : {}), role: 'requester', queue_task_id: null, id, session_id: String(row.session),
    status, stage: status, stage_label: stage, heartbeat_at: finished ?? started,
    result_report: result ? { ...report, status: reportStatus ?? result.status } : null,
    error_message: error, created_at: created, started_at: started, finished_at: finished, updated_at: finished ?? started ?? created,
    ...preserved }
}

export function peerTaskSession(db: DatabaseSync, id: string, nodeId: string, history = false) {
  const row = db.prepare('SELECT * FROM peer_task_sessions WHERE id=?').get(id)
  if (!row) return
  const ids = db.prepare('SELECT id FROM peer_task_turns WHERE session=? ORDER BY rowid DESC ' + (history ? '' : 'LIMIT 1')).all(id)
  const last = ids[0] ? peerTaskTurn(db, String(ids[0].id)) : undefined
  const requester = JSON.parse(String(row.requester))
  return { id, local_device_id: nodeId, peer_device_id: requester.id, peer_name: requester.display_name,
    requester_kind: requester.kind, peer_ref: requester.session, title: String(row.title), status: last?.status ?? 'pending',
    last_turn_id: last?.id ?? null, created_at: Number(row.created) / 1000, updated_at: Number(row.updated) / 1000,
    ...(history ? { turns: ids.reverse().map(turn => peerTaskTurn(db, String(turn.id))) } : {}) }
}

export function listPeerTaskSessions(db: DatabaseSync, nodeId: string, limit: number) {
  return db.prepare('SELECT id FROM peer_task_sessions ORDER BY updated DESC,id LIMIT ?').all(limit)
    .map(row => peerTaskSession(db, String(row.id), nodeId))
}
