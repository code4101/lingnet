import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdtempDisposable, readFile, realpath, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { NativeRunner, type SteerTurn } from '../server/harness.ts'
import { offlineClaudeArchives } from '../server/claude-archive-catalog.ts'
import { matchLegacyClaudeEvidence, readLegacyClaudeThreads } from '../server/legacy-claude-evidence.ts'
import { proveHostedThreads, verifyHostedThread } from '../server/legacy-hosted-threads.ts'
import { stageLegacyNativeRollback } from '../server/legacy-native-rollback.ts'
import { attemptPrompt, initialAttempt } from '../server/native-recovery.ts'
import { openLegacyPeerTasks, stageLegacyPeerTasks } from '../server/legacy-peer-tasks.ts'
import { QueuePlanner } from '../server/queue-planner.ts'
import { Repository } from '../server/repository.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { TerminalImageFiles, terminalImages } from '../server/terminal-images.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { TerminalQueuePlans } from '../server/terminal-queue-plans.ts'
import { queuePlanMinimum, type SessionRef } from '../src/domain.ts'
import { fixtureToken, listening, withTakeoverCandidate } from './peer-fixture.ts'
import { rollbackImageFile, rollbackPdfFile, rollbackTextFile, stoppedNativeTurnBackup, verifyOldNativeReport } from './native-candidate-fixture.ts'

const executable = process.env.LINGNET_SMOKE_CLAUDE
const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const model = 'claude-sonnet-4-6'
const nodeId = 'ln-legacy-fixture'
const runCli = promisify(execFile)
export const claudeTakeoverFixtureAvailable = !!(executable && python && legacy)
type Verify = (base: string, session: string, final: string) => Promise<void>

function claudeFixtureSettings(scratch: string, home: string, origin: string): NodeJS.ProcessEnv {
  return { LINGNET_WORKDIR: scratch, LINGNET_CLAUDE_HOME: home, LINGNET_CLAUDE_EXECUTABLE: executable,
    LINGNET_CLAUDE_MODEL: model, LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_STEERING: '0', LINGNET_CLAUDE_APPROVALS: '0',
    LINGNET_CLAUDE_SUPPLIERS: '[]', LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL: origin,
    LINGNET_CLAUDE_ENV_ANTHROPIC_API_KEY: 'claude-fixture', LINGNET_CLAUDE_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    LINGNET_CLAUDE_ENV_HOME: scratch, LINGNET_CLAUDE_ENV_USERPROFILE: scratch }
}

export async function rehearseTerminalClaudePlan() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lingnet-terminal-claude-plan-'))
  await using _scratch = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true, maxRetries: 5 }) }
  const home = join(root, 'claude')
  mkdirSync(home)
  const target = { ai: 'claude-code', id: 'local-iterm-plan-cli' } as const
  const thread = 'native-plan-claude'
  const ids = Array.from({ length: queuePlanMinimum }, (_, i) => 'terminal-plan-' + i)
  const proposed = [...ids].reverse()
  let answer = JSON.stringify({ order: proposed, parallel: [], summary: 'local terminal queue' })
  const requests: { messages?: unknown; tools?: unknown[] }[] = []
  await using remote = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages') || (req.headers.authorization !== 'Bearer claude-fixture' &&
        req.headers['x-api-key'] !== 'claude-fixture')) return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    streamClaude(res, answer)
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const repo = new Repository(':memory:', false, false, false, true)
  using db = repo.db
  const history = new TerminalHistory(db)
  history.remember({ ...target, name: '独立排程标签', folder: 'local-claude-terminals', parent: null, status: 'idle',
    liveTerminal: 'iterm2', updatedAt: 1, archived: false, memoCount: 0, queueCount: 0 }, thread)
  let dispatch = false
  const writes: string[] = []
  const outbox = new TerminalOutbox(db, new TerminalDelivery(db), {
    async checkpoint() { return dispatch ? { thread, offset: 0, idle: true } : undefined },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }, Date.now, new TerminalImageFiles(root))
  const longTail = 'x'.repeat(24_000)
  ids.forEach((id, index) => outbox.enqueue(target, id,
    '隔离排程任务 ' + index + (index === ids.length - 1 ? longTail : '')))
  outbox.setPauseControl(target, 'terminal-plan-pause', null, false, { anchor: ids[1]!, side: 'after' })
  const plans = new TerminalQueuePlans(db)
  const socket = remote.address()
  assert.ok(socket && typeof socket !== 'string')
  const options = claudeFixtureSettings(root, home, 'http://127.0.0.1:' + socket.port)
  const runner = new NativeRunner(root, options)
  const planner = new QueuePlanner(runner, () => {})
  const waitForPlan = async (session: SessionRef = target) => {
    const deadline = Date.now() + 10_000
    while (planner.view(session)?.state === 'running' && Date.now() < deadline) await delay(50)
    return planner.view(session)
  }
  try {
    planner.start(target, plans.capture(target), { cwd: root, model, history: [{ role: 'user', text: '原终端近期上下文' }] }, {
      mode: 'immediate', apply: (rows, order) => plans.apply(target, thread, rows, order),
    })
    assert.partialDeepStrictEqual(await waitForPlan(), { state: 'applied', summary: 'local terminal queue' })
    const ordered = [ids[1], ids[0], 'terminal-plan-pause', ...proposed.slice(0, -2)]
    assert.deepEqual(outbox.list(target).map(row => row.id), ordered)
    const request = requests.find(row => JSON.stringify(row.messages ?? []).includes('原终端近期上下文'))
    assert.ok(request)
    assert.equal(request.tools?.length ?? 0, 0)
    assert.ok(!JSON.stringify(request.messages).includes(longTail))
    assert.ok(outbox.list(target).find(row => row.id === ids.at(-1))?.text.endsWith(longTail))
    answer = 'invalid plan'
    plans.set(thread, { model, resource: '', effort: '' })
    const batch = plans.candidate(target, thread)!
    planner.start(target, batch.rows, { cwd: root, model }, { mode: 'automatic',
      settle: order => plans.settle(target, thread, batch.generation, batch.signature, order) })
    assert.partialDeepStrictEqual(await waitForPlan(), { state: 'failed', automatic: true })
    assert.deepEqual(outbox.list(target).map(row => row.id), ordered)
    assert.equal(plans.waiting(target), false)
    assert.equal(writes.length, 0)
    dispatch = true
    await outbox.tick(undefined, new Set(), session => plans.waiting(session))
    assert.equal(writes.length, 1)
    assert.match(writes[0]!, /隔离排程任务 1/)

    const source = { ...target, id: 'local-iterm-parallel-cli' }
    const branchThread = 'native-parallel-claude'
    history.remember({ ...source, name: '并行排程标签', folder: 'local-claude-terminals', parent: null, status: 'idle',
      liveTerminal: 'iterm2', updatedAt: 1, archived: false, memoCount: 0, queueCount: 0 }, branchThread)
    const branchIds = ids.map(id => 'parallel-' + id)
    const task = '终端排程的独立分支'
    branchIds.forEach((id, index) => outbox.enqueue(source, id, '原终端任务 ' + index,
      index === 0 ? terminalImages([rollbackImageFile]) : []))
    outbox.changeComment(source, branchIds[0]!, 'cli-branch-note', 'create', { remark: '随任务转移的批注' })
    const parallelPlans = new TerminalQueuePlans(db, true)
    answer = JSON.stringify({ order: branchIds.slice(2), parallel: [{ ids: branchIds.slice(0, 2), task }] })
    planner.start(source, parallelPlans.capture(source), { cwd: root, model }, {
      mode: 'immediate', apply: (rows, order, parallel) => parallelPlans.apply(source, branchThread, rows, order, parallel,
        (prompt, inputs) => repo.createTerminalPlanBranch(prompt, inputs, { cwd: root, model, catalog: runner.models(source.ai)! })),
    })
    const branch = (await waitForPlan(source))?.branches?.[0]
    assert.ok(branch)
    assert.deepEqual(outbox.list(source).map(row => row.id), branchIds.slice(2))
    const admin = { id: 'fixture-admin', name: 'Fixture admin', superuser: true }
    const child = repo.conversation(branch.session, admin)
    assert.throws(() => repo.conversation(branch.session, { ...admin, id: 'other-user', superuser: false }), { status: 404 })
    assert.deepEqual(child.queue[0]?.planSources?.map(row => row.id), branchIds.slice(0, 2))
    const image = child.queue[0]?.attachments?.[0]
    assert.ok(image)
    const attachment = repo.attachment(image.id, admin)!
    assert.deepEqual(Buffer.from(attachment.bytes), rollbackImageFile.bytes)
    assert.equal(repo.listComments(branch.session, child.queue[0]!.id, 0, admin).items[0]?.remark, '随任务转移的批注')
    const claimed = repo.claim()
    assert.ok(claimed)
    assert.equal(claimed.target.id, branch.session.id)
    answer = '独立分支已完成'
    const result = await runner.run({ ai: source.ai, cwd: root, model, prompt: claimed.item.text, files: [attachment],
      delta() {}, signal: AbortSignal.timeout(10_000) })
    assert.equal(result.text, answer)
    const launched = requests.find(row => JSON.stringify(row.messages ?? []).includes(task))
    assert.ok(launched)
    assert.ok(JSON.stringify(launched.messages).includes(rollbackImageFile.bytes.toString('base64')))
    repo.settle(claimed.target, claimed.item.id, result)
    const settled = repo.conversation(branch.session, admin)
    assert.equal(settled.session.archived, true)
    assert.equal(settled.messages.at(-1)?.text, answer)
  } finally {
    await planner.close()
    remote.closeAllConnections()
  }
}

export async function rehearseQuietClaudeThread() {
  await using scratch = await mkdtempDisposable(join(await realpath(tmpdir()), 'lingnet-quiet-claude-'))
  const root = scratch.path
  const source = join(root, 'old-node'), runners = join(root, 'old-runner')
  const oldHome = join(runners, '.claude'), home = join(root, 'new-claude'), mirror = join(root, 'mirror')
  mkdirSync(source)
  mkdirSync(oldHome, { recursive: true })
  mkdirSync(home)
  writeFileSync(join(source, 'node.json'), JSON.stringify({ node_id: nodeId }))
  const original = 'Claude 原线程的已完成问题'
  const followUp = '在原线程提出后续问题'
  const originalAnswer = '旧线程之前的答复'
  const continuedAnswer = '同一线程的后续答复'
  const requests: string[] = []
  const modelServer = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages') || (req.headers.authorization !== 'Bearer claude-fixture' &&
        req.headers['x-api-key'] !== 'claude-fixture')) return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    streamClaude(res, body.includes(followUp) ? continuedAnswer : originalAnswer)
  }).listen(0, '127.0.0.1')
  await once(modelServer, 'listening')
  try {
    const socket = modelServer.address()
    assert.ok(socket && typeof socket !== 'string')
    const settings = (folder: string) => claudeFixtureSettings(root, folder, 'http://127.0.0.1:' + socket.port)
    const run = (runner: NativeRunner, prompt: string, nativeId?: string, files?: Parameters<NativeRunner['run']>[0]['files']) =>
      runner.run({ ai: 'claude-code', prompt, nativeId, files, cwd: root, signal: AbortSignal.timeout(16_000), delta() {} })
    const saved = await run(new NativeRunner(root, settings(oldHome)), original)
    assert.ok(saved.nativeId)
    assert.equal(saved.text, originalAnswer)
    const archives = offlineClaudeArchives(join(await realpath(oldHome), 'projects'), () => true, AbortSignal.timeout(5000))
    assert.partialDeepStrictEqual((await archives.next()).value, { ai: 'claude-code', id: saved.nativeId, name: original })
    assert.equal((await archives.next()).done, true)
    const env = { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1' }
    const pythonRun = (args: string[]) => runCli(python!, args, { cwd: legacy, env, windowsHide: true, timeout: 15_000 })
    await pythonRun(['-B', '-c', 'import sys; from pathlib import Path; from lingnet.store import Store; from lingnet.feedback import Feedback; ' +
      'root=Path(sys.argv[1]); Store(root / "lingnet.db"); Feedback(root / "feedback.db")', source])
    const { stdout } = await pythonRun(['-B', '-m', 'lingnet', '--data-dir', source, 'stage-migration-mirror', mirror,
      '--source-stopped', '--runner-home', runners])
    const { copy_id: copyId } = JSON.parse(stdout)
    const target = { ai: 'claude-code', id: saved.nativeId } as const
    const proof = await proveHostedThreads(mirror, join(root, 'candidate'), nodeId, copyId,
      [{ target, supplier: null }], settings(home))
    assert.equal(proof.unverified, 0)
    const binding = proof.bindings[0]!
    assert.ok(binding.source)
    assert.match(binding.rollout, /^projects\/.+\.jsonl$/)
    await verifyHostedThread(binding)
    const candidate = new NativeRunner(root, settings(home))
    const sourceTranscript = join(binding.source.home, binding.source.rollout)
    const candidateTranscript = join(home, binding.rollout)
    const transcript = await readFile(sourceTranscript)
    writeFileSync(sourceTranscript, Buffer.concat([transcript, Buffer.from('\n')]))
    await assert.rejects(candidate.restoreHostedThread(binding, AbortSignal.timeout(8_000)), /停写记录已变化/)
    await assert.rejects(readFile(candidateTranscript), { code: 'ENOENT' })
    writeFileSync(sourceTranscript, transcript)
    await candidate.restoreHostedThread(binding, AbortSignal.timeout(8_000))
    assert.deepEqual(await readFile(candidateTranscript), transcript)
    await candidate.restoreHostedThread(binding, AbortSignal.timeout(8_000))
    const next = await run(candidate, followUp, target.id)
    assert.equal(next.nativeId, target.id)
    assert.equal(next.text, continuedAnswer)
    assert.ok(requests.some(request => request.includes(original) && request.includes(originalAnswer) && request.includes(followUp)))
    const web = { ai: target.ai, id: 'original-claude-web-address' }
    const successorPrompt = 'Claude 换线程后的问题'
    const files = [rollbackImageFile, rollbackPdfFile, rollbackTextFile]
    const successor = await run(candidate, attemptPrompt({ ...initialAttempt(), phase: 'handoff',
      context: followUp + '\n' + next.text }, successorPrompt).prompt, undefined, files)
    assert.ok(successor.nativeId && successor.nativeId !== target.id)
    const backup = await stoppedNativeTurnBackup(root, web, followUp, next, undefined,
      { prompt: successorPrompt, answer: successor, files })
    const returnedHome = join(root, 'returned-claude')
    mkdirSync(returnedHome)
    const returned = await stageLegacyNativeRollback(backup.archive, web, returnedHome, true, settings(home))
    assert.equal(returned.nativeId, successor.nativeId)
    assert.equal(returned.predecessors?.[0]?.nativeId, target.id)
    await verifyOldNativeReport(returned, { CLAUDE_CONFIG_DIR: returnedHome }, 2, followUp, next.text,
      { prompt: successorPrompt, answer: successor.text, files })
    const returnFollowUp = '回切后的 Claude 续问'
    assert.equal((await run(new NativeRunner(root, settings(returnedHome)), returnFollowUp, returned.nativeId)).nativeId,
      successor.nativeId)
    assert.ok(requests.some(request => request.includes(followUp) && request.includes(continuedAnswer) &&
      request.includes(successorPrompt) && request.includes(returnFollowUp) &&
      files.filter(file => file.type !== 'text/plain').every(file => request.includes(file.bytes.toString('base64')))))
  } finally {
    const closed = new Promise<void>(resolve => modelServer.close(() => resolve()))
    modelServer.closeAllConnections()
    await closed
  }
}

function oldTurn(session_id: string) {
  const started_at = Date.now() / 1000
  return { id: session_id + '-turn', session_id, instruction: 'Claude 旧轮原始请求 ' + session_id,
    requester: { id: 'fixture-peer', display_name: '旧节点', kind: 'device', session: '' },
    context: { request_id: session_id + '-request', note: '隔离上下文' }, request_type: 'diagnose', runtime: 'claude-code', model,
    status: 'running', stage: 'calling_ai', created_at: started_at, started_at, updated_at: started_at, heartbeat_at: started_at,
    finished_at: null, error_message: null }
}

const prompt = (row: ReturnType<typeof oldTurn>) =>
  `灵网会话 ${row.session_id}，来自 旧节点（排查）：\n\n${row.instruction}\n\n附带上下文：{"note": "隔离上下文"}`

type OldTurn = ReturnType<typeof oldTurn>
const archivedMain = 'archived-merge-main'
const archivedChild = 'archived-merge-child'
const pendingTurn = 'archived-before-dispatch'
const priorReply = '旧版主轮先落盘的答复'
const pendingPrompt = '旧版从未投递的请求'
const activeMergeInstruction = '在途接管的并入请求'
const activeMergePrompt = '旧节点（排查）补充（并入正在做的这一轮）：\n\n' + activeMergeInstruction
const activeMergeId = 'active-merge-child'
const heldRequest = 'rollback-durable-final'
const heldInstruction = '隔离回切中的最终答复'
const heldReply = { status: 'partial', summary: '已保存在检查点', final_message: '检查点里的答复', not_verified: ['隔离测试'] }
const inFlightRequest = 'rollback-delivered'
const inFlightInstruction = '隔离回切中已送达的请求'
const inFlightPartial = '只保存了部分答复'
const inFlightReply = '旧版沿原线程完成了回切任务'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

async function stagePythonArchive(archive: string, active: OldTurn, final: OldTurn, mergeStarted: number) {
  const parent = { ...oldTurn('archived-merge'), id: archivedMain, status: 'completed', stage: 'completed', stage_label: '已完成',
    created_at: active.started_at + 2, started_at: active.started_at + 2, updated_at: active.started_at + 4,
    heartbeat_at: active.started_at + 4, finished_at: active.started_at + 4, result_report: { status: 'completed', final_message: priorReply } }
  const child = { ...parent, id: archivedChild, status: 'running', stage: 'running', stage_label: '已并入正在执行的一轮',
    instruction: '等待结算的并入请求', context: { request_id: 'archived-merge-child-receipt', merged_into: parent.id },
    created_at: active.started_at + 3, started_at: active.started_at + 3, heartbeat_at: active.started_at + 3,
    finished_at: null, result_report: undefined }
  const pending = { ...oldTurn('archived-queued'), id: pendingTurn, instruction: pendingPrompt, status: 'pending', stage: 'pending',
    started_at: null, heartbeat_at: null }
  const liveChild = { ...active, id: activeMergeId, instruction: activeMergeInstruction, stage: 'running',
    stage_label: '已并入正在执行的一轮', created_at: mergeStarted, started_at: mergeStarted, heartbeat_at: mergeStarted,
    updated_at: mergeStarted, context: { request_id: activeMergeId + '-receipt', merged_into: active.id } }
  const groups = [[final], [active, liveChild], [parent, child], [pending]].map(turns => {
    const row = turns[0]!
    return { session: { id: row.session_id, peer_node_id: 'fixture-peer', peer_name: '旧节点',
      title: row.session_id, status: row.status, last_turn_id: row.id, created_at: row.created_at, updated_at: row.updated_at }, turns }
  })
  return stageLegacySnapshot(archive, join(dirname(archive), 'legacy-node'), JSON.stringify(groups))
}

async function stageLegacySnapshot(archive: string, data: string, groups?: string) {
  const admin = 'lna_isolated-checkpoint-admin'
  const old = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken,
      LINGNET_FIXTURE_ADMIN_TOKEN: admin, LINGNET_FIXTURE_TASK_DATA: data, LINGNET_FIXTURE_TASK_SNAPSHOT: groups ?? '' } })
  const exited = once(old, 'close')
  try { await stageLegacyPeerTasks(await listening(old), admin, nodeId, archive) }
  finally {
    old.stdin.end()
    const watchdog = setTimeout(() => old.kill(), 5000).unref()
    try { await exited } finally { clearTimeout(watchdog) }
  }
}

export function streamClaude(res: ServerResponse, text?: string, readPath?: string, partial = false) {
  const block = readPath ? { type: 'tool_use', name: 'Read', id: 'toolu_old_read', input: {} } : { type: 'text', text: '' }
  const events: ({ type: string } & Record<string, unknown>)[] = [
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [],
      model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block },
  ]
  if (text !== undefined) {
    for (const [index, block] of text.split('|').entries()) {
      if (index) events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block } })
      if (!partial) events.push({ type: 'content_block_stop', index })
    }
    if (!partial) events.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' })
  } else if (readPath) events.push(
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: readPath }) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: 'message_stop' })
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  if (!partial && (text !== undefined || readPath)) res.end()
}

export async function verifyRolledBackTerminalClaude(data: string, home: string, session: string, item: string,
  task: string, image: Uint8Array, receiverRoot: string, receiverPython: string) {
  const reply = '一代已完成迁回的终端分流'
  const matchingRequests: string[] = []
  await using remote = createServer(async (req, res) => {
    if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== '/v1/messages' ||
        (req.headers.authorization !== 'Bearer claude-fixture' && req.headers['x-api-key'] !== 'claude-fixture')) {
      return res.writeHead(404).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    if (body.includes(task)) matchingRequests.push(body)
    streamClaude(res, reply)
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  assert.ok(executable && address && typeof address !== 'string')
  const cli = executable
  mkdirSync(home, { recursive: true })
  const endpoint = 'http://127.0.0.1:' + address.port
  const run = async (prior: string) => {
    const result = await runCli(receiverPython, ['-B', join(import.meta.dirname, 'legacy-web-rollback-roundtrip.py'),
      '--dispatch-terminal-branch', data, home, cli, endpoint, session, item, reply, prior], {
      env: { ...process.env, PYTHONPATH: receiverRoot, PYTHONUTF8: '1' }, windowsHide: true, timeout: 22_000,
    })
    return JSON.parse(result.stdout) as { native: string; receipt: string }
  }
  try {
    const initial = await run('')
    assert.match(initial.native, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
    assert.notEqual(initial.native, session)
    assert.equal(initial.receipt, item)
    assert.equal(matchingRequests.length, 1)
    assert.equal(JSON.parse(matchingRequests[0]!).model, 'claude-sonnet-4-6')
    assert.ok(matchingRequests[0]!.includes(Buffer.from(image).toString('base64')))
    assert.deepEqual(await run(initial.native), initial)
    assert.equal(matchingRequests.length, 1)
  } finally { remote.closeAllConnections() }
}

async function rehearse(scratch: string, settings: NodeJS.ProcessEnv, row: OldTurn,
  gates: { main: ReturnType<typeof gate>; finishTool: ReturnType<typeof gate>; merged: ReturnType<typeof gate> },
  inputs: string[][], verify: Verify | undefined, final: OldTurn) {
  const native = new NativeRunner(scratch, { ...settings, LINGNET_CLAUDE_STEERING: '1', LINGNET_CLAUDE_APPROVALS: '1' })
  const saved = await native.run({ ai: 'claude-code', prompt: prompt(final), signal: AbortSignal.timeout(16_000), delta() {} })
  assert.ok(saved.nativeId)
  assert.equal(saved.text, 'Claude 旧轮保存答复')
  const stop = new AbortController()
  let id: string | undefined
  let steer: SteerTurn | undefined
  let mergeStarted = 0
  const flight = native.run({ ai: 'claude-code', prompt: prompt(row), signal: AbortSignal.any([stop.signal, AbortSignal.timeout(16_000)]),
    delta() {}, approve: async () => false, checkpoint(thread) { id = thread }, steerReady(value) { steer = value } })
  const cancelled = assert.rejects(flight)
  try {
    const deadline = delay(14_000, undefined, { ref: false }).then(() => assert.fail('Claude 原生并入请求未进入隔离端点'))
    await Promise.race([gates.main.wait, deadline])
    assert.ok(steer)
    mergeStarted = Date.now() / 1000
    const steering = steer(activeMergePrompt, [])
    gates.finishTool.open()
    await Promise.race([gates.merged.wait, deadline])
    assert.equal(await steering, 'accepted')
    await delay(350)
  } finally {
    stop.abort()
    await cancelled
  }
  assert.ok(id, 'Claude 原生程序未返回会话编号')
  const archive = join(scratch, 'archive')
  const candidate = join(scratch, 'candidate')
  const bindings = join(scratch, 'threads.json')
  await stagePythonArchive(archive, row, final, mergeStarted)
  const archived = await openLegacyPeerTasks(archive)
  try {
    for (const id of [row.id, final.id, archivedChild, pendingTurn, activeMergeId]) assert.deepEqual(archived.turn(id).result_report, {})
  } finally { archived.close() }
  writeFileSync(bindings, JSON.stringify({ [row.id]: id, [final.id]: saved.nativeId }))
  await readLegacyClaudeThreads(archive, candidate, settings, async read => {
    const transcript = await read(id!)
    const interrupted = transcript.toString('utf8').trim().split('\n').map(line => JSON.parse(line))
    const evidence = interrupted.map(record => [record.type, record.attachment?.type, record.message?.role, record.message?.stop_reason,
      record.parentUuid ? interrupted.findIndex(parent => parent.uuid === record.parentUuid) : null,
      JSON.stringify([record.message, record.attachment]).includes('在途接管的并入请求'), record.timestamp])
    const expected = [{ id: activeMergeId, prompt: activeMergePrompt }]
    assert.deepEqual(matchLegacyClaudeEvidence(row, undefined, id!, transcript, expected), { nativeId: id, mergedTurns: [activeMergeId] },
      JSON.stringify(evidence))
    const finished = await read(saved.nativeId!)
    const records = finished.toString('utf8').trim().split('\n').map(line => JSON.parse(line))
    const markers = records.map(record => [record.type, record.attachment?.type, record.isMeta, record.isSidechain, record.message?.role,
      record.message?.stop_reason, record.message?.content?.map?.((block: { type: string }) => block.type),
      record.parentUuid ? records.findIndex(parent => parent.uuid === record.parentUuid) : null])
    assert.deepEqual(matchLegacyClaudeEvidence(final, undefined, saved.nativeId!, finished),
      { nativeId: saved.nativeId, final: saved.text }, JSON.stringify(markers))
  })
  const recovering = async (...args: string[]) => JSON.parse((await runCli(process.execPath, ['server/recovery-cli.ts', ...args],
    { env: { ...process.env, ...settings }, windowsHide: true, timeout: 10_000 })).stdout)
  await assert.rejects(recovering('stage-legacy-peer-takeover', archive, '--all', candidate, '--source-stopped', '--claude-evidence'),
    /原生接管映射参数无效/)
  const staged = await recovering('stage-legacy-peer-takeover', archive, '--all', candidate, '--source-stopped', '--claude-evidence', bindings)
  assert.equal(staged.claudeCheckpoints, 2)
  assert.deepEqual([staged.history, staged.queued, staged.needsReview], [2, 3, 0])
  assert.equal(staged.mergedPending, 1)
  const verified = await recovering('verify-legacy-peer-takeover', candidate)
  assert.equal(verified.claudeCheckpoints, 2)
  assert.equal(verified.mergedPending, 1)
  await assert.rejects(recovering('audit-legacy-peer-takeover', archive, candidate), /需要接管时使用的原生轮次映射/)
  const audited = await recovering('audit-legacy-peer-takeover', archive, candidate, '--claude-evidence', bindings)
  assert.deepEqual(audited.audit, { sessions: 4, turns: 6, workspaces: 4, threads: 0, checkpoints: 2, merged: 1, messages: 5 })
  assert.equal(inputs.length, 3)
  let heldId = ''
  let inFlightId = ''
  await withTakeoverCandidate(candidate, { LINGNET_CODEX_HOME: '', LINGNET_DSH_HOME: '', ...settings }, nodeId, 'claude-code', async (base, get, held) => {
    const [reply, fresh, recoveredChild] = await Promise.all([get(row.id), get(pendingTurn), get(archivedChild)])
    assert.equal(reply.result_report?.final_message, 'Claude 接管续接答复', JSON.stringify(reply))
    assert.equal(fresh.result_report?.final_message, '首次投递答复')
    assert.equal(recoveredChild.result_report?.final_message, priorReply)
    const merged = await get(activeMergeId)
    assert.deepEqual(merged.result_report, reply.result_report)
    const replay = await fetch(base + '/api/device-agent/sessions/' + row.session_id + '/turns', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requester: row.requester, instruction: activeMergeInstruction, request_type: row.request_type,
        steer: true, context: { request_id: activeMergeId + '-receipt' } }), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(replay.status, 200)
    assert.deepEqual(await replay.json(), merged)
    assert.equal((await get(final.id)).result_report?.final_message, saved.text)
    await verify?.(base, row.session_id, final.session_id)
    const result = await fetch(base + '/api/lingnet/sessions/' + row.session_id + '/turns', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requester: row.requester, instruction: heldInstruction, runtime: 'claude-code',
        model, context: { request_id: heldRequest } }), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(result.status, 200)
    heldId = (await result.json()).id
    assert.deepEqual(await Promise.race([held!, delay(15_000, undefined, { ref: false })]), { held: heldId })

    const started = await fetch(base + '/api/lingnet/sessions/' + final.session_id + '/turns', {
      method: 'POST', headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requester: row.requester, instruction: inFlightInstruction, runtime: 'claude-code',
        model, context: { request_id: inFlightRequest } }), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(started.status, 200)
    inFlightId = (await started.json()).id
    const deadline = Date.now() + 12_000
    for (;;) {
      const response = await fetch(base + '/api/sessions/claude-code/' + final.session_id, { signal: AbortSignal.timeout(4_000) })
      const view = await response.json()
      if (view.turn?.text?.includes(inFlightPartial)) break
      assert.ok(Date.now() < deadline, 'Claude CLI 未收到隔离部分答复')
      await delay(75)
    }
  }, heldRequest)
  assert.equal(inputs.length, 7)
  const resumed = inputs.find(input => input.at(-1)?.includes('继续完成原始请求'))
  assert.equal(resumed?.filter(input => input.includes(row.instruction)).length, 1)
  assert.equal(resumed?.filter(input => input.includes(activeMergeInstruction)).length, 1)
  assert.equal(inputs.filter(input => input.at(-1)?.includes(pendingPrompt)).length, 1)

  const frozen = join(scratch, 'frozen')
  const bundle = join(scratch, 'rollback.json')
  const oldData = join(scratch, 'legacy-node')
  const backup = await recovering('backup', 'native', candidate, frozen)
  const exported = await recovering('export-legacy-peer-rollback', archive, frozen, bundle, '--source-stopped')
  assert.equal(exported.sessions, 4)
  assert.equal(exported.recoveredFinals, 1)
  const restored = await runCli(python!, ['-m', 'lingnet.peer_task_rollback', '--data-dir', oldData, '--target-stopped', bundle], {
    env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1' }, windowsHide: true, timeout: 12_000,
  })
  assert.deepEqual(JSON.parse(restored.stdout), { sessions: 4, turns: 7, alreadyApplied: 0, ready: 1, resuming: 1 })
  const stagedRollback = JSON.parse(await readFile(bundle, 'utf8'))
  assert.equal(stagedRollback.format, 'lingnet-peer-task-rollback-v3')
  assert.deepEqual(stagedRollback.continuations, [{ id: inFlightId, nativeId: saved.nativeId, children: [], guidance: [] }])
  await resumeOnLegacy(scratch, settings, oldData, final.session_id, inFlightId)
  const recoveredDir = join(scratch, 'restored-archive')
  await stageLegacySnapshot(recoveredDir, oldData)
  const recovered = await openLegacyPeerTasks(recoveredDir)
  try {
    assert.equal((recovered.session(row.session_id).runtime_threads as Record<string, string>)['claude-code'], id)
    assert.deepEqual(recovered.turn(row.id).result_report, recovered.turn(activeMergeId).result_report)
    assert.equal((recovered.turn(final.id).result_report as { final_message: string }).final_message, saved.text)
    const completed = recovered.turn(heldId)
    assert.equal(completed.status, 'completed')
    assert.equal((completed.context as Record<string, unknown>).request_id, heldRequest)
    const report = completed.result_report as Record<string, unknown>
    for (const [key, value] of Object.entries(heldReply)) assert.deepEqual(report[key], value)
    assert.ok(Number(completed.finished_at) >= Number(completed.started_at))
    assert.ok(Number(completed.finished_at) <= backup.capturedAt / 1000)
    assert.equal((recovered.session(final.session_id).runtime_threads as Record<string, string>)['claude-code'], saved.nativeId)
    const continued = recovered.turn(inFlightId)
    assert.equal((continued.result_report as { final_message: string }).final_message, inFlightReply)
    assert.equal(recovered.evidence.needsReview, 0)
  } finally { recovered.close() }
  assert.equal(inputs.length, 8)
  const reopened = inputs.at(-1)!
  assert.match(reopened.at(-1)!, /^继续完成原始请求。/m)
  assert.match(reopened.at(-1)!, /【原请求供核对】[\s\S]*隔离回切中已送达的请求/)
  assert.ok(reopened.slice(0, -1).filter(message => message.includes(inFlightInstruction)).length <= 1)
  assert.equal(inputs.filter(input => input.at(-1)?.includes(inFlightInstruction) &&
    !input.at(-1)?.includes('继续完成原始请求。')).length, 1)
}

async function resumeOnLegacy(scratch: string, settings: NodeJS.ProcessEnv, data: string, session: string, turn: string) {
  const old = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve-tasks'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken,
      LINGNET_FIXTURE_TASK_DATA: data, LINGNET_FIXTURE_TASK_WORKDIR: scratch, LINGNET_FIXTURE_TASK_RESUME: '1',
      LINGNET_FIXTURE_TASK_EXPORT: '0', LINGNET_FIXTURE_TASK_CLAUDE: executable,
      LINGNET_FIXTURE_TASK_MODEL_ORIGIN: settings.LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL,
      LINGNET_FIXTURE_TASK_HOME: settings.LINGNET_CLAUDE_HOME } })
  const exited = once(old, 'close')
  try {
    const origin = await listening(old)
    const headers = { Authorization: 'Bearer ' + fixtureToken }
    const receipt = await fetch(origin + '/api/device-agent/turns/' + turn + '?wait=18', {
      headers, signal: AbortSignal.timeout(20_000),
    })
    assert.equal(receipt.status, 200)
    const result = await receipt.json()
    assert.equal(result.id, turn)
    assert.equal(result.session_id, session)
    assert.equal(result.context.request_id, inFlightRequest)
    assert.equal(result.status, 'completed', result.error_message)
    assert.equal(result.result_report.final_message, inFlightReply)
    const alias = await fetch(origin + '/api/lingnet/turns/' + turn, { headers, signal: AbortSignal.timeout(5_000) })
    assert.deepEqual(await alias.json(), result)
  } finally {
    old.stdin.end()
    const watchdog = setTimeout(() => old.kill(), 5000).unref()
    try { await exited } finally { clearTimeout(watchdog) }
  }
}

export async function runClaudeTakeoverFixture(verify?: Verify) {
  const temp = await realpath(tmpdir())
  const scratch = await mkdtemp(join(temp, 'lingnet-old-claude-evidence-'))
  try { await runInScratch(scratch, verify) }
  finally {
    const actual = await realpath(scratch)
    if (actual !== scratch || dirname(actual) !== temp) throw new Error('Claude 测试临时目录边界不符')
    // Windows can hold short-lived file handles after the fixture processes exit.
    await rm(actual, { recursive: true, maxRetries: 8, retryDelay: 200 })
  }
}

async function runInScratch(scratch: string, verify?: Verify) {
  const home = join(scratch, 'claude')
  mkdirSync(home)
  const readPath = join(scratch, 'read-fixture.txt')
  writeFileSync(readPath, '隔离的只读测试内容')
  const final = oldTurn('old-claude-final')
  const row = oldTurn('old-claude-interrupted')
  const inputs: string[][] = []
  const gates = { main: gate(), finishTool: gate(), merged: gate() }
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages') || (req.headers.authorization !== 'Bearer claude-fixture' && req.headers['x-api-key'] !== 'claude-fixture')) {
      return res.writeHead(404).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const messages = JSON.parse(body).messages as { role: string; content: { type: string; text?: string }[] | string }[]
    const user = messages.filter(message => message.role === 'user').map(message =>
      typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
    inputs.push(user)
    const latest = user.at(-1) ?? ''
    if (latest.includes('继续完成原始请求')) streamClaude(res, latest.includes(inFlightInstruction)
      ? inFlightReply : 'Claude 接管续接答复')
    else if (latest.includes(inFlightInstruction)) streamClaude(res, inFlightPartial, undefined, true)
    else if (latest.includes(heldInstruction)) streamClaude(res, JSON.stringify(heldReply))
    else if (latest.includes(pendingPrompt)) streamClaude(res, '首次投递答复')
    else if (latest.includes(final.instruction)) streamClaude(res, '旧轮过程|Claude 旧轮保存答复')
    else if (latest.includes(row.instruction)) {
      gates.main.open()
      await gates.finishTool.wait
      streamClaude(res, undefined, readPath)
    }
    else {
      streamClaude(res)
      if (body.includes('在途接管的并入请求')) gates.merged.open()
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const settings = claudeFixtureSettings(scratch, home, origin)
  try {
    await rehearse(scratch, settings, row, gates, inputs, verify, final)
  } finally {
    gates.finishTool.open()
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
}
