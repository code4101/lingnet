import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { admitPeerTask, peerCodexFolder, peerTaskFolder, type PeerTaskRuntimes } from '../server/peer-task-intake.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import type { PeerTaskAdmission } from '../server/peer-task-queue.ts'

const codexOnly = (models: string[], defaultModel?: string): PeerTaskRuntimes => ({ defaultRuntime: 'codex',
  catalog: ai => ai === 'codex' ? { models, defaultModel } : undefined })

test('peer task receipts share workspace transactions and preserve results through backup and restart', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-queue-'))
  const workspace = join(scratch.path, 'workspace')
  const backup = join(scratch.path, 'backup')
  const restored = join(scratch.path, 'restored')
  mkdirSync(workspace)
  const file = join(workspace, databaseName('native'))
  const session = { ai: 'codex', id: 'peer-test-session' } as const
  const admission: PeerTaskAdmission = {
    session, title: '隔离节点任务', requester: { kind: 'device', id: 'isolated-peer', display_name: '隔离旧节点', session: 'local-reference' },
    requestType: 'ask', instruction: '检查隔离内容', context: { request_id: 'fixed-request' }, fingerprint: 'fixture-only', model: null,
    execution: { cwd: scratch.path, idleTimeoutMs: 75_000, instructions: 'private execution fixture' },
  }
  const repo = new Repository(file, false, false, true)
  try {
    const folder = repo.createFolder('接待测试', session.ai)
    const draft = { draft: { ...session, folder: folder.id, parent: null } }
    assert.throws(() => repo.submit('bad', draft, admission.instruction, [], undefined, undefined,
      { ...admission, session: { ...session, id: 'wrong-session' } }), { status: 409 })
    assert.equal(repo.hasSession(session), false)
    assert.equal(repo.peerTask('bad'), undefined)
    assert.equal(repo.claim(), undefined)

    const submit = () => repo.submit('peer-receipt', draft, admission.instruction, [], undefined, undefined, admission)
    assert.equal(submit().id, session.id)
    assert.equal(submit().id, session.id)
    assert.throws(() => repo.submit('peer-receipt', draft, admission.instruction, [], undefined, undefined,
      { ...admission, fingerprint: 'different-request' }), { status: 409 })
    const initial = repo.peerTask('peer-receipt')
    assert.equal(initial?.status, 'pending')
    assert.deepEqual(initial?.context, admission.context)
    assert.ok(!JSON.stringify(initial).includes('private execution fixture'))
    assert.deepEqual(repo.peerTaskExecution('peer-receipt'), admission.execution)
    assert.equal(repo.peerTaskSession(session.id, 'receiver')?.peer_ref, 'local-reference')
    assert.equal(repo.listPeerTaskSessions('receiver', 10).length, 1)
    assert.equal(repo.claim()?.item.id, 'peer-receipt')
    assert.equal(repo.claim(), undefined)
    const started = repo.peerTask('peer-receipt')
    assert.equal(started?.status, 'running')
    assert.ok(started?.started_at)
    repo.settle(session, 'peer-receipt', { text: '验证成功\n第二行', model: 'fixture', nativeId: 'fixture-native', usage: { input: 12, output: 7 } })
    assert.equal(repo.peerTask('peer-receipt')?.status, 'completed')
    assert.deepEqual(repo.peerTask('peer-receipt')?.result_report, {
      status: 'completed', summary: '验证成功', final_message: '验证成功\n第二行', usage: { input_tokens: 12, output_tokens: 7 },
    })
    assert.equal(repo.conversation(session).messages.filter(row => row.role === 'assistant').length, 1)

    const followup = { ...admission, fingerprint: 'follow-up', context: { request_id: 'follow-up' } }
    repo.submit('peer-followup', { session }, admission.instruction, [], undefined, undefined, followup)
    assert.equal(repo.claim()?.item.id, 'peer-followup')
    repo.settle(session, 'peer-followup', { error: '确定未完成', uncertain: false })
    assert.equal(repo.peerTask('peer-followup')?.error_message, '确定未完成')
    repo.retry(session, 'peer-followup')
    assert.equal(repo.peerTask('peer-followup')?.status, 'pending')
    assert.equal(repo.peerTask('peer-followup')?.result_report, null)
    const retried = repo.claim()!
    assert.equal(retried.item.id, 'peer-followup')
    const resumeAt = Date.now() + 1000
    repo.deferNativeAttempt(retried.item.id, { ...retried.attempt!, dueAt: resumeAt }, '等待续接')
    assert.equal(repo.peerTask('peer-followup')?.status, 'pending')
    assert.equal(repo.claim(resumeAt - 1), undefined)
    assert.equal(repo.claim(resumeAt)?.item.id, 'peer-followup')
    repo.settle(session, 'peer-followup', { text: '已续接', model: 'fixture' })
    const status = await backupWorkspace('native', workspace, backup)
    assert.equal(status.counts.peer_task_sessions, 1)
    assert.equal(status.counts.peer_task_turns, 2)
    await restoreWorkspace(backup, restored)
  } finally { repo.close() }
  for (const path of [file, join(restored, databaseName('native'))]) {
    const opened = new Repository(path, false, false, true)
    try {
      const saved = opened.peerTaskSession(session.id, 'receiver', true)
      assert.deepEqual(saved?.turns?.map(row => [row?.id, row?.status]), [['peer-receipt', 'completed'], ['peer-followup', 'completed']])
      assert.equal(saved?.turns?.[1]?.result_report.final_message, '已续接')
      assert.deepEqual(opened.peerTaskExecution('peer-receipt'), admission.execution)
      assert.equal(opened.claim(), undefined)
    } finally { opened.close() }
  }
})

test('acknowledged task replay survives a model catalog change', () => {
  const repo = new Repository(':memory:')
  try {
    repo.ensureFolder(peerCodexFolder, '节点接待', 'codex', '#556f91')
    const task = { instruction: '隔离接待请求', model: 'fixture-before', permission_mode: 'bypassPermissions',
      context: { request_id: 'persisted-request' } }
    const execution = { cwd: '/initial', idleTimeoutMs: 60_000, instructions: 'original local role', permission: 'acceptEdits' as const }
    const initial = admitPeerTask(repo, 'receiver', { ...codexOnly(['fixture-before']), execution }, task)
    const changedCatalog = { ...codexOnly(['fixture-after']), execution: { ...execution, cwd: '/later', idleTimeoutMs: 90_000,
      permission: 'default' as const } }
    assert.deepEqual(admitPeerTask(repo, 'receiver', changedCatalog, task), initial)
    assert.deepEqual(repo.peerTaskExecution(initial.turnId), execution)
    assert.throws(() => admitPeerTask(repo, 'receiver', changedCatalog, { ...task, instruction: '不同请求正文' }), { status: 409 })
    assert.throws(() => admitPeerTask(repo, 'receiver', changedCatalog,
      { ...task, context: { request_id: 'new-request' } }), { status: 422 })
    assert.equal(repo.listPeerTaskSessions('receiver', 10).length, 1)
    assert.equal(repo.claim()?.item.sandbox, 'workspace-write')
  } finally { repo.close() }
})

test('node reports retain legacy structured fields and keep execution status separate', () => {
  const repo = new Repository(':memory:')
  try {
    repo.ensureFolder(peerCodexFolder, '节点接待', 'codex', '#556f91')
    const cases = [
      ['```json\n{"status":"partial","summary":" 部分完成 ","final_message":{"checked":1},"findings":["发现"],"actions_taken":false}\n```',
        { status: 'partial', summary: '部分完成', final_message: '{"checked":1}', findings: ['发现'],
          actions_taken: [], not_verified: [], suggested_next_steps: [] }],
      ['```json\n{"plain":true}\n```', { status: 'completed', summary: '{"plain":true}', final_message: '{"plain":true}' }],
      ['\n ## 标题\n正文 ', { status: 'completed', summary: '标题', final_message: '## 标题\n正文' }],
    ] as const
    for (const [index, [text, report]] of cases.entries()) {
      const { turnId, session } = admitPeerTask(repo, 'receiver', codexOnly(['fixture']),
        { instruction: '隔离报告请求', context: { request_id: 'report-' + index } })
      assert.equal(repo.claim()?.item.id, turnId)
      repo.settle(session, turnId, { text, model: 'fixture' })
      const saved = repo.peerTask(turnId)
      assert.equal(saved?.status, 'completed')
      assert.equal(saved?.error_message, null)
      assert.deepEqual(saved?.result_report, report)
    }
  } finally { repo.close() }
})

test('runtime selections share one peer session and run serially with independent native threads', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    const models = { codex: 'codex-fixture', 'claude-code': 'claude-fixture', dsh: 'dsh-fixture' }
    for (const ai of ['codex', 'claude-code', 'dsh'] as const) repo.ensureFolder(peerTaskFolder(ai), '节点接待', ai, '#556f91')
    const runtimes: PeerTaskRuntimes = { defaultRuntime: 'codex', catalog: ai => ({ models: [models[ai]], defaultModel: models[ai] }) }
    const submit = (name: string, runtime?: string, session?: string) => admitPeerTask(repo, 'receiver', runtimes,
      { instruction: name, runtime, context: { request_id: name } }, session)
    const original = submit('original')
    const id = original.session.id
    const claude = submit('second', 'claude-code', id)
    const dsh = submit('third', 'dsh', id)
    submit('fourth', undefined, id)
    assert.deepEqual([claude.session, dsh.session], [{ ai: 'claude-code', id }, { ai: 'dsh', id }])
    assert.deepEqual(repo.peerTaskSession(id, 'receiver', true)?.turns?.map(turn => [turn?.runtime, turn?.model]),
      [['codex', models.codex], ['claude-code', models['claude-code']], ['dsh', models.dsh], ['codex', models.codex]])
    assert.deepEqual(repo.captureQueuePlan(claude.session).rows, [])
    const first = repo.claim()!
    assert.equal(first.target.ai, 'codex')
    assert.equal(repo.claim(), undefined)
    const now = Date.now()
    repo.deferNativeAttempt(first.item.id, { ...first.attempt!, dueAt: now + 1000 }, '等待续接')
    assert.equal(repo.claim(now), undefined)
    assert.equal(repo.nextAttemptAt(), now + 1000)
    assert.equal(repo.claim(now + 1000)?.item.id, first.item.id)
    repo.settle(first.target, first.item.id, { text: 'first done', model: models.codex, nativeId: 'codex-native' })
    const second = repo.claim()!
    assert.equal(second.target.ai, 'claude-code')
    assert.equal(second.attempt?.nativeId, undefined)
    assert.equal(repo.requestPeerCancellation(second.item.id, true)?.abort, true)
    assert.equal(repo.claim(), undefined)
    assert.equal(repo.finishPeerCancellation(second.target, second.item.id), true)
    const third = repo.claim()!
    assert.equal(third.target.ai, 'dsh')
    repo.settle(third.target, third.item.id, { error: 'third finished with error', uncertain: false })
    assert.equal(repo.claim()?.attempt?.nativeId, 'codex-native')
    assert.equal(repo.listPeerTaskSessions('receiver', 10).length, 1)
    const changed: PeerTaskRuntimes = { defaultRuntime: 'dsh', catalog: () => undefined }
    assert.equal(admitPeerTask(repo, 'receiver', changed,
      { instruction: 'original', context: { request_id: 'original' } }).session.ai, 'codex')
    assert.throws(() => admitPeerTask(repo, 'receiver', changed,
      { instruction: 'original', runtime: 'dsh', context: { request_id: 'original' } }), { status: 409 })
    const removed = submit('remove-pending', 'dsh', id)
    assert.ok(removed.response.id)
    repo.removeQueued(removed.session, removed.response.id)
    assert.equal(repo.peerTask(removed.response.id)?.stage_label, '已取消')
  } finally { repo.close() }
})

test('peer cancellation settles queued work, preserves a saved answer, and quarantines an interrupted cancellation', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-cancellation-'))
  const file = join(scratch.path, databaseName('native'))
  const catalog = codexOnly(['fixture'], 'fixture')
  let interrupted = ''
  let pendingId = ''
  let savedId = ''
  let target!: ReturnType<typeof admitPeerTask>['session']
  const repo = new Repository(file, false, false, true)
  try {
    repo.ensureFolder(peerCodexFolder, '节点接待', 'codex', '#556f91')
    const submit = (id: string) => admitPeerTask(repo, 'receiver', catalog, { instruction: '隔离任务', context: { request_id: id } })

    const pending = submit('queued')
    assert.ok('turns' in pending.response)
    pendingId = pending.response.turns[0]!.id
    assert.equal(repo.requestPeerCancellation(pendingId)?.turn.stage_label, '已取消')
    assert.equal(repo.requestPeerCancellation(pendingId)?.turn.result_report.summary, '已被请求方取消')
    assert.equal(repo.claim(), undefined)

    submit('saved-final')
    const final = repo.claim()!
    repo.deferNativeAttempt(final.item.id, { ...final.attempt!, dueAt: Date.now() + 1000, final: { text: '已落盘的答复', model: 'fixture' } }, '等待保存')
    assert.equal(repo.requestPeerCancellation(final.item.id)?.turn.result_report.final_message, '已落盘的答复')

    submit('final-at-restart')
    const saved = repo.claim()!
    savedId = saved.item.id
    repo.requestPeerCancellation(savedId, true)
    repo.saveNativeAttempt(savedId, { ...saved.attempt!, final: { text: '取消期间已完成', model: 'fixture' } })

    submit('during-stop')
    const working = repo.claim()!
    interrupted = working.item.id
    target = working.target
    assert.throws(() => repo.requestPeerCancellation(interrupted), { status: 409 })
    assert.equal(repo.requestPeerCancellation(interrupted, true)?.turn.stage_label, '正在停止')
  } finally { repo.close() }

  const reopened = new Repository(file, false, false, true)
  try {
    assert.equal(reopened.peerTask(pendingId)?.stage_label, '已取消')
    assert.equal(reopened.peerTask(interrupted)?.stage_label, '取消待核对')
    const retain = reopened.claim()!
    assert.equal(retain.item.id, savedId)
    assert.equal(retain.attempt?.final?.text, '取消期间已完成')
    reopened.settle(retain.target, retain.item.id, retain.attempt!.final!)
    assert.equal(reopened.peerTask(savedId)?.status, 'completed')
    assert.equal(reopened.claim(), undefined)
    assert.throws(() => reopened.reconcileDelivery(target, interrupted, 'retry-undelivered', 0, ''), { status: 409 })
    reopened.reconcileDelivery(target, interrupted, 'discard', 0, '核对旧进程已退出')
    assert.equal(reopened.peerTask(interrupted)?.stage_label, '已取消')
    assert.equal(reopened.claim(), undefined)
  } finally { reopened.close() }
})

test('peer merge persists its intent and shares the original result only after native acknowledgement', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-merge-'))
  const file = join(scratch.path, databaseName('native'))
  const runtimes: PeerTaskRuntimes = { defaultRuntime: 'codex', catalog: ai => ({ models: [ai], defaultModel: ai }) }
  const submit = (repo: Repository, name: string, session?: string) => admitPeerTask(repo, 'receiver', runtimes,
    { instruction: name, steer: !!session, runtime: session ? 'claude-code' : 'codex', context: { request_id: name } }, session)
  const repo = new Repository(file, false, false, true)
  let parent!: ReturnType<typeof submit>
  let accepted!: ReturnType<typeof submit>
  let unknown!: ReturnType<typeof submit>
  try {
    for (const ai of ['codex', 'claude-code'] as const) repo.ensureFolder(peerTaskFolder(ai), '节点接待', ai, '#556f91')
    parent = submit(repo, 'merge-parent')
    const running = repo.claim()!
    assert.deepEqual(repo.runningPeerTask(parent.session.id), { id: parent.turnId, target: parent.session })
    assert.equal(running.item.id, parent.turnId)
    const rejected = submit(repo, 'rejected', parent.session.id)
    assert.equal(repo.beginPeerMerge(rejected.turnId, parent.turnId)?.stage_label, '正在并入')
    repo.finishPeerMerge(rejected.turnId, 'rejected', '未送达')
    assert.equal(repo.peerTask(rejected.turnId)?.status, 'pending')
    assert.equal(repo.peerTask(rejected.turnId)?.context.merged_into, undefined)
    assert.equal(repo.requestPeerCancellation(rejected.turnId)?.turn.stage_label, '已取消')

    accepted = submit(repo, 'accepted', parent.session.id)
    assert.equal(repo.beginPeerMerge(accepted.turnId, parent.turnId)?.status, 'running')
    repo.finishPeerMerge(accepted.turnId, 'accepted', '已送达的补充')
    const receipt = repo.peerTask(accepted.turnId)
    assert.equal(receipt?.runtime, 'codex')
    assert.equal(receipt?.context.merged_into, parent.turnId)
    assert.equal(submit(repo, 'accepted', parent.session.id).steer, false)
    assert.equal(repo.handoffGuidance(parent.session, parent.turnId)[0]?.text, '已送达的补充')

    const cancelled = submit(repo, 'cancelled-child', parent.session.id)
    repo.beginPeerMerge(cancelled.turnId, parent.turnId)
    repo.finishPeerMerge(cancelled.turnId, 'accepted', '随后取消的补充')
    assert.equal(repo.requestPeerCancellation(cancelled.turnId)?.turn.stage_label, '已取消')
    assert.equal(repo.peerTask(parent.turnId)?.status, 'running')
    unknown = submit(repo, 'unknown', parent.session.id)
    repo.beginPeerMerge(unknown.turnId, parent.turnId)
    repo.saveNativeAttempt(parent.turnId, { ...running.attempt!, final: { text: '合并后的答复', model: 'codex', nativeId: 'fixture-thread' } })
  } finally { repo.close() }

  const restored = new Repository(file, false, false, true)
  try {
    assert.equal(restored.peerTask(unknown.turnId)?.stage_label, '待核对')
    assert.equal(submit(restored, 'unknown', parent.session.id).steer, false)
    const resume = restored.claim()!
    assert.equal(resume.item.id, parent.turnId)
    restored.settle(resume.target, resume.item.id, resume.attempt!.final!)
    assert.deepEqual(restored.peerTask(accepted.turnId)?.result_report, restored.peerTask(parent.turnId)?.result_report)
    assert.equal(restored.peerTask(unknown.turnId)?.result_report, null)
    assert.equal(restored.claim(), undefined)
    restored.reconcileDelivery(unknown.session, unknown.turnId, 'retry-undelivered', 0, '确认未送达')
    assert.equal(restored.claim()?.target.ai, 'claude-code')
  } finally { restored.close() }
})
