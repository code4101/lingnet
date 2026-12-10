import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { keyOf, type Harness } from '../src/domain.ts'
import { legacyPeerTaskSelection, peerTaskFolder, type LegacyPeerTakeover } from './peer-task-queue.ts'

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return null
  try { return JSON.parse(value) } catch { throw new Error('节点任务对账候选 JSON 无效') }
}
const serialized = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown

function matches(actual: unknown, expected: unknown, category: string, id = '') {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`节点任务对账不符（${category}）${id ? ' ' + id : ''}`)
}

/** Compare a candidate's actual rows with the plan rebuilt from the source archive. */
export function auditPeerTakeoverProjection(db: DatabaseSync, plans: Iterable<LegacyPeerTakeover>) {
  const session = db.prepare('SELECT * FROM peer_task_sessions WHERE id=?')
  const turn = db.prepare(`SELECT t.*, r.session AS receipt_session, r.fingerprint AS receipt_fingerprint,
    l.request_id, l.snapshot, q.session AS queued_session, q.state, q.text, q.created AS queue_created,
    q.error, q.sandbox, q.attachments, q.supplier, q.approval_actor, q.approval_shared, q.codex_plan,
    qm.model, qm.effort, qm.effort_override, a.data AS attempt, a.due,
    m.parent, m.state AS merge_state, g.turn AS guidance_parent
    FROM peer_task_turns t JOIN receipts r ON r.id=t.id JOIN peer_task_legacy_receipts l ON l.turn=t.id
    LEFT JOIN queue q ON q.id=t.id LEFT JOIN queue_models qm ON qm.item=t.id
    LEFT JOIN native_attempts a ON a.id=t.id LEFT JOIN peer_task_merges m ON m.turn=t.id
    LEFT JOIN queue_steered_messages g ON g.message=t.id WHERE t.id=?`)
  const workspace = db.prepare(`SELECT s.key,s.id,s.ai,s.name,s.folder,s.updated,s.parent,s.archived,n.native_id,n.reported_usage,n.supplier
    FROM sessions s LEFT JOIN native_threads n ON n.session=s.key WHERE s.key=?`)
  const messages = db.prepare('SELECT id,role,text,model,created,attachments,usage FROM messages WHERE session=? ORDER BY seq')
  const deliveryOrder = db.prepare('SELECT q.id FROM queue q JOIN peer_task_turns t ON t.id=q.id WHERE t.session=? ORDER BY q.seq')
  let sessions = 0, turns = 0, workspaces = 0, threads = 0, queued = 0, merged = 0, checkpoints = 0, modelPins = 0, messagesChecked = 0

  for (const plan of plans) {
    const key = (ai: Harness) => keyOf({ ai, id: plan.id })
    const runtimes = new Set<Harness>(plan.turns.map(row => row.runtime))
    const anchor = runtimes.values().next().value ?? 'codex'
    runtimes.add(anchor)
    const row = session.get(plan.id)
    matches(row && [row.workspace_session, row.title, decoded(row.requester), row.created, row.updated],
      [key(anchor), plan.title, plan.requester, plan.created, plan.updated], '会话归属', plan.id)
    sessions++

    const history = new Map([...runtimes].map(ai => [ai, [] as unknown[][]]))
    const mergedParents = new Set(plan.turns.flatMap(entry => entry.merge ? [entry.merge.parent] : []))
    const order: string[] = []
    for (const expected of plan.turns) {
      const { id, state, snapshot, runtime, model, requestId, created, started, attempt, merge } = expected
      const actual = turn.get(id)
      const workspaceKey = key(runtime)
      const finished = state === 'completed' || state === 'failed' ? Math.round(Number(snapshot.finished_at ?? snapshot.updated_at) * 1000) : null
      const request = serialized({ requester: snapshot.requester, request_type: snapshot.request_type, instruction: snapshot.instruction,
        context: snapshot.context, runtime, model })
      matches(actual && [actual.session, actual.receipt_session, actual.fingerprint, actual.receipt_fingerprint, actual.request_id,
        actual.created, actual.started, actual.finished, decoded(actual.request), decoded(actual.result), decoded(actual.snapshot)],
      [plan.id, workspaceKey, 'legacy-peer-task', 'legacy-peer-task', requestId, created, started, finished,
        request, finished === null ? null : { status: state }, serialized(snapshot)], '轮次和回执', id)
      turns++

      const shouldQueue = state === 'pending' || state === 'uncertain'
      const error = state !== 'uncertain' ? '' : legacyPeerTaskSelection(snapshot).runnable ? '旧轮次送达待核对' : '旧运行器或模型未确认'
      matches(actual!.queued_session === null ? null : [actual!.queued_session, actual!.state, actual!.text, actual!.queue_created,
        actual!.error, actual!.sandbox, decoded(actual!.attachments), actual!.supplier, actual!.approval_actor, actual!.approval_shared,
        actual!.codex_plan, actual!.model, actual!.effort, actual!.effort_override],
      shouldQueue ? [workspaceKey, state, snapshot.instruction, created, error, runtime === 'codex' ? 'read-only' : null,
        [], null, null, 0, 0, model, null, model ? 0 : null] : null,
      '待投递状态', id)
      matches([actual!.parent, actual!.merge_state, actual!.guidance_parent], merge ? [merge.parent, 'accepted', merge.parent] : [null, null, null],
        '并入关系', id)
      matches([decoded(actual!.attempt), actual!.due], attempt ? [serialized(attempt), attempt.dueAt] : [null, null], '原生检查点', id)
      if (shouldQueue) { order.push(id); queued++ }
      if (shouldQueue && model) modelPins++
      if (merge) merged++
      if (attempt) checkpoints++

      const expectedMessages = history.get(runtime)!
      if (finished !== null || mergedParents.has(id) || merge) {
        expectedMessages.push([id, 'user', merge?.prompt ?? snapshot.instruction, '', merge ? started ?? created : created, [], null])
      }
      const result = snapshot.result_report as { final_message?: unknown } | null | undefined
      if (finished !== null && !expected.sharedReply && typeof result?.final_message === 'string' && result.final_message) {
        expectedMessages.push([null, 'assistant', result.final_message, model ?? '', finished, [], null])
      }
    }
    matches(deliveryOrder.all(plan.id).map(item => item.id), order, '队列顺序', plan.id)
    for (const ai of runtimes) {
      const workspaceKey = key(ai)
      const native = plan.threads[ai] ?? null
      const actual = workspace.get(workspaceKey)
      matches(actual && [actual.id, actual.ai, actual.name, actual.folder, actual.updated, actual.parent, actual.archived,
        actual.native_id, actual.reported_usage, actual.supplier],
      [plan.id, ai, plan.title, peerTaskFolder(ai), plan.updated, null, 0, native, null, null], '工作区及原生线程', workspaceKey)
      const expectedHistory = history.get(ai)!
      matches(messages.all(workspaceKey).map(message => [message.role === 'assistant' ? null : message.id,
        message.role, message.text, message.model, message.created, decoded(message.attachments), decoded(message.usage)]),
      expectedHistory, '会话正文', workspaceKey)
      messagesChecked += expectedHistory.length
      workspaces++
      if (native) threads++
    }
  }
  const totals = db.prepare(`SELECT
    (SELECT COUNT(*) FROM peer_task_sessions) AS sessions, (SELECT COUNT(*) FROM peer_task_turns) AS turns,
    (SELECT COUNT(*) FROM receipts) AS receipts, (SELECT COUNT(*) FROM peer_task_legacy_receipts) AS legacyReceipts,
    (SELECT COUNT(*) FROM sessions) AS workspaces, (SELECT COUNT(*) FROM native_threads) AS threads,
    (SELECT COUNT(*) FROM queue) AS queued, (SELECT COUNT(*) FROM queue_models) AS modelPins,
    (SELECT COUNT(*) FROM native_attempts) AS checkpoints, (SELECT COUNT(*) FROM peer_task_merges) AS merged,
    (SELECT COUNT(*) FROM queue_steered_messages) AS guidance, (SELECT COUNT(*) FROM messages) AS messages,
    ((SELECT COUNT(*) FROM queue_policy) + (SELECT COUNT(*) FROM queue_controls) +
     (SELECT COUNT(*) FROM queue_pauses) + (SELECT COUNT(*) FROM queue_interrupt_guides) +
     (SELECT COUNT(*) FROM peer_task_cancellations)) AS queueOverrides`).get()!
  matches(Object.fromEntries(Object.entries(totals)), { sessions, turns, receipts: turns, legacyReceipts: turns, workspaces, threads,
    queued, modelPins, checkpoints, merged, guidance: merged, messages: messagesChecked, queueOverrides: 0 }, '全量记录')
  return { sessions, turns, workspaces, threads, checkpoints, merged, messages: messagesChecked }
}
