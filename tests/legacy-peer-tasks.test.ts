import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openLegacyPeerTasks, stageLegacyPeerTasks, stageLegacyPeerTaskStream } from '../server/legacy-peer-tasks.ts'
import { auditLegacyPeerNativeThreads, auditLegacyPeerTakeover, planLegacyPeerThreadBindings, stageLegacyPeerNativeThreads, stageLegacyPeerTakeover,
  verifyLegacyPeerTakeover } from '../server/legacy-peer-task-takeover.ts'
import { exportLegacyPeerRollback } from '../server/legacy-peer-rollback.ts'
import { admitPeerTask } from '../server/peer-task-intake.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, workspaceFileDigest } from '../server/storage-snapshot.ts'

const token = 'legacy-archive-fixture'
const node = 'old-peer'
const timestamp = 1_793_000_000.25

function task(id: string, session_id: string, status = 'completed') {
  return { id, session_id, status, instruction: '检查隔离状态', requester: { id: 'sender', kind: 'device', session: 'origin' },
    created_at: timestamp, updated_at: timestamp + 1, request_type: 'ask', model: 'gpt-fixture', runtime: 'codex',
    context: { request_id: 'same-receipt', _lingnet: { origin: 'sender', hops: 1 } },
    result_report: status === 'completed' ? { final_message: '原始回执', usage: { input_tokens: 12 } } : {} }
}

function batch<T extends { id: string; status: string }>(id: string, turns: T[]) {
  return { id, local_device_id: node, peer_device_id: 'sender', peer_name: '隔离发起方', title: '历史任务 ' + id,
    created_at: timestamp, updated_at: timestamp + 1, status: turns.at(-1)?.status ?? 'pending',
    last_turn_id: turns.at(-1)?.id ?? null, turns }
}

test('thread census distinguishes missing, conflicting and copied Claude records in settled node history', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-native-threads-'))
  const archive = join(scratch.path, 'archive')
  const source = join(scratch.path, 'old')
  const installed = join(scratch.path, 'current')
  const staging = join(scratch.path, 'new')
  const otherProject = join(scratch.path, 'other-project')
  mkdirSync(otherProject)
  const ids = [1, 2, 3, 4].map(id => `f000000${id}-aaaa-bbbb-cccc-abcdef000000`)
  const file = (root: string, id: string) => join(root, 'projects', 'local-project', id + '.jsonl')
  for (const root of [source, installed]) mkdirSync(join(root, 'projects', 'local-project'), { recursive: true })
  const transcript = (id: string, text = 'original') => JSON.stringify({ type: 'user', sessionId: id,
    cwd: id === ids[2] ? otherProject : scratch.path,
    uuid: '20000000-aaaa-bbbb-cccc-abcdef000000', message: { role: 'user', content: text } }) + '\n'
  for (const id of ids.slice(0, 3)) writeFileSync(file(source, id), transcript(id))
  writeFileSync(file(installed, ids[0]!), transcript(ids[0]!))
  writeFileSync(file(installed, ids[1]!), transcript(ids[1]!, 'unrelated'))
  const frames: object[] = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: node }]
  for (const [index, id] of ids.entries()) {
    const session = 'archive-session-' + index
    const row = { ...task('turn-' + index, session), runtime: 'claude-code', context: {} }
    const { turns: _entries, ...summary } = batch(session, [row])
    frames.push({ type: 'session', row: { ...summary, runtime_threads: { 'claude-code': id } } }, { type: 'turn', row })
  }
  frames.push({ type: 'end', sessions: 4, turns: 4 })
  await stageLegacyPeerTaskStream(new Response(frames.map(row => JSON.stringify(row) + '\n').join('')).body!, node, archive)
  const env = { LINGNET_PEER_LEGACY_CLAUDE_HOME: source, LINGNET_CLAUDE_HOME: installed }
  const audit = await auditLegacyPeerNativeThreads(archive, env)
  assert.deepEqual(audit.byRuntime['claude-code'], { threads: 4, installed: 1, restorable: 1, missing: 1, unverified: 1, unconfigured: 0 })
  const sealed = await openLegacyPeerTasks(archive)
  try {
    const plan = await planLegacyPeerThreadBindings(sealed, node, source, installed, scratch.path, AbortSignal.timeout(3_000))
    assert.deepEqual({ references: plan.references, missing: plan.missing, unverified: plan.unverified, workdirMismatch: plan.workdirMismatch },
      { references: 4, missing: 1, unverified: 1, workdirMismatch: 1 })
    assert.deepEqual(plan.bindings.map(binding => [binding.session, binding.transcript.target.id]), [['archive-session-0', ids[0]]])
    const repeated = await planLegacyPeerThreadBindings(sealed, node, source, installed, scratch.path, AbortSignal.timeout(3_000),
      (_, target) => target.id === ids[1])
    assert.deepEqual(repeated.bindings.map(binding => binding.transcript.target.id), ids.slice(0, 2))
    assert.equal(repeated.unverified, 0)
  } finally { sealed.close() }
  const restored = await stageLegacyPeerNativeThreads(archive, staging, env)
  assert.equal(restored.staged, 3)
  assert.equal(readFileSync(file(join(staging, 'claude-code'), ids[1]!), 'utf8'), transcript(ids[1]!))
  assert.equal(readFileSync(file(installed, ids[1]!), 'utf8'), transcript(ids[1]!, 'unrelated'))
  await assert.rejects(stageLegacyPeerNativeThreads(archive, staging, env), /目录已存在/)
})

test('rollback settles a recorded final and its accepted merges without dispatching either', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-rollback-final-'))
  const archive = join(scratch.path, 'archive')
  const candidate = join(scratch.path, 'candidate')
  const frozen = join(scratch.path, 'backup')
  const bundle = join(scratch.path, 'bundle.json')
  const sessionId = 'final-rollback-session'
  const { turns: _empty, ...summary } = batch(sessionId, [])
  const frames = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: node },
    { type: 'session', row: { ...summary, runtime_threads: {} } }, { type: 'end', sessions: 1, turns: 0 }]
  const source = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    .end(frames.map(frame => JSON.stringify(frame) + '\n').join(''))).listen(0, '127.0.0.1')
  await once(source, 'listening')
  try {
    const address = source.address()
    assert.ok(address && typeof address === 'object')
    await stageLegacyPeerTasks('http://127.0.0.1:' + address.port, token, node, archive)
  } finally {
    const stopped = new Promise<void>(resolve => source.close(() => resolve()))
    source.closeAllConnections()
    await stopped
  }
  await stageLegacyPeerTakeover(archive, undefined, candidate, true)
  const file = join(candidate, databaseName('native'))
  const repo = new Repository(file, false, false, true)
  let primary = '', merged = ''
  try {
    const admit = (id: string) => admitPeerTask(repo, node, { defaultRuntime: 'codex',
      catalog: () => ({ models: ['gpt-fixture'], defaultModel: 'gpt-fixture' }) },
    { requester: { id: 'sender' }, instruction: id, model: 'gpt-fixture', context: { request_id: id } }, sessionId).turnId
    primary = admit('primary-request')
    const work = repo.claim()!
    assert.equal(work.item.id, primary)
    merged = admit('merged-request')
    assert.ok(repo.beginPeerMerge(merged, primary))
    repo.finishPeerMerge(merged, 'accepted', '已送达的补充')
    repo.saveNativeAttempt(primary, { ...work.attempt!, accepted: true, nativeId: 'saved-thread',
      final: { nativeId: 'saved-thread', model: 'gpt-fixture', text: '已保存答复', usage: { input: 40 } } })
  } finally { repo.close() }
  const backup = await backupWorkspace('native', candidate, frozen)
  assert.equal((await exportLegacyPeerRollback(archive, frozen, bundle, true)).recoveredFinals, 2)
  const after = JSON.parse(readFileSync(bundle, 'utf8')).changes[0].after
  assert.deepEqual(after.session.runtime_threads, { codex: 'saved-thread' })
  assert.equal(after.session.status, 'completed')
  assert.deepEqual(after.turns.map((row: { id: string; status: string }) => [row.id, row.status]), [[primary, 'completed'], [merged, 'completed']])
  assert.deepEqual(after.turns[0].result_report, after.turns[1].result_report)
  assert.equal(after.turns[1].result_report.usage.input_tokens, 40)
  assert.equal(after.turns[1].context.merged_into, primary)
  assert.equal(after.turns[0].finished_at, after.turns[1].finished_at)
  assert.equal(after.turns[0].finished_at, backup.capturedAt / 1000)
  const conflicting = new Repository(file, false, false, true)
  try {
    conflicting.saveNativeAttempt(primary, { nativeId: 'saved-thread', phase: 'original', accepted: true,
      retries: 0, generation: 0, dueAt: 0, restoreQueuedGuidance: true })
  } finally { conflicting.close() }
  const inFlight = join(scratch.path, 'inflight-backup')
  const continuation = join(scratch.path, 'continuation.json')
  await backupWorkspace('native', candidate, inFlight)
  assert.equal((await exportLegacyPeerRollback(archive, inFlight, continuation, true)).resuming, 1)
  const resumable = JSON.parse(readFileSync(continuation, 'utf8'))
  assert.deepEqual(resumable.ready, [primary])
  assert.deepEqual(resumable.continuations, [{ id: primary, nativeId: 'saved-thread', children: [merged],
    guidance: ['已送达的补充'] }])
  assert.deepEqual(resumable.changes[0].after.turns.map((row: { id: string; status: string }) => [row.id, row.status]),
    [[primary, 'pending'], [merged, 'pending']])
  const mismatched = new Repository(file, false, false, true)
  try {
    mismatched.saveNativeAttempt(primary, { nativeId: 'different-thread', phase: 'original', accepted: true,
      retries: 0, generation: 0, dueAt: 0, final: { nativeId: 'saved-thread', model: 'gpt-fixture', text: '不匹配的答复' } })
  } finally { mismatched.close() }
  const conflictingBackup = join(scratch.path, 'conflicting-backup')
  const refused = join(scratch.path, 'refused.json')
  await backupWorkspace('native', candidate, conflictingBackup)
  await assert.rejects(exportLegacyPeerRollback(archive, conflictingBackup, refused, true), /待投递队列/)
  assert.equal(existsSync(refused), false)
})

test('takeover settles merged receipts from the archived parent and preserves ambiguous delivery', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-merged-takeover-'))
  const archive = join(scratch.path, 'archive')
  const candidate = join(scratch.path, 'candidate')
  const sessionId = 'merged-history'
  const complete = { ...task('merge-parent', sessionId), stage: 'completed', stage_label: '已完成',
    started_at: timestamp, heartbeat_at: timestamp + 2, finished_at: timestamp + 2,
    updated_at: timestamp + 2, error_message: null, context: { request_id: 'main-receipt' } }
  const running = (id: string, parent: string) => ({
    ...task(id, sessionId, 'running'), stage: 'running', stage_label: '已并入正在执行的一轮',
    created_at: timestamp + 1, started_at: timestamp + 1, heartbeat_at: timestamp + 1, finished_at: null,
    result_report: {}, error_message: null, context: { request_id: id + '-receipt', merged_into: parent },
  })
  const child = running('merge-child', complete.id)
  const cancelled = { ...running('merge-cancelled', complete.id), status: 'failed', stage: 'failed', stage_label: '已取消',
    finished_at: timestamp + 1, result_report: { status: 'failed', final_message: '执行失败：已被请求方取消' } }
  const saved = { ...running('merge-saved', complete.id), status: 'completed', stage: 'completed', stage_label: '随并入的一轮已完成',
    heartbeat_at: complete.finished_at, finished_at: complete.finished_at, result_report: complete.result_report }
  const missing = running('merge-orphan', 'unavailable-parent')
  const unrelated = { ...running('merge-unproven', complete.id), stage_label: '调度中' }
  const failed = { ...complete, id: 'merge-failed', status: 'failed', stage: 'failed', stage_label: '执行失败',
    created_at: timestamp + 3, started_at: timestamp + 3, heartbeat_at: timestamp + 5, finished_at: timestamp + 5,
    updated_at: timestamp + 5, error_message: '模型失败', result_report: { status: 'failed', final_message: '执行失败：模型失败' },
    context: { request_id: 'main-failed-receipt' } }
  const failedChild = { ...running('merge-failed-child', failed.id), created_at: timestamp + 4,
    started_at: timestamp + 4, heartbeat_at: timestamp + 4, updated_at: timestamp + 4 }
  const { turns, ...summary } = batch(sessionId, [complete, child, cancelled, saved, missing, unrelated, failed, failedChild])
  const remote = createServer((req, res) => {
    if (req.url !== '/api/lingnet/admin/task-export' || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(404).end()
    const frames = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: node }, { type: 'session', row: summary },
      ...turns.map(row => ({ type: 'turn', row })), { type: 'end', sessions: 1, turns: turns.length }]
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  try {
    const address = remote.address()
    assert.ok(address && typeof address === 'object')
    await stageLegacyPeerTasks('http://127.0.0.1:' + address.port, token, node, archive)
    const staged = await stageLegacyPeerTakeover(archive, undefined, candidate, true)
    assert.deepEqual([staged.history, staged.queued, staged.needsReview], [6, 0, 2])
    await verifyLegacyPeerTakeover(candidate)
    assert.deepEqual((await auditLegacyPeerTakeover(archive, candidate)).audit,
      { sessions: 1, turns: 8, workspaces: 1, threads: 0, checkpoints: 0, merged: 0, messages: 9 })
    const repo = new Repository(join(candidate, databaseName('native')), false, false, true)
    try {
      const childReceipt = repo.legacyPeerTaskReceipt(child.context.request_id)
      assert.equal(childReceipt?.started_at, child.started_at)
      assert.equal(childReceipt?.finished_at, complete.finished_at)
      assert.deepEqual(childReceipt?.result_report, complete.result_report)
      assert.equal(childReceipt?.context.merged_into, complete.id)
      assert.deepEqual(repo.peerTask(failedChild.id)?.result_report, failed.result_report)
      assert.equal(repo.peerTask(failedChild.id)?.error_message, failed.error_message)
      assert.equal(repo.peerTask(cancelled.id)?.stage_label, '已取消')
      assert.equal(repo.peerTask(missing.id)?.stage_label, '待核对')
      assert.equal(repo.peerTask(unrelated.id)?.stage_label, '待核对')
      const messages = repo.conversation({ ai: 'codex', id: sessionId }).messages
      assert.equal(messages.filter(row => row.role === 'assistant' && row.text === complete.result_report.final_message).length, 1)
      assert.ok(messages.some(row => row.id === child.id && row.role === 'user'))
      assert.equal(repo.claim(), undefined)
    } finally { repo.close() }
  } finally {
    const closed = new Promise<void>(resolve => remote.close(() => resolve()))
    remote.closeAllConnections()
    await closed
  }
})

test('execution staging preserves old identifiers and runs only proven untouched work', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-takeover-'))
  const archive = join(scratch.path, 'archive')
  const destination = join(scratch.path, 'native')
  const id = 'existing-session'
  const make = (turnId: string, status: string, started_at: number | null, resumed = false) => ({ ...task(turnId, id, status),
    stage: status, started_at, heartbeat_at: started_at, finished_at: status === 'completed' ? timestamp + 1 : null, error_message: null,
    result_report: status === 'completed' ? task(turnId, id).result_report : {},
    context: { request_id: turnId + '-receipt', ...(resumed ? { _lingnet_resumes: 1 } : {}) } })
  const history = { ...make('old-finished', 'completed', timestamp), model: '' }
  const pending = make('old-unstarted', 'pending', null)
  const running = make('old-running', 'running', timestamp)
  const unclear = make('old-resumed', 'pending', null, true)
  const { turns: _turns, ...summary } = batch(id, [])
  const rows = [history, pending, running, unclear]
  const other = 'independent-session'
  const unsupported = 'late-unknown'
  const empty = 'zz-empty'
  const otherHistory = { ...make('other-finished', 'completed', timestamp), session_id: other }
  const otherPending = { ...make('other-unstarted', 'pending', null), session_id: other }
  const unknown = { ...make('old-no-runtime', 'pending', null), session_id: unsupported, runtime: '' }
  let sameThread = false
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token || req.url !== '/api/lingnet/admin/task-export') return res.writeHead(404).end()
    const otherRuntime = sameThread ? 'codex' : 'claude-code'
    const groups = [
      { ...summary, last_turn_id: unclear.id, runtime_threads: { codex: 'old-native-thread' }, turns: rows },
      { ...batch(other, [otherHistory, otherPending]), runtime_threads: { [otherRuntime]: sameThread ? 'old-native-thread' : 'other-native-thread' },
        turns: [otherHistory, otherPending].map(row => ({ ...row, runtime: otherRuntime })) },
      batch(unsupported, [unknown]), batch(empty, []),
    ]
    const events = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: node },
      ...groups.flatMap(({ turns, ...row }) => [{ type: 'session', row }, ...turns.map(row => ({ type: 'turn', row }))]),
      { type: 'end', sessions: groups.length, turns: rows.length + 3 }]
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(events.map(row => JSON.stringify(row) + '\n').join(''))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    await stageLegacyPeerTasks('http://127.0.0.1:' + address.port, token, node, archive)
    await assert.rejects(stageLegacyPeerTakeover(archive, id, destination, false), /需要确认旧节点/)
    assert.deepEqual(await stageLegacyPeerTakeover(archive, id, destination, true),
      { nodeId: node, sessionId: id, history: 1, queued: 1, needsReview: 2, runtimes: ['codex'] })
    await assert.rejects(stageLegacyPeerTakeover(archive, id, destination, true), { code: 'EEXIST' })
    const full = join(scratch.path, 'full')
    assert.deepEqual(await stageLegacyPeerTakeover(archive, undefined, full, true),
      { nodeId: node, sessions: 4, turns: 7, history: 2, queued: 2, needsReview: 3, runtimes: ['codex', 'claude-code'] })
    const verified = await verifyLegacyPeerTakeover(full)
    assert.equal(verified.sessions, 4)
    assert.match(String(verified.sourceSha256), /^[a-f0-9]{64}$/)
    assert.deepEqual((await auditLegacyPeerTakeover(archive, full)).audit,
      { sessions: 4, turns: 7, workspaces: 4, threads: 2, checkpoints: 0, merged: 0, messages: 4 })
    assert.equal((await auditLegacyPeerTakeover(archive, destination)).audit.turns, rows.length)
    const frozen = join(scratch.path, 'unsettled-backup')
    const rollback = join(scratch.path, 'rollback.json')
    await backupWorkspace('native', full, frozen)
    await assert.rejects(exportLegacyPeerRollback(archive, frozen, rollback, false), /已停止接待/)
    await assert.rejects(exportLegacyPeerRollback(archive, frozen, rollback, true), /待投递队列/)
    assert.equal(existsSync(rollback), false)
    const repo = new Repository(join(full, databaseName('native')), false, false, true)
    try {
      assert.equal(repo.peerTaskTakeoverNode(), node)
      assert.deepEqual(repo.legacyPeerTaskReceipt('old-finished-receipt')?.result_report, history.result_report)
      assert.equal(repo.peerTask(running.id)?.stage_label, '待核对')
      assert.equal(repo.peerTask(unclear.id)?.stage_label, '待核对')
      const work = repo.claim()!
      assert.equal(work.item.id, pending.id)
      assert.equal(work.attempt?.nativeId, 'old-native-thread')
      repo.settle(work.target, work.item.id, { text: '接管成功', model: 'gpt-fixture', nativeId: 'old-native-thread' })
      assert.equal(repo.legacyPeerTaskReceipt('old-unstarted-receipt')?.result_report.final_message, '接管成功')
      const independent = repo.claim()!
      assert.equal(independent.item.id, otherPending.id)
      assert.deepEqual({ ...independent.target }, { ai: 'claude-code', id: other })
      assert.equal(independent.attempt?.nativeId, 'other-native-thread')
      assert.deepEqual(repo.peerTaskSession(empty, node, true)?.turns, [])
      assert.equal(repo.peerTask(unknown.id)?.runtime, '')
      assert.deepEqual(repo.conversation({ ai: 'codex', id: unsupported }).queue[0]?.deliveryEvidence?.decisions, ['discard'])
      assert.equal(repo.claim(), undefined)
    } finally { repo.close() }
    await assert.rejects(verifyLegacyPeerTakeover(full), /SHA-256 不匹配/)
    sameThread = true
    const conflict = join(scratch.path, 'conflict')
    const refused = join(scratch.path, 'refused')
    await stageLegacyPeerTasks('http://127.0.0.1:' + address.port, token, node, conflict)
    await assert.rejects(auditLegacyPeerTakeover(conflict, destination), /对账来源与候选不符/)
    const file = join(destination, databaseName('native'))
    const modified = new DatabaseSync(file)
    try { modified.prepare("UPDATE queue SET text='不应进入审计日志的正文' WHERE id=?").run(pending.id) } finally { modified.close() }
    const manifestFile = join(destination, 'legacy-peer-takeover.json')
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
    manifest.databaseSha256 = await workspaceFileDigest(file)
    writeFileSync(manifestFile, JSON.stringify(manifest))
    await verifyLegacyPeerTakeover(destination)
    await assert.rejects(auditLegacyPeerTakeover(archive, destination), /对账不符（待投递状态） old-unstarted$/)
    await assert.rejects(stageLegacyPeerTakeover(conflict, undefined, refused, true), /共享原生线程/)
    assert.equal(existsSync(refused), false)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})

test('read-only task archive keeps original receipts, unfinished work and conflicting submissions', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-task-archive-'))
  const destination = join(scratch.path, 'candidate')
  const source = [batch('node-session-2', [task('pending-turn', 'node-session-2', 'running')]),
    batch('node-session-1', [task('done-turn', 'node-session-1')])]
  let mode = 'normal'
  let pageReads = 0
  const requests: string[] = []
  const remote = createServer((request, response) => {
    const send = (data: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (request.method !== 'GET' || request.headers.authorization !== 'Bearer ' + token) return send({}, 403)
    requests.push(request.url ?? '')
    const path = request.url?.replace('/api/lingnet/admin/targets/self/sessions', '') ?? ''
    if (path === '?limit=200') {
      pageReads++
      if (mode === 'capped') return send(Array.from({ length: 200 }, (_, index) => ({ id: String(index) })))
      return send(source.map(({ turns, ...header }) => header))
    }
    const session = source.find(row => path === '/' + row.id)
    if (!session) return send({}, 404)
    if (mode === 'changing' && pageReads % 2 === 0) {
      return send({ ...session, turns: session.turns.map(row => ({ ...row, instruction: '更新后的任务' })) })
    }
    if (mode === 'wrongSession') return send({ ...session, turns: session.turns.map(row => ({ ...row, session_id: 'different-session' })) })
    return send(session)
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  try {
    const address = remote.address()
    assert.ok(address && typeof address === 'object')
    const origin = 'http://127.0.0.1:' + address.port
    assert.deepEqual(await stageLegacyPeerTasks(origin, token, node, destination),
      { sessions: 2, turns: 2, needsReview: 1, requestConflicts: 1 })
    assert.equal(requests[0], '/api/lingnet/admin/task-export')
    assert.equal(requests.length, 7)
    const archive = await openLegacyPeerTasks(destination)
    try {
      assert.deepEqual(archive.evidence, { nodeId: node, sessions: 2, turns: 2, needsReview: 1, requestConflicts: 1 })
      assert.deepEqual(archive.list().map(row => row.id), ['node-session-1', 'node-session-2'])
      assert.deepEqual(archive.session('node-session-1'), source[1])
      assert.deepEqual(archive.session('node-session-2'), source[0])
      assert.throws(() => archive.session('missing'), /会话不存在/)
    } finally { archive.close() }

    const manifest = join(destination, 'legacy-peer-tasks.json')
    const evidence = readFileSync(manifest, 'utf8')
    const version = JSON.parse(evidence)
    const oldDigest = createHash('sha256')
    for (const { turns, ...header } of [...source].reverse()) {
      const json = JSON.stringify([header, turns], (_, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      })
      oldDigest.update(createHash('sha256').update(json).digest('hex'))
    }
    writeFileSync(manifest, JSON.stringify({ ...version, format: 'lingnet-legacy-peer-tasks-v1', sourceSha256: oldDigest.digest('hex') }))
    const previous = await openLegacyPeerTasks(destination)
    try { assert.deepEqual(previous.session('node-session-1'), source[1]) }
    finally { previous.close() }
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(evidence), needsReview: 0 }))
    await assert.rejects(openLegacyPeerTasks(destination), /计数不匹配/)
    writeFileSync(manifest, evidence)
    appendFileSync(join(destination, databaseName('demo')), Buffer.from([0]))
    await assert.rejects(openLegacyPeerTasks(destination), /SHA-256 不匹配/)

    for (const [scenario, error] of [['capped', /无法证明导出完整/], ['changing', /在迁移期间变化/],
      ['wrongSession', /会话归属不符/]] as const) {
      mode = scenario
      const rejected = join(scratch.path, scenario)
      await assert.rejects(stageLegacyPeerTasks(origin, token, node, rejected), error)
      assert.throws(() => readFileSync(join(rejected, 'legacy-peer-tasks.json')), { code: 'ENOENT' })
    }
  } finally {
    const closed = new Promise<void>(resolve => remote.close(() => resolve()))
    remote.closeAllConnections()
    await closed
  }
})

test('task export rejects partial streams, wrong identities and invalid counts without falling back', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-task-export-'))
  const { turns, ...header } = batch('snapshot-proof', [task('snapshot-turn', 'snapshot-proof')])
  const prefix = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: node },
    { type: 'session', row: header }, { type: 'turn', row: turns[0] }]
  let mode = 'complete'
  let fallback = 0
  const server = createServer((request, response) => {
    if (!request.url?.endsWith('/task-export')) {
      fallback++
      return response.writeHead(404).end()
    }
    const end = { type: 'end', sessions: 1, turns: mode === 'badCount' ? 2 : 1 }
    const frames = mode === 'wrongNode' ? [{ ...prefix[0], node_id: 'other-node' }] : prefix
    const lines = mode === 'truncated' ? frames : [...frames, end]
    const buffer = Buffer.from(lines.map(frame => JSON.stringify(frame) + '\n').join('') + (mode === 'partial' ? '{' : ''))
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
    const split = buffer.indexOf(Buffer.from('旧')) + 1 || buffer.indexOf(Buffer.from('历')) + 1
    response.write(buffer.subarray(0, split))
    setImmediate(() => response.end(buffer.subarray(split)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = 'http://127.0.0.1:' + address.port
    const good = join(scratch.path, 'complete')
    await stageLegacyPeerTasks(origin, token, node, good)
    const archive = await openLegacyPeerTasks(good)
    try {
      assert.deepEqual(archive.session(header.id), { ...header, turns })
      const ndjson = (frames: object[]) => new Blob([frames.map(frame => JSON.stringify(frame) + '\n').join('')]).stream()
      const direct = join(scratch.path, 'direct')
      await stageLegacyPeerTaskStream(ndjson([...prefix, { type: 'end', sessions: 1, turns: 1 }]), node, direct)
      const imported = await openLegacyPeerTasks(direct)
      try { assert.deepEqual(imported.evidence, archive.evidence) } finally { imported.close() }
      const incomplete = join(scratch.path, 'direct-incomplete')
      await assert.rejects(stageLegacyPeerTaskStream(ndjson(prefix), node, incomplete), /缺少完整结束记录/)
      assert.equal(existsSync(incomplete), false)
    }
    finally { archive.close() }
    for (const [scenario, error] of [['truncated', /缺少完整结束记录/], ['wrongNode', /格式或身份不符/],
      ['badCount', /顺序或计数无效/], ['partial', /末行未完整读取/]] as const) {
      mode = scenario
      const bad = join(scratch.path, scenario)
      await assert.rejects(stageLegacyPeerTasks(origin, token, node, bad), error)
      assert.throws(() => readFileSync(join(bad, 'legacy-peer-tasks.json')), { code: 'ENOENT' })
    }
    assert.equal(fallback, 0)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
})
