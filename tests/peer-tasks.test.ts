import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { NativeRunner } from '../server/harness.ts'
import { connectPeerTasks } from '../server/peer-task-client.ts'
import { admitPeerTask } from '../server/peer-task-intake.ts'
import { Repository } from '../server/repository.ts'
import { databaseName } from '../server/storage-snapshot.ts'
import { fixtureInboxHeaders, fixtureToken, listening, notificationRecorder, startPeerFixture } from './peer-fixture.ts'
import { createClient } from '../src/client.ts'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const codex = process.env.LINGNET_TEST_LEGACY_CODEX
const exec = promisify(execFile)

async function origin(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

async function stop(server: Server) {
  const finished = new Promise<void>(resolve => server.close(() => resolve()))
  server.closeAllConnections()
  await finished
}

test('node task client verifies peer identity and explicit capabilities before a submission', async () => {
  let writes = 0
  let capabilities = ['turns']
  let status = 'available'
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.method === 'GET') return response.end(JSON.stringify({ device_id: 'example-peer', status, capabilities }))
    writes++
    response.writeHead(400).end('{}')
  })
  const base = await origin(server) + '/api/lingnet'
  try {
    await assert.rejects(connectPeerTasks(base, fixtureToken, 'wrong-peer'), /身份与预期不符/)
    const connection = await connectPeerTasks(base, fixtureToken, 'example-peer')
    const sender = { id: 'task-client' }
    await assert.rejects(connection.submit('path/escape', { instruction: 'test' }, sender), /固定请求编号无效/)
    await assert.rejects(connection.submit('task-1', { instruction: 'test', runtime: 'codex' }, sender), /不支持逐条指定/)
    await assert.rejects(connection.submit('task-1', { instruction: 'test', steer: true }, sender, 'session-1'), /对端支持/)
    await assert.rejects(connection.cancel('turn-1'), /不支持取消/)
    status = 'disabled'
    const disabled = await connectPeerTasks(base, fixtureToken, 'example-peer')
    await assert.rejects(disabled.submit('task-1', { instruction: 'test' }, sender), /关闭任务接待/)
    capabilities = []
    await assert.rejects(connectPeerTasks(base, fixtureToken, 'example-peer'), /未声明节点任务/)
    assert.equal(writes, 0)
  } finally { await stop(server) }
})

test('installed legacy router and Codex CLI support task delivery and historical reads across switch and rollback',
  { skip: !legacy || !python || !codex, timeout: 110_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-task-cli-'))
  const admin = 'lna_isolated-node-task-admin'
  const model = 'gpt-5.5'
  const modelBodies: string[] = []
  let cancelledOnModel!: () => void
  const atModel = new Promise<void>(resolve => { cancelledOnModel = resolve })
  let acceptedByModel!: () => void
  const atInFlightModel = new Promise<void>(resolve => { acceptedByModel = resolve })
  const latestPrompt = (body: string) => (JSON.parse(body).input as { role?: string; content?: { text?: string }[] }[])
    .filter(item => item.role === 'user').at(-1)?.content?.map(content => content.text ?? '').join('\n') ?? ''
  const provider = createServer(async (request, reply) => {
    if (request.url !== '/v1/responses' || request.headers.authorization !== 'Bearer synthetic') return reply.writeHead(401).end()
    let body = ''
    for await (const chunk of request) body += chunk
    modelBodies.push(body)
    if (body.includes('fixture wait to cancel')) return cancelledOnModel()
    const marker = body.includes('fixture receiver follow-up') ? '新版续轮回执' : body.includes('fixture receiver original')
      ? '新版首轮回执' : body.includes('fixture follow-up task') ? '续轮回执' : '首轮回执'
    const message = { type: 'message', id: 'msg_fixture_' + modelBodies.length, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: marker, annotations: [] }] }
    const response = { id: 'resp_fixture_' + modelBodies.length, object: 'response', model, status: 'completed', output: [message],
      usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } }
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: message.id, delta: marker },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response },
    ]
    reply.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
    for (const [sequence_number, event] of events.entries()) {
      reply.write('event: ' + event.type + '\ndata: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
      if (sequence_number === 2 && latestPrompt(body).includes('fixture receiver rollback-inflight')) {
        acceptedByModel()
        return
      }
    }
    reply.end()
  })
  const providerOrigin = await origin(provider)
  const legacyData = join(scratch.path, 'legacy-node')
  const legacyEnvironment = { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken,
    LINGNET_FIXTURE_ADMIN_TOKEN: admin, LINGNET_FIXTURE_TASK_HOME: join(scratch.path, 'old-codex'),
    LINGNET_FIXTURE_TASK_DATA: legacyData, LINGNET_FIXTURE_TASK_WORKDIR: scratch.path,
    LINGNET_FIXTURE_TASK_CODEX: codex, LINGNET_FIXTURE_TASK_MODEL_ORIGIN: providerOrigin }
  const startLegacy = (seed: boolean) => spawn(python!, ['tests/peer-legacy-fixture.py', 'serve-tasks'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...legacyEnvironment, LINGNET_FIXTURE_TASK_EXPORT: seed ? '1' : '0', LINGNET_FIXTURE_TASK_RESUME: seed ? '0' : '1' },
  })
  const old = startLegacy(true)
  const exited = once(old, 'close')
  let upstream = ''
  let replacement: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  let receiver: ReturnType<typeof spawn> | undefined
  let receiverExit: Promise<unknown> | undefined
  async function stopReceiver() {
    const child = receiver
    if (!child) return
    receiver = undefined
    if (child.connected) child.send('shutdown')
    const watchdog = setTimeout(() => child.kill(), 8000).unref()
    try { await receiverExit } finally { clearTimeout(watchdog) }
  }
  const submissions: string[] = []
  let pollTurn = ''
  let polling!: () => void
  const atPoll = new Promise<void>(resolve => { polling = resolve })
  const gateway = createServer(async (request, reply) => {
    try {
      let body = ''
      for await (const chunk of request) body += chunk
      const isCreate = request.method === 'POST' && request.url?.endsWith('/sessions')
      if (isCreate) submissions.push(body)
      if (pollTurn && request.url?.includes('/turns/' + pollTurn + '?wait=')) polling()
      const result = await fetch(upstream + request.url, { method: request.method,
        headers: { Authorization: request.headers.authorization ?? '', 'Content-Type': 'application/json' },
        ...(body ? { body } : {}) })
      const content = await result.text()
      if (isCreate && submissions.length === 1 && result.ok) return reply.destroy()
      reply.writeHead(result.status, { 'Content-Type': 'application/json' }).end(content)
    } catch { reply.writeHead(502).end() }
  })

  try {
    upstream = await listening(old)
    const base = await origin(gateway)
    const cli = async (prefix: string, command: string, args: string[], body?: object) => {
      const child = spawn(process.execPath, ['server/peer-cli.ts', command, base + prefix, 'ln-legacy-fixture', ...args], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LINGNET_PEER_TOKEN: fixtureToken, LINGNET_NODE_ID: 'fixture-client', LINGNET_NODE_NAME: '测试客户端' },
      })
      const deadline = setTimeout(() => child.kill(), 18_000).unref()
      let stdout = '', stderr = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      child.stdin.end(body ? JSON.stringify(body) : undefined)
      try {
        const [code] = await once(child, 'close')
        assert.equal(code, 0, stderr)
        return JSON.parse(stdout)
      } finally { clearTimeout(deadline) }
    }
    const modern = '/api/lingnet'
    const compat = '/api/device-agent'
    const task = { instruction: 'fixture initial task', title: '互通测试', local_session: 'logical-local-session',
      request_type: 'diagnose', runtime: 'codex', model, context: { request_id: 'reserved-field' } }
    const first = await cli(modern, 'submit-task', ['fixture-task-1'], task)
    assert.equal(submissions.length, 2)
    assert.equal(submissions[0], submissions[1])
    assert.equal(first.context.request_id, 'fixture-task-1')
    assert.equal(first.context._lingnet.origin, 'fixture-client')
    assert.equal(first.requester.session, task.local_session)
    const finished = await cli(compat, 'task-status', [first.id, '12'])
    assert.equal(finished.status, 'completed', finished.error_message)
    assert.equal(finished.result_report.final_message, '首轮回执')
    assert.equal(modelBodies.length, 1)
    const connection = await connectPeerTasks(base + compat, fixtureToken, 'ln-legacy-fixture')
    await assert.rejects(connection.submit('fixture-task-1', { ...task, instruction: 'different instruction' },
      { id: 'fixture-client' }), /已关联另一条任务/)

    const appended = await cli(compat, 'submit-task', ['fixture-task-2', first.session_id],
      { instruction: 'fixture follow-up task', runtime: 'codex', model })
    assert.notEqual(appended.id, first.id)
    const followup = await cli(modern, 'task-status', [appended.id, '12'])
    assert.equal(followup.status, 'completed', followup.error_message)
    assert.equal(followup.result_report.final_message, '续轮回执')
    assert.equal(modelBodies.length, 2)
    assert.match(modelBodies[1]!, /fixture initial task/)
    const listed = await cli(compat, 'task-list', ['1'])
    assert.deepEqual(listed.map((row: { id: string; title: string }) => [row.id, row.title]), [[first.session_id, task.title]])
    const history = await cli(modern, 'task-session', [first.session_id])
    assert.deepEqual(history.turns.map((row: { id: string }) => row.id), [first.id, appended.id])

    const hanging = await cli(modern, 'submit-task', ['fixture-task-3'], { instruction: 'fixture wait to cancel' })
    await Promise.race([atModel, delay(12_000, undefined, { ref: false }).then(() => { throw new Error('旧版运行器未接通隔离模型') })])
    pollTurn = hanging.id
    const pending = cli(modern, 'task-status', [hanging.id, '12'])
    pending.catch(() => {})
    await Promise.race([atPoll, delay(5_000, undefined, { ref: false }).then(() => { throw new Error('节点状态未发出长等待') })])
    await cli(compat, 'task-cancel', [hanging.id])
    const stopped = await pending
    assert.equal(stopped.status, 'failed')
    assert.equal(stopped.stage_label, '已取消')
    const candidate = join(scratch.path, 'candidate')
    const recovery = async (args: string[]) => JSON.parse((await exec(process.execPath, ['server/recovery-cli.ts', ...args], {
      timeout: 12_000, windowsHide: true, env: { ...process.env, LINGNET_LEGACY_URL: upstream, LINGNET_LEGACY_TOKEN: admin },
    })).stdout)
    const adminHeaders = { Authorization: 'Bearer ' + admin }
    const taskExport = upstream + '/api/lingnet/admin/task-export'
    const deniedExport = await fetch(taskExport, { headers: { Authorization: 'Bearer ' + fixtureToken } })
    assert.equal(deniedExport.status, 401)
    await deniedExport.body?.cancel()
    const legacyList = await fetch(base + '/api/lingnet/admin/targets/self/sessions?limit=200', { headers: adminHeaders }).then(result => result.json())
    assert.equal(legacyList.length, 200)
    assert.ok(legacyList.every((row: { title: string }) => row.title !== '历史任务 0'))
    const counts = { sessions: 207, turns: 208, needsReview: 0, requestConflicts: 0 }
    assert.deepEqual(await recovery(['stage-legacy-peer-tasks', 'ln-legacy-fixture', candidate]), counts)
    assert.deepEqual(await recovery(['verify-legacy-peer-tasks', candidate]), { ...counts, nodeId: 'ln-legacy-fixture' })
    const { runtime_threads, runtime_thread_id, ...conversation } = await recovery(['inspect-legacy-peer-tasks', candidate, first.session_id])
    assert.deepEqual(conversation, history)
    assert.match(runtime_thread_id, /^[a-z0-9-]+$/i)
    assert.equal(runtime_threads.codex, runtime_thread_id)
    const archived = await recovery(['inspect-legacy-peer-tasks', candidate, hanging.session_id])
    assert.deepEqual(archived.turns, [stopped])
    const entries = await recovery(['inspect-legacy-peer-tasks', candidate])
    assert.equal(entries.length, 207)
    const oldest = entries.find((row: { title: string }) => row.title === '历史任务 0')
    assert.equal(oldest.runtime_threads.codex, 'fixture-native-0')
    const oldestConversation = await recovery(['inspect-legacy-peer-tasks', candidate, oldest.id])
    assert.equal(oldestConversation.turns[0].result_report.final_message, '旧版答复 0')
    const oldestTurn = oldestConversation.turns[0].id
    const legacySource = upstream
    const probe = async (prefix: string, sessionId: string, turnId: string) => JSON.parse((await exec(python!,
      ['tests/peer-legacy-fixture.py', 'probe-task-history', base + prefix, sessionId, turnId], {
        timeout: 12_000, windowsHide: true, env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken },
      })).stdout)
    const before = await probe(compat, oldest.id, oldestTurn)
    replacement = await startPeerFixture('ln-legacy-fixture', false, '', false, undefined, { taskArchive: candidate, taskArchiveV1: true })
    upstream = replacement.origin
    assert.deepEqual(await probe(compat, oldest.id, oldestTurn), before)
    assert.deepEqual(await probe(modern, oldest.id, oldestTurn), before)
    const caps = await (await fetch(base + modern + '/manifest', { headers: { Authorization: 'Bearer ' + fixtureToken } })).json()
    assert.deepEqual(caps.capabilities, ['speedtest', 'turn_history'])
    assert.deepEqual(await cli(compat, 'task-status', [oldestTurn, '12']), before.turn)
    const denied = await fetch(base + modern + '/sessions', { method: 'POST', headers: { Authorization: 'Bearer ' + fixtureToken }, body: '{}' })
    assert.equal(denied.status, 405)
    await denied.body?.cancel()
    upstream = legacySource
    assert.deepEqual(await probe(compat, oldest.id, oldestTurn), before)
    await replacement.stop()
    assert.equal(modelBodies.length, 3)

    const home = join(scratch.path, 'receiver-codex')
    const notifications = notificationRecorder(join(scratch.path, 'task-notifications.jsonl'))
    const initialWorkdir = join(scratch.path, 'device-work-initial')
    const nextWorkdir = join(scratch.path, 'device-work-next')
    mkdirSync(home)
    mkdirSync(initialWorkdir)
    mkdirSync(nextWorkdir)
    writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
model = "gpt-5.5"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Isolated receiver"
wire_api = "responses"
base_url = "${providerOrigin}/v1"
env_key = "FIXTURE_RECEIVER_KEY"
`)
    const startReceiver = async (data = join(scratch.path, 'native-receiver'), runtimeHome = home,
      providerKey = 'FIXTURE_RECEIVER_KEY', initialPermission = 'default') => {
      const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
      receiver = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
        ...process.env, LINGNET_PORT: '0', LINGNET_DATA_DIR: data, LINGNET_WORKDIR: scratch.path,
        LINGNET_PEER_WORKDIR: initialWorkdir, LINGNET_WORKDIRS: JSON.stringify([nextWorkdir]),
        LINGNET_PEER_PERMISSION_MODE: initialPermission, LINGNET_PEER_CODEX_WORKSPACE_WRITE: '1',
        LINGNET_PEER_NOTIFY: '1', LINGNET_PEER_NOTIFY_COMMAND: JSON.stringify(notifications.command),
        LINGNET_IN_MEMORY: '0', LINGNET_NATIVE: '1', LINGNET_NODE_ID: 'ln-legacy-fixture', LINGNET_NODE_TOKEN: fixtureToken,
        LINGNET_PEER_TASKS: '1', LINGNET_PEER_DIRECTORY: '1', LINGNET_PEER_TASK_ARCHIVE_DIR: candidate, LINGNET_PEER_TASK_ARCHIVE_V1: '1',
        LINGNET_PEER_INBOX_ADMIN_TOKEN: fixtureInboxHeaders.Authorization.slice(7), LINGNET_LEGACY_URL: '', LINGNET_RECOVERY: '0',
        LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
        LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_HOME: runtimeHome, LINGNET_CODEX_MODEL: model,
        LINGNET_CODEX_MODELS: `${model},gpt-5.4`, LINGNET_CODEX_DISCOVER: '0',
        LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_SUPPLIERS: '[]',
        ['LINGNET_CODEX_ENV_' + providerKey]: 'synthetic', LINGNET_DSH_HOME: '', LINGNET_CLAUDE_HOME: '',
      } })
      receiverExit = once(receiver, 'close')
      upstream = await listening(receiver)
    }
    const receive = async (prefix: string, phase: string, session?: string, useDefaults = false) => JSON.parse((await exec(python!,
      ['tests/peer-legacy-fixture.py', 'probe-task-intake', base + prefix, phase, session ?? '-', ...(useDefaults ? ['-', '-'] : [])], {
        timeout: 26_000, windowsHide: true, env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken },
      })).stdout)
    await startReceiver(undefined, undefined, undefined, 'bypassPermissions')
    const settings = createClient(upstream + '/api').peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
    const initial = await settings.device()
    assert.equal(initial.config.permission, 'bypassPermissions')
    assert.equal(initial.permissionBlocked, true)
    assert.equal(initial.status, 'degraded')
    const unauthorizedMode = await fetch(base + compat + '/sessions', { method: 'POST',
      headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requester: { id: 'fixture-device' }, instruction: 'should not dispatch', context: { request_id: 'not-permitted' } }) })
    assert.equal(unauthorizedMode.status, 409)
    assert.match(await unauthorizedMode.text(), /权限未在接待运行器中开放/)
    const unavailable = await fetch(base + modern + '/manifest', { headers: { Authorization: 'Bearer ' + fixtureToken } }).then(response => response.json())
    assert.equal(unavailable.status, 'degraded')
    assert.ok(!unavailable.capabilities.includes('turns') && unavailable.capabilities.includes('turn_history'))
    const paused = await settings.saveDevice(initial.revision, { acceptTasks: false })
    const rejected = await fetch(base + compat + '/sessions', { method: 'POST',
      headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' }, body: JSON.stringify(task) })
    assert.equal(rejected.status, 409)
    assert.match(await rejected.text(), /已暂停接待/)
    assert.equal((await probe(compat, oldest.id, oldestTurn)).turn.id, oldestTurn)
    await assert.rejects(settings.saveDevice(paused.revision, { idleSeconds: 59 }), /60 至 7200/)
    await assert.rejects(settings.saveDevice(paused.revision, { workdir: home }), /已开放的接待工作目录/)
    await settings.saveDevice(paused.revision, { acceptTasks: true, runtime: 'codex', model: 'gpt-5.4', permission: 'default',
      workdir: initialWorkdir, role: 'secretary', roleNotes: '隔离接待角色甲', idleSeconds: 75 })
    const firstReceived = await receive(compat, 'original', undefined, true)
    if (firstReceived.turn.status !== 'completed') {
      const response = await fetch(upstream + '/api/sessions/codex/' + firstReceived.session.id)
      const view = await response.json()
      assert.fail(JSON.stringify({ stage: firstReceived.turn.stage_label, requests: modelBodies.length,
        text: view.turn?.text, queue: view.queue?.map((row: { state: string; error?: string }) => [row.state, row.error]) }))
    }
    assert.equal(firstReceived.turn.result_report.final_message, '新版首轮回执')
    assert.deepEqual(await notifications.wait(1), [{ title: '灵网 · 隔离旧客户端', body: '新版首轮回执' }])
    assert.equal(firstReceived.turn.model, 'gpt-5.4')
    assert.equal(firstReceived.session.turns.length, 1)
    assert.equal(modelBodies.length, 4)
    assert.equal(JSON.parse(modelBodies[3]!).model, 'gpt-5.4')
    assert.match(modelBodies[3]!, /隔离接待角色甲/)
    assert.match(modelBodies[3]!, /device-work-initial/)
    assert.ok(!JSON.stringify(firstReceived).includes('隔离接待角色甲'))
    const initialSession = await createClient(upstream + '/api').conversation({ ai: 'codex', id: firstReceived.session.id })
    assert.equal(initialSession.session.cwd, initialWorkdir)
    await stopReceiver()
    await startReceiver()
    assert.deepEqual((await receive(modern, 'original', undefined, true)).turn, firstReceived.turn)
    assert.equal(modelBodies.length, 4)
    const resumedSettings = createClient(upstream + '/api').peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
    const beforeFollow = await resumedSettings.device()
    assert.equal(beforeFollow.config.idleSeconds, 75)
    await resumedSettings.saveDevice(beforeFollow.revision, { workdir: nextWorkdir, roleNotes: '隔离接待角色乙', notify: false, permission: 'acceptEdits' })
    const followReceived = await receive(modern, 'follow-up', firstReceived.session.id)
    assert.equal(followReceived.turn.result_report.final_message, '新版续轮回执')
    assert.equal(notifications.read().length, 1)
    assert.deepEqual(followReceived.session.turns.map((row: { id: string }) => row.id), [firstReceived.turn.id, followReceived.turn.id])
    assert.equal(modelBodies.length, 5)
    assert.match(modelBodies[4]!, /fixture receiver original/)
    assert.match(modelBodies[4]!, /隔离接待角色乙/)
    assert.match(modelBodies[4]!, /device-work-next/)
    const followed = await createClient(upstream + '/api').conversation({ ai: 'codex', id: firstReceived.session.id })
    assert.equal(followed.session.cwd, nextWorkdir)
    assert.equal((await probe(compat, oldest.id, oldestTurn)).turn.id, oldestTurn)
    const archivedReplay = await fetch(base + modern + '/sessions', { method: 'POST',
      headers: { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...task, context: { request_id: 'fixture-task-1' } }) })
    assert.equal(archivedReplay.status, 409)
    await archivedReplay.body?.cancel()
    await stopReceiver()
    old.stdin.end()
    await exited
    assert.equal(old.exitCode, 0)

    const takeover = join(scratch.path, 'takeover')
    const staged = await recovery(['stage-legacy-peer-takeover', candidate, '--all', takeover, '--source-stopped'])
    assert.deepEqual(staged, { nodeId: 'ln-legacy-fixture', sessions: 207, turns: 208, history: 208, queued: 0, needsReview: 0, runtimes: ['codex'] })
    const verified = await recovery(['verify-legacy-peer-takeover', takeover])
    assert.equal(verified.sessions, staged.sessions)
    assert.equal(verified.turns, staged.turns)
    const audited = await recovery(['audit-legacy-peer-takeover', candidate, takeover])
    assert.equal(audited.audit.sessions, staged.sessions)
    assert.equal(audited.audit.turns, staged.turns)
    assert.equal(audited.audit.messages, staged.turns * 2)
    await startReceiver(takeover, join(scratch.path, 'old-codex'), 'LINGNET_FIXTURE_TASK_MODEL_KEY')
    assert.deepEqual(await cli(compat, 'submit-task', ['fixture-task-1'], task), finished)
    assert.equal(modelBodies.length, 5)
    const continued = await receive(modern, 'takeover-follow', first.session_id)
    assert.equal(continued.turn.status, 'completed', continued.turn.error_message)
    assert.deepEqual(continued.session.turns.map((row: { id: string }) => row.id), [finished.id, followup.id, continued.turn.id])
    assert.equal(modelBodies.length, 6)
    assert.match(modelBodies[5]!, /fixture follow-up task/)
    const providerMetadata = JSON.parse(modelBodies[5]!).client_metadata
    assert.equal(JSON.parse(providerMetadata['x-codex-turn-metadata']).thread_id, runtime_thread_id)
    assert.equal((await cli(modern, 'task-list', ['200'])).filter((row: { id: string }) => row.id === first.session_id).length, 1)
    assert.deepEqual((await probe(modern, oldest.id, oldestTurn)).turn, before.turn)
    const fresh = await receive(compat, 'takeover-new')
    assert.equal(fresh.turn.status, 'completed', fresh.turn.error_message)
    assert.equal(modelBodies.length, 7)
    await stopReceiver()

    const phases = ['rollback-queued-first', 'rollback-queued-second']
    const inFlightPhase = 'rollback-inflight'
    const offline = new Repository(join(takeover, databaseName('native')), false, false, true)
    let queued: string[]
    let acceptedId: string
    let acceptedThread: string
    try {
      const admission = { defaultRuntime: 'codex' as const, catalog: () => ({ models: [model], defaultModel: model }) }
      const taskInput = (phase: string) => ({ requester: { id: 'legacy-caller', display_name: '隔离旧客户端' },
        runtime: 'codex' as const, model, instruction: 'fixture receiver ' + phase, context: { request_id: 'receiver-' + phase } })
      acceptedId = admitPeerTask(offline, 'ln-legacy-fixture', admission, taskInput(inFlightPhase), fresh.session.id).turnId
      const claimed = offline.claim()
      assert.ok(claimed?.attempt?.nativeId && claimed.item.id === acceptedId)
      const attempt = claimed.attempt
      acceptedThread = claimed.attempt.nativeId
      const native = new NativeRunner(scratch.path, {
        LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_HOME: join(scratch.path, 'old-codex'),
        LINGNET_CODEX_MODEL: model, LINGNET_CODEX_ENV_LINGNET_FIXTURE_TASK_MODEL_KEY: 'synthetic',
        LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_DISCOVER: '0',
      })
      const interrupted = new AbortController()
      let checkpointThread: string | undefined
      const flight = assert.rejects(native.run({
        ai: 'codex', nativeId: acceptedThread, model, sandbox: 'read-only', prompt: taskInput(inFlightPhase).instruction,
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(15_000)]), delta() {},
        checkpoint(nativeId, accepted) {
          if (!accepted) return
          offline.saveNativeAttempt(acceptedId, { ...attempt, nativeId, accepted })
          checkpointThread = nativeId
        },
      }))
      try {
        await Promise.race([atInFlightModel, delay(12_000, undefined, { ref: false }).then(() => assert.fail('隔离请求未到达模型'))])
        await delay(200)
        assert.equal(checkpointThread, acceptedThread)
      } finally {
        interrupted.abort()
        await flight
      }
      queued = phases.map(phase => admitPeerTask(offline, 'ln-legacy-fixture', {
        defaultRuntime: 'codex', catalog: () => ({ models: [model], defaultModel: model }),
      }, { requester: { id: 'legacy-caller', display_name: '隔离旧客户端' }, runtime: 'codex', model,
        instruction: 'fixture receiver ' + phase, context: { request_id: 'receiver-' + phase },
      }, first.session_id).turnId)
      for (const id of queued) assert.equal(offline.peerTask(id)?.started_at, null)
    } finally { offline.close() }

    const frozen = join(scratch.path, 'frozen-takeover')
    const rollback = join(scratch.path, 'rollback.json')
    await recovery(['backup', 'native', takeover, frozen])
    const exported = await recovery(['export-legacy-peer-rollback', candidate, frozen, rollback, '--source-stopped'])
    assert.deepEqual(exported, { nodeId: 'ln-legacy-fixture', sessions: 2, turns: 7, ready: 3, resuming: 1 })
    const apply = async (file: string) => JSON.parse((await exec(python!, ['-m', 'lingnet.peer_task_rollback',
      '--data-dir', legacyData, '--target-stopped', file], { env: legacyEnvironment, windowsHide: true, timeout: 12_000 })).stdout)
    const conflict = join(scratch.path, 'rollback-conflict.json')
    const altered = JSON.parse(readFileSync(rollback, 'utf8'))
    const inserted = altered.changes.find((change: { before: unknown }) => change.before === null)
    assert.ok(inserted)
    inserted.before = inserted.after
    writeFileSync(conflict, JSON.stringify(altered))
    await assert.rejects(apply(conflict), /旧节点会话已变化/)
    assert.deepEqual(await apply(rollback), { sessions: 2, turns: 5, alreadyApplied: 0, ready: 3, resuming: 1 })
    assert.deepEqual(await apply(rollback), { sessions: 0, turns: 0, alreadyApplied: 2, ready: 3, resuming: 1 })
    assert.equal(modelBodies.length, 8)

    const rolledBack = startLegacy(false)
    const rollbackExit = once(rolledBack, 'close')
    try {
      upstream = await listening(rolledBack)
      for (const [index, phase] of phases.entries()) {
        const completed = await receive(compat, phase, first.session_id)
        assert.equal(completed.turn.id, queued[index])
        assert.equal(completed.turn.status, 'completed', completed.turn.error_message)
        assert.equal(completed.turn.context._lingnet_resumes, undefined)
      }
      const recovered = await receive(compat, inFlightPhase, fresh.session.id)
      assert.equal(recovered.turn.id, acceptedId)
      assert.equal(recovered.turn.status, 'completed', recovered.turn.error_message)
      assert.equal(modelBodies.length, 11)
      const [resumed] = modelBodies.slice(8).filter(body => latestPrompt(body).startsWith('继续完成原始请求。'))
      assert.ok(resumed)
      assert.doesNotMatch(latestPrompt(resumed), /fixture receiver rollback-inflight/)
      const continuationHeaders = JSON.parse(resumed).client_metadata
      assert.equal(JSON.parse(continuationHeaders['x-codex-turn-metadata']).thread_id, acceptedThread)
      assert.deepEqual(modelBodies.slice(8).map(latestPrompt).filter(text => text.includes('fixture receiver rollback-queued-'))
        .map(text => phases.find(phase => text.includes(phase))), phases)
      assert.deepEqual((await receive(modern, 'takeover-follow', first.session_id)).turn, continued.turn)
      assert.deepEqual((await receive(compat, 'takeover-new')).turn, fresh.turn)
      assert.equal(modelBodies.length, 11)
      const next = await receive(compat, 'after-rollback', first.session_id)
      assert.equal(next.turn.status, 'completed', next.turn.error_message)
      assert.match(modelBodies[11]!, /fixture receiver takeover-follow/)
      const headers = JSON.parse(modelBodies[11]!).client_metadata
      assert.equal(JSON.parse(headers['x-codex-turn-metadata']).thread_id, runtime_thread_id)
    } finally {
      rolledBack.stdin.end()
      const timer = setTimeout(() => rolledBack.kill(), 4000).unref()
      try { await rollbackExit } finally { clearTimeout(timer) }
    }
  } finally {
    if (!old.stdin.writableEnded) old.stdin.end()
    const watchdog = setTimeout(() => old.kill(), 4000).unref()
    try { await Promise.all([exited, stop(gateway), stop(provider), replacement?.stop(), stopReceiver()]) }
    finally { clearTimeout(watchdog) }
  }
  assert.equal(old.exitCode, 0)
})

test('legacy cancellation stops the real Codex request and persists queued and running results',
  { skip: !legacy || !python || !codex, timeout: 55_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-cancel-cli-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  let requestStarted!: () => void, requestClosed!: () => void
  const modelStarted = new Promise<void>(resolve => { requestStarted = resolve })
  const modelClosed = new Promise<void>(resolve => { requestClosed = resolve })
  const prompts: string[] = []
  const provider = createServer(async (request, response) => {
    if (request.url !== '/v1/responses' || request.headers.authorization !== 'Bearer synthetic') return response.writeHead(401).end()
    let prompt = ''
    for await (const chunk of request) prompt += chunk
    prompts.push(prompt)
    response.on('close', requestClosed)
    requestStarted()
  })
  const providerOrigin = await origin(provider)
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
model = "gpt-5.4"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Isolated receiver"
wire_api = "responses"
base_url = "${providerOrigin}/v1"
env_key = "FIXTURE_RECEIVER_KEY"
`)
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  async function start() {
    const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
    child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
        ...process.env, LINGNET_PORT: '0', LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: scratch.path,
        LINGNET_IN_MEMORY: '0', LINGNET_NATIVE: '1', LINGNET_NODE_ID: 'cancel-fixture', LINGNET_NODE_TOKEN: fixtureToken,
        LINGNET_NODE_NAME: '隔离接待端', LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_ARCHIVE_V1: '0',
        LINGNET_PEER_TASK_ARCHIVE_DIR: '', LINGNET_LEGACY_URL: '', LINGNET_RECOVERY: '0',
        LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
        LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_HOME: home, LINGNET_CODEX_MODEL: 'gpt-5.4', LINGNET_CODEX_DISCOVER: '0',
        LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_SUPPLIERS: '[]',
        LINGNET_CODEX_ENV_FIXTURE_RECEIVER_KEY: 'synthetic', LINGNET_DSH_HOME: '', LINGNET_CLAUDE_HOME: '',
      },
    })
    closed = once(child, 'close')
    return listening(child)
  }
  async function shutdown() {
    const process = child
    if (!process) return
    child = undefined
    if (process.connected) process.send('shutdown')
    const watchdog = setTimeout(() => process.kill(), 8000).unref()
    try { await closed } finally { clearTimeout(watchdog) }
  }
  const cancel = async (base: string, id: string) => JSON.parse((await exec(python!,
    ['tests/peer-legacy-fixture.py', 'probe-task-cancel', base, id], {
      timeout: 22_000, windowsHide: true, env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken },
    })).stdout)
  try {
    const base = await start()
    const live = await connectPeerTasks(base + '/api/lingnet', fixtureToken, 'cancel-fixture')
    const sender = { id: 'legacy-caller' }
    const running = await live.submit('cancel-active', { instruction: 'fixture receiver cancel active', model: 'gpt-5.4' }, sender)
    await Promise.race([modelStarted, delay(15_000, undefined, { ref: false }).then(() => { throw new Error('真实接待运行器未进入等待') })])
    const queued = await live.submit('cancel-pending', { instruction: 'fixture receiver cancel queued', model: 'gpt-5.4' }, sender, running.session_id)
    assert.equal(queued.status, 'pending')
    const denied = await fetch(base + '/api/device-agent/turns/' + running.id + '/cancel', { method: 'POST' })
    assert.equal(denied.status, 401)
    await denied.body?.cancel()
    assert.equal((await live.status(running.id)).status, 'running')
    const cancelledPending = await cancel(base + '/api/device-agent', queued.id)
    const cancelledRunning = await cancel(base + '/api/lingnet', running.id)
    for (const turn of [cancelledPending, cancelledRunning]) {
      assert.equal(turn.status, 'failed')
      assert.equal(turn.stage_label, '已取消')
      assert.equal(turn.error_message, '已被请求方取消')
    }
    await Promise.race([modelClosed, delay(6000, undefined, { ref: false }).then(() => { throw new Error('真实运行器连接仍未关闭') })])
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]!, /fixture receiver cancel active/)
    await shutdown()
    const restored = await start()
    assert.deepEqual(await cancel(restored + '/api/device-agent', running.id), cancelledRunning)
    assert.deepEqual(await cancel(restored + '/api/lingnet', queued.id), cancelledPending)
    assert.equal(prompts.length, 1)
  } finally { await Promise.all([shutdown(), stop(provider)]) }
})
