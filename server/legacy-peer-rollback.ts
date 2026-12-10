import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { openLegacyPeerTasks } from './legacy-peer-tasks.ts'
import { publicPeerTaskTurn } from './peer-task-archive.ts'
import { peerTaskSession, peerTaskSuccessReport, publicPeerTaskReport } from './peer-task-queue.ts'
import { peerNodeId } from './peer-identity.ts'
import { verifyWorkspace } from './storage-snapshot.ts'
import type { RunResult } from './harness.ts'

const terminalFormat = 'lingnet-peer-task-rollback-v1'
const queueFormat = 'lingnet-peer-task-rollback-v2'
const continuationFormat = 'lingnet-peer-task-rollback-v3'
const supported = new Set(['codex', 'claude-code'])
const terminal = (status: unknown) => status === 'completed' || status === 'failed'
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const defined = (row: Row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined))
type Row = Record<string, unknown>
interface SessionState { session: Row; turns: Row[] }
interface RecordedAnswer { answer: RunResult; finished: number; parent: string; runtime: string }
interface Continuation { id: string; nativeId: string; children: string[]; guidance: string[] }

function savedAnswer(row: Row, capturedAt: number) {
  if (typeof row.attempt !== 'string' || !row.peer || !supported.has(String(row.ai)) ||
    !['pending', 'running', 'uncertain'].includes(String(row.state)) || row.finished !== null || row.result !== null ||
    typeof row.started !== 'number') return
  let attempt: Row
  try { attempt = object(JSON.parse(row.attempt)) } catch { throw new Error('回切原生检查点格式无效 ' + row.id) }
  const answer = object(attempt.final)
  if (attempt.accepted !== true || typeof attempt.nativeId !== 'string' || !/^[a-z0-9][\w-]{1,99}$/i.test(attempt.nativeId) ||
    answer.nativeId !== attempt.nativeId || typeof answer.text !== 'string' || !answer.text.trim() ||
    typeof answer.model !== 'string' || !answer.model.trim()) return
  const at = typeof attempt.finalAt === 'number' && Number.isSafeInteger(attempt.finalAt) && attempt.finalAt > 0 &&
    attempt.finalAt <= capturedAt ? attempt.finalAt : capturedAt
  return { answer: answer as unknown as RunResult, finished: Math.max(row.started, at) / 1000,
    parent: String(row.id), runtime: String(row.ai) }
}

function dispatchableQueue(db: DatabaseSync, capturedAt: number) {
  const rows = db.prepare(`SELECT q.id,q.state,q.text,s.ai,s.archived,q.attachments,q.sandbox,q.supplier,q.approval_actor,q.approval_shared,q.codex_plan,
    t.id AS peer,t.session AS peer_session,t.started,t.finished,t.result,m.id AS delivered,a.data AS attempt,cm.item AS control,p.item AS policy,
    pause.session AS paused, EXISTS(SELECT 1 FROM queue_interrupt_guides guide WHERE guide.session=q.session) AS guided,
    cmode.effort, cmode.model AS model_pin,
    json_extract(t.request,'$.model') AS request_model, json_extract(t.request,'$.instruction') AS instruction, c.turn AS cancelled,
    EXISTS(SELECT 1 FROM peer_task_merges merge WHERE merge.turn=q.id OR merge.parent=q.id) AS merged
    FROM queue q JOIN sessions s ON s.key=q.session LEFT JOIN peer_task_turns t ON t.id=q.id
    LEFT JOIN messages m ON m.id=q.id LEFT JOIN native_attempts a ON a.id=q.id
    LEFT JOIN queue_controls cm ON cm.item=q.id LEFT JOIN queue_policy p ON p.item=q.id
    LEFT JOIN queue_pauses pause ON pause.session=q.session
    LEFT JOIN queue_models cmode ON cmode.item=q.id LEFT JOIN peer_task_cancellations c ON c.turn=q.id ORDER BY q.seq`).all()
  const ready = new Set<string>()
  const continuations = new Map<string, Continuation>()
  const following = new Map<string, string>()
  const finals = new Map<string, RecordedAnswer>()
  const followers = db.prepare(`SELECT m.turn,m.state,t.session,t.started,t.finished,msg.text,msg.attachments FROM peer_task_merges m
    JOIN peer_task_turns t ON t.id=m.turn LEFT JOIN queue_steered_messages g ON g.turn=m.parent AND g.message=m.turn
    LEFT JOIN messages msg ON msg.id=g.message WHERE m.parent=? ORDER BY msg.seq`)
  for (const row of rows) {
    const final = savedAnswer(row, capturedAt)
    if (final) {
      for (const child of followers.all(final.parent)) {
        if (child.state !== 'accepted' || child.session !== row.peer_session || typeof child.started !== 'number') {
          throw new Error('回切前须核对并入请求 ' + child.turn)
        }
        if (child.finished === null) {
          final.finished = Math.max(final.finished, child.started / 1000)
          finals.set(String(child.turn), final)
        }
      }
      finals.set(final.parent, final)
      continue
    }
    if (!row.peer || row.finished !== null || row.result !== null || row.control || row.policy || row.paused || row.guided || row.cancelled ||
      row.archived || row.attachments !== '[]' || row.supplier || row.effort || row.approval_actor || row.approval_shared || row.codex_plan ||
      row.text !== row.instruction || !row.model_pin || row.model_pin !== row.request_model || !supported.has(String(row.ai)) ||
      (row.ai === 'codex' ? row.sandbox !== 'read-only' : row.sandbox !== null)) {
      throw new Error('回切前须处理候选中的待投递队列 ' + row.id)
    }
    const id = String(row.id)
    if (row.state === 'pending' && row.started === null && !row.delivered && row.attempt === null && !row.merged) {
      ready.add(id)
      continue
    }
    const checkpoint = typeof row.attempt === 'string' ? object(JSON.parse(row.attempt)) : {}
    if (['pending', 'running'].includes(String(row.state)) && row.delivered && typeof row.started === 'number' && checkpoint.accepted === true &&
      !checkpoint.final && typeof checkpoint.nativeId === 'string' && /^[a-z0-9][\w-]{1,99}$/i.test(checkpoint.nativeId) &&
      !checkpoint.modelBlocked && !checkpoint.channel) {
      const entry: Continuation = { id, nativeId: checkpoint.nativeId, children: [], guidance: [] }
      for (const child of followers.all(id)) {
        if (child.finished !== null) continue
        if (child.state !== 'accepted' || child.session !== row.peer_session || typeof child.started !== 'number' ||
          typeof child.text !== 'string' || child.attachments !== '[]') throw new Error('回切前须核对并入请求 ' + child.turn)
        const childId = String(child.turn)
        entry.children.push(childId)
        following.set(childId, id)
        if (checkpoint.restoreQueuedGuidance === true) entry.guidance.push(child.text)
      }
      continuations.set(id, entry)
      ready.add(id)
      continue
    }
    throw new Error('回切前须处理候选中的待投递队列 ' + row.id)
  }
  return { ready, finals, continuations, following }
}

function project(db: DatabaseSync, id: string, node: string, queue: ReturnType<typeof dispatchableQueue>, old?: SessionState): SessionState {
  const detail = peerTaskSession(db, id, node, true)!
  const { turns, ...summary } = detail
  const threads: Row = { ...object(old?.session.runtime_threads) }
  for (const row of db.prepare(`SELECT s.ai,n.native_id FROM native_threads n JOIN sessions s ON s.key=n.session WHERE s.id=?`).all(id)) {
    if (!supported.has(String(row.ai))) throw new Error('回切旧版无法续接该运行器 ' + id)
    threads[String(row.ai)] = row.native_id
  }
  const previous = new Map(old?.turns.map(turn => [turn.id, turn]))
  const restoredThreads = new Set<string>()
  const current = turns!.map(turn => {
    const final = turn && queue.finals.get(turn.id)
    if (!turn || !(final || queue.ready.has(turn.id) || queue.following.has(turn.id) || (terminal(turn.status) && turn.result_report))) {
      throw new Error('回切前须结算或核对节点任务 ' + (turn?.id ?? id))
    }
    const prior = previous.get(turn.id)
    if (prior && terminal(prior.status)) {
      if (!isDeepStrictEqual(defined(turn), defined(publicPeerTaskTurn(prior)))) throw new Error('回切快照的旧终态回执已变化 ' + turn.id)
      return prior
    }
    if (!supported.has(String(turn.runtime))) throw new Error('回切旧版不支持该轮次运行器 ' + turn.id)
    if (prior && ['instruction', 'requester', 'request_type', 'context'].some(key =>
      !isDeepStrictEqual(prior[key], (turn as Row)[key]))) throw new Error('回切快照的旧任务内容已变化 ' + turn.id)
    if (final) {
      if (turn.runtime !== final.runtime || (turn.id === final.parent && restoredThreads.has(final.runtime))) {
        throw new Error('回切原生检查点与会话线程冲突 ' + turn.id)
      }
      if (turn.id === final.parent) {
        threads[final.runtime] = final.answer.nativeId
        restoredThreads.add(final.runtime)
      }
      return { ...turn, created_at: prior?.created_at ?? turn.created_at, started_at: prior?.started_at ?? turn.started_at,
        model: turn.model ?? final.answer.model,
        status: 'completed', stage: 'completed', stage_label: turn.id === final.parent ? '已完成' : '随并入的一轮完成',
        result_report: publicPeerTaskReport(peerTaskSuccessReport(final.answer)), error_message: null,
        heartbeat_at: final.finished, finished_at: final.finished, updated_at: final.finished }
    }
    const continuation = queue.continuations.get(turn.id)
    const parent = queue.following.get(turn.id)
    if (continuation || parent) {
      if (continuation) {
        if (restoredThreads.has(turn.runtime)) throw new Error('回切原生检查点与会话线程冲突 ' + turn.id)
        threads[turn.runtime] = continuation.nativeId
        restoredThreads.add(turn.runtime)
      }
      return { ...turn, created_at: prior?.created_at ?? turn.created_at, started_at: prior?.started_at ?? turn.started_at,
        status: 'pending', stage: 'pending', stage_label: parent ? '回切后随主轮续接' : '回切后待原线程续接',
        result_report: {}, error_message: null, heartbeat_at: null, finished_at: null }
    }
    if (queue.ready.has(turn.id)) {
      const context = object(turn.context)
      const oldStarted = prior && (prior.status !== 'pending' || prior.stage !== 'pending' || prior.started_at !== null ||
        prior.heartbeat_at !== null || prior.finished_at !== null || prior.error_message !== null ||
        Object.keys(object(prior.result_report)).length > 0)
      if (oldStarted || Object.hasOwn(context, '_lingnet_resumes') || Object.hasOwn(context, 'merged_into')) {
        throw new Error('回切无法证明旧轮次从未投递 ' + turn.id)
      }
      return { ...turn, created_at: prior?.created_at ?? turn.created_at, stage_label: '回切后待首次投递',
        result_report: {} }
    }
    return prior ? { ...turn, created_at: prior.created_at, started_at: prior.started_at ?? turn.started_at } : turn
  })
  const ids = new Set(current.map(turn => turn.id))
  if (old?.turns.some(turn => !ids.has(turn.id))) throw new Error('回切快照缺少旧轮次 ' + id)
  const last = current.at(-1)
  const parent = typeof last?.id === 'string' ? queue.following.get(last.id) ?? queue.finals.get(last.id)?.parent : undefined
  const lastRuntime = (parent ? current.find(turn => turn.id === parent) : last)?.runtime
  const runtime = typeof lastRuntime === 'string' ? lastRuntime : ''
  const unchanged = old && isDeepStrictEqual(current, old.turns) && isDeepStrictEqual(threads, object(old.session.runtime_threads))
  if (unchanged) return old
  const updatedAt = current.reduce((latest, turn) => Math.max(latest, Number(turn.updated_at) || 0), summary.updated_at)
  return { session: { ...summary, status: last?.status ?? summary.status, updated_at: updatedAt,
    runtime_threads: threads, runtime_thread_id: threads[runtime] ?? old?.session.runtime_thread_id ?? null }, turns: current }
}

/** Export a delta from a frozen, task-only takeover backup. The old node applies it offline. */
export async function exportLegacyPeerRollback(archivePath: string, backupPath: string, output: string, sourceStopped: boolean) {
  if (!sourceStopped) throw new Error('需要确认 LingNet 节点已停止接待和执行')
  const backup = await verifyWorkspace(backupPath)
  if (backup.mode !== 'native') throw new Error('回切需要原生工作区备份')
  const capturedAt = backup.capturedAt ?? Math.round((await lstat(join(backupPath, 'manifest.json'))).mtimeMs)
  const archive = await openLegacyPeerTasks(archivePath)
  try {
    const db = new DatabaseSync(join(backupPath, 'workspace.sqlite'), { readOnly: true })
    try {
      const node = archive.evidence.nodeId
      if (!peerNodeId.test(node) || archive.evidence.requestConflicts ||
        db.prepare('SELECT node FROM peer_task_takeover').get()?.node !== node) throw new Error('回切来源节点身份或回执冲突')
      const queue = dispatchableQueue(db, capturedAt)
      const { ready, finals, continuations } = queue
      const oldSessions = new Map([...archive.sessions()].map(({ turns, ...session }) => [session.id, { session, turns }]))
      const current = new Set<string>()
      const changes: { before: SessionState | null; after: SessionState }[] = []
      for (const row of db.prepare('SELECT id FROM peer_task_sessions ORDER BY id').iterate()) {
        const id = String(row.id)
        const before = oldSessions.get(id) ?? null
        const after = project(db, id, node, queue, before ?? undefined)
        current.add(id)
        if (after !== before) {
          if (before && !Object.hasOwn(before.session, 'runtime_threads')) throw new Error('回切需要旧节点完整的原生线程导出 ' + id)
          changes.push({ before, after })
        }
      }
      for (const id of oldSessions.keys()) if (!current.has(id)) throw new Error('回切需要包含完整旧节点快照 ' + id)
      const payload = JSON.stringify({ format: continuations.size ? continuationFormat : ready.size ? queueFormat : terminalFormat, node,
        sourceSha256: archive.sourceSha256, backupSha256: backup.sha256, changes, ...(ready.size ? { ready: [...ready] } : {}),
        ...(continuations.size ? { continuations: [...continuations.values()] } : {}) })
      if (Buffer.byteLength(payload) > 128 * 1024 * 1024) throw new Error('节点任务回切包超过 128 MiB')
      await writeFile(output, payload, { flag: 'wx', mode: 0o600 })
      return { nodeId: node, sessions: changes.length, turns: changes.reduce((count, entry) => count + entry.after.turns.length, 0),
        ...(ready.size ? { ready: ready.size } : {}), ...(finals.size ? { recoveredFinals: finals.size } : {}),
        ...(continuations.size ? { resuming: continuations.size } : {}) }
    } finally { db.close() }
  } finally { archive.close() }
}
