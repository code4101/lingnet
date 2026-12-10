import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { codexApprovalRequest } from '../server/codex-app-server.ts'
import { NativeRunner } from '../server/harness.ts'
import { TurnRequests } from '../server/tool-approvals.ts'
import type { ContextUsage, Conversation, TurnQuestionAnswers, TurnQuestionRequest } from '../src/domain.ts'
import { listening } from './peer-fixture.ts'

test('Codex correlates approvals with the active turn and waits beyond the idle limit', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-app-server-'))
  try {
    const runner = new NativeRunner(scratch.path, { LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_APPROVALS: '1',
      LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs') })
    const approved: string[] = []
    const delta: string[] = []
    const checkpoints: boolean[] = []
    const outputTokens: number[] = []
    const thinking: string[] = []
    const contexts: (ContextUsage | undefined)[] = []
    const owners: number[] = []
    const result = await runner.run({ ai: 'codex', prompt: '隔离测试', signal: new AbortController().signal, idleTimeoutMs: 3000,
      pidReady(pid) { process.kill(pid, 0); owners.push(pid) },
      async approve(request) { approved.push(JSON.parse(request.input).command); await delay(3500); return true },
      delta: text => delta.push(text), checkpoint: (_id, accepted) => checkpoints.push(accepted),
      outputThinking: text => thinking.push(text), outputTokens: total => outputTokens.push(total),
      contextUsage: usage => contexts.push(usage),
    })
    assert.equal(result.text, '已批准本次')
    assert.equal(owners.length, 1)
    assert.notEqual(owners[0], process.pid)
    assert.deepEqual(approved, ['Get-Location'])
    assert.deepEqual(delta, [result.text])
    assert.deepEqual(thinking, ['本轮推理'])
    assert.deepEqual(outputTokens, [3])
    assert.deepEqual(checkpoints, [false, true])
    assert.equal(result.usage?.input, 10)
    assert.deepEqual(contexts, [{ used: 5, size: 100 }, { used: 7 }])
    assert.deepEqual(result.usage?.context, { used: 7 })
    let cancelled = false
    const cancelledTurn = await runner.run({ ai: 'codex', prompt: '原生撤销', nativeId: result.nativeId,
      outputTokens: total => outputTokens.push(total),
      signal: new AbortController().signal, delta() {}, approve(_request, signal) {
        return new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(false) }, { once: true }))
      },
    })
    assert.equal(cancelledTurn.text, '原生请求已撤销')
    assert.deepEqual(outputTokens, [3, 1])
    assert.equal(cancelled, true)
  } finally { scratch.remove() }
})

test('Codex presents the proposed patch and refuses broader or persistent approval shapes', () => {
  const file = 'item/fileChange/requestApproval'
  const changes = [{ path: 'fixture.txt', diff: '+one small change' }]
  assert.deepEqual(JSON.parse(codexApprovalRequest(file, {}, { changes })!.input).changes, changes)
  assert.equal(codexApprovalRequest(file, { grantRoot: '/tmp' }, { changes }), undefined)
  const command = 'item/commandExecution/requestApproval'
  const item = { command: 'pwd', cwd: '/tmp' }
  assert.equal(codexApprovalRequest(command, { networkApprovalContext: {} }, item), undefined)
  assert.equal(codexApprovalRequest(command, { availableDecisions: ['acceptForSession'] }, item), undefined)
})

test('Codex expires a native question without accepting a stale answer', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-questions-'))
  try {
    const runner = new NativeRunner(scratch.path, { LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_APPROVALS: '1',
      LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs') })
    let seen = ''
    let pending: TurnQuestionRequest[] = []
    const requests = new TurnRequests<TurnQuestionRequest, TurnQuestionAnswers | null>(items => {
      seen = items[0]?.id ?? seen
      pending = items
    }, null)
    const result = await runner.run({ ai: 'codex', prompt: '过期问题', signal: AbortSignal.timeout(3000), codexPlan: true,
      delta() {}, approve: async () => false, ask: requests.request })
    assert.equal(result.text, '已跳过本轮提问')
    assert.ok(seen)
    assert.deepEqual(pending, [])
    assert.equal(requests.decide(seen, { color: '绿色', note: '测试备注' }), false)
  } finally { scratch.remove() }
})

const cli = process.env.LINGNET_SMOKE_CODEX
test('installed Codex App Server resumes a real CLI thread and delivers one-shot decisions', { skip: !cli, timeout: 60_000 }, async t => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-approval-real-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  // This bundled model exposes both command execution and the native apply_patch tool.
  const model = 'gpt-5.5'
  const message = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '真实 CLI 协议回归', annotations: [] }] }
  const response = { id: 'resp_fixture', object: 'response', model, status: 'completed', output: [message],
    usage: { input_tokens: 110, input_tokens_details: { cached_tokens: 80 }, output_tokens: 8, total_tokens: 118 } }
  const bodies: string[] = []
  const remote = createServer(async (request, reply) => {
    const actor = request.headers.cookie?.match(/^test-account=(owner|editor)$/)?.[1]
    if (request.url === '/identity' && actor) {
      return reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: actor, name: actor, superuser: actor === 'owner' }))
    }
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url !== '/v1/responses' || request.headers.authorization !== 'Bearer synthetic') return reply.writeHead(401).end()
    bodies.push(body)
    const payload = JSON.parse(body)
    const mode = body.includes('fixture hosted approved patch') ? 'patch-approve'
      : body.includes('fixture hosted denied patch') ? 'patch-deny'
      : body.includes('fixture original Codex writes here') ? 'owner-native'
      : body.includes('fixture steer rollover') && !body.includes('【已送达的后续引导】') ? 'steer-rollover'
      : body.includes('fixture hold for steering') ? 'steer'
      : body.includes('fixture hosted shared command') ? 'host-shared'
      : body.includes('fixture hosted read-only command') ? 'host-readonly'
      : body.includes('fixture hosted approved command') ? 'host-approve'
      : body.includes('fixture default after question') ? 'default-question' : body.includes('fixture interactive question') ? 'question'
      : body.includes('fixture approved command') ? 'approve' : body.includes('fixture denied command') ? 'deny' : ''
    const questionTool = mode === 'question' || mode === 'default-question'
    const file = mode === 'owner-native' ? 'fixture-original-native.txt'
      : mode === 'host-approve' ? 'fixture-host-approved.txt' : mode === 'host-readonly' ? 'fixture-plan-write.txt'
      : mode === 'host-shared' ? 'fixture-shared-approved.txt' : mode === 'steer' ? 'fixture-steer-denied.txt'
      : mode === 'approve' ? 'fixture-approved.txt' : 'fixture-denied.txt'
    const cmd = process.platform === 'win32' ? `Set-Content -LiteralPath '${file}' -Value 'approval proof'`
      : `printf '%s' 'approval proof' > ${file}`
    const args = JSON.stringify(questionTool ? { questions: [{
      id: 'color', header: '颜色', question: '请选择一种颜色', options: [
        { label: '蓝色', description: '第一个测试选项' }, { label: '绿色', description: '第二个测试选项' },
      ],
    }] } : mode === 'owner-native' ? { cmd } : { cmd, workdir: scratch.path,
      sandbox_permissions: 'require_escalated', justification: 'Write a marker in the isolated fixture workspace.' })
    const patchTool = mode.startsWith('patch-')
    const patch = `*** Begin Patch\n*** Add File: fixture-${mode}.txt\n+patch approval proof\n*** End Patch`
    const call = { id: 'fc_fixture_' + mode, call_id: 'call_fixture_' + mode, status: 'completed' }
    const tool = patchTool ? { ...call, type: 'custom_tool_call', name: 'apply_patch', input: patch }
      : { ...call, type: 'function_call', name: questionTool ? 'request_user_input' : 'exec_command', arguments: args }
    const commandTurn = !!mode &&
      !payload.input?.some((item: { call_id?: string; type?: string }) => item.call_id === tool.call_id &&
        item.type === (patchTool ? 'custom_tool_call_output' : 'function_call_output'))
    if (mode === 'steer-rollover' && !commandTurn) {
      reply.writeHead(400, { 'Content-Type': 'application/json' })
      return reply.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Session not found' } }))
    }
    const planText = '<proposed_plan>\n拟定隔离检查计划\n</proposed_plan>'
    const finalMessage = mode === 'question' ? { ...message, content: [{ ...message.content[0], text: planText }] } : message
    const events = commandTurn ? [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: {
        ...tool, ...(patchTool ? { input: '' } : { arguments: '' }), status: 'in_progress',
      } },
      { type: patchTool ? 'response.custom_tool_call_input.delta' : 'response.function_call_arguments.delta',
        output_index: 0, item_id: tool.id, delta: patchTool ? patch : args },
      { type: 'response.output_item.done', output_index: 0, item: tool },
      { type: 'response.completed', response: { ...response, output: [tool] } },
    ] : [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: message.id, delta: finalMessage.content[0]!.text },
      { type: 'response.output_item.done', output_index: 0, item: finalMessage },
      { type: 'response.completed', response: { ...response, output: [finalMessage] } },
    ]
    reply.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [sequence_number, event] of events.entries()) {
      reply.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
    }
    reply.end()
  }).listen(0, '127.0.0.1')
  try {
    await once(remote, 'listening')
    const addr = remote.address()
    assert.ok(addr && typeof addr !== 'string')
    writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Local fixture"
base_url = "http://127.0.0.1:${addr.port}/v1"
env_key = "FIXTURE_KEY"
wire_api = "responses"
`)
    const otherCwd = join(scratch.path, 'second-project')
    mkdirSync(otherCwd)
    const runner = new NativeRunner(scratch.path, { LINGNET_WORKDIR: scratch.path, LINGNET_WORKDIRS: JSON.stringify([otherCwd]), LINGNET_CODEX_APPROVALS: '1',
      LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: cli, LINGNET_CODEX_MODEL: model,
      LINGNET_CODEX_WORKSPACE_WRITE: '1', LINGNET_CODEX_ENV_FIXTURE_KEY: 'synthetic' })
    const observedOutput: number[] = []
    const input = { ai: 'codex' as const, prompt: 'fixture first turn', signal: AbortSignal.timeout(40_000), delta() {},
      outputTokens: (tokens: number) => observedOutput.push(tokens),
      approve: async () => { assert.fail('text-only test requested a tool') } }
    const first = await runner.run(input)
    assert.equal(first.text, message.content[0]!.text)
    assert.equal(first.usage?.input, 110)
    assert.equal(first.usage?.context?.used, 118)
    assert.equal(observedOutput.at(-1), 8)
    observedOutput.length = 0
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
    const resumed = await runner.run({ ...input, prompt: 'fixture resumed turn', nativeId: first.nativeId, priorUsage: first.reportedUsage,
      sandbox: 'workspace-write',
      files: [{ name: 'fixture.png', bytes: png }] })
    assert.equal(resumed.nativeId, first.nativeId)
    assert.equal(resumed.usage?.input, 110)
    assert.equal(resumed.usage?.context?.used, 118)
    assert.equal(observedOutput.at(-1), 8)
    assert.ok(bodies.some(body => body.includes('fixture first turn') && body.includes('fixture resumed turn') && body.includes('"type":"input_image"')))
    const ownerInput = { ...input, approve: undefined, ownerNativePermission: { ai: 'codex', mode: 'danger-full-access' } as const }
    const ownerFirst = await runner.run(ownerInput)
    const ownerTurn = await runner.run({ ...ownerInput, prompt: 'fixture original Codex writes here', cwd: otherCwd,
      nativeId: ownerFirst.nativeId })
    assert.equal(ownerTurn.nativeId, ownerFirst.nativeId)
    assert.equal(readFileSync(join(otherCwd, 'fixture-original-native.txt'), 'utf8').trim(), 'approval proof')
    const reviewed: string[] = []
    const denied = await runner.run({ ...input, prompt: 'fixture denied command', nativeId: resumed.nativeId, priorUsage: resumed.reportedUsage,
      async approve(request) { reviewed.push(request.input); return false } })
    assert.equal(denied.text, message.content[0]!.text)
    assert.equal(reviewed.length, 1, JSON.stringify(JSON.parse(bodies.at(-1)!).input
      .filter((item: { call_id?: string }) => item.call_id === 'call_fixture_deny')).slice(0, 650))
    assert.match(reviewed[0]!, /fixture-denied\.txt/)
    const approved = await runner.run({ ...input, prompt: 'fixture approved command', nativeId: resumed.nativeId, priorUsage: denied.reportedUsage,
      async approve(request) { reviewed.push(request.input); return true } })
    assert.equal(approved.text, message.content[0]!.text)
    assert.equal(reviewed.length, 2)
    const tools = JSON.parse(bodies.at(-1)!).input as { type?: string; call_id?: string; output?: unknown }[]
    const outcome = (id: string) => JSON.stringify(tools.find(item => item.type === 'function_call_output' && item.call_id === id)?.output ?? '')
    assert.match(outcome('call_fixture_deny'), /reject|declin|denied/i)
    assert.equal(existsSync(join(scratch.path, 'fixture-denied.txt')), false)
    assert.notEqual(outcome('call_fixture_approve'), '""')
    assert.doesNotMatch(outcome('call_fixture_approve'), /user rejected|user declined/i)
    if (/rejected|failed/i.test(outcome('call_fixture_approve'))) t.diagnostic('Codex received approval. The local command executor returned an error.')
    else assert.equal(readFileSync(join(scratch.path, 'fixture-approved.txt'), 'utf8').trim(), 'approval proof')
    const received: string[] = []
    const asked = await runner.run({ ...input, prompt: 'fixture interactive question', nativeId: resumed.nativeId, priorUsage: approved.reportedUsage, codexPlan: true,
      async ask(request) {
        received.push(request.questions[0]!.question)
        return { color: '绿色' }
      },
    })
    assert.equal(asked.text, '拟定隔离检查计划')
    assert.equal(asked.nativeId, first.nativeId)
    const toolResponse = JSON.parse(bodies.at(-1)!).input.find((item: { call_id?: string; type?: string }) =>
      item.call_id === 'call_fixture_question' && item.type === 'function_call_output')
    assert.deepEqual(received, ['请选择一种颜色'], (JSON.stringify(toolResponse?.output) ?? '').slice(0, 450))
    assert.ok(JSON.parse(bodies.at(-1)!).input.some((item: { call_id?: string; type?: string; output?: unknown }) =>
      item.call_id === 'call_fixture_question' && item.type === 'function_call_output' && JSON.stringify(item.output).includes('绿色')))
    const ordinary = await runner.run({ ...input, prompt: 'fixture default after question', nativeId: asked.nativeId, priorUsage: asked.reportedUsage,
      async ask() { assert.fail('the next message retained Plan mode') } })
    assert.equal(ordinary.nativeId, asked.nativeId)
    assert.match(bodies.at(-1)!, /request_user_input is unavailable in Default mode/)
    await hostedRoundtrip(scratch.path, home, model, `http://127.0.0.1:${addr.port}/identity`, bodies)
  } finally {
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    scratch.remove()
  }
})

async function hostedRoundtrip(cwd: string, home: string, model: string, identity: string, bodies: string[]) {
  const child = spawn(process.execPath, ['server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_DATA_DIR: join(cwd, 'host-data'), LINGNET_WORKDIR: cwd, LINGNET_HOST_VERIFY_URL: identity, LINGNET_HOST_ORIGIN: '',
      LINGNET_MOUNT_PATH: '', LINGNET_HOST_TOOL_APPROVALS: '1', LINGNET_CODEX_APPROVALS: '1',
      LINGNET_CODEX_HOME: home, LINGNET_CODEX_MODEL: model, LINGNET_CODEX_EXECUTABLE: cli,
      LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_ENV_FIXTURE_KEY: 'synthetic', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_RETRY_DELAY_MS: '30',
      LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    },
  })
  const closed = once(child, 'close')
  try {
    const base = await listening(child)
    async function request(path: string, payload?: object, actor = 'owner', method = payload ? 'POST' : 'GET') {
      const result = await fetch(base + '/api' + path, { method,
        headers: { Cookie: 'test-account=' + actor, ...(payload && !(payload instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
        body: payload instanceof FormData ? payload : payload && JSON.stringify(payload) })
      assert.ok(result.ok, `Hosted Codex ${path} returned ${result.status}`)
      return result.json()
    }
    const folder = await request('/folders', { name: '私人 CLI 验证', harness: 'codex' })
    const session = { ai: 'codex', id: 'hosted-native-proof' }
    const path = '/sessions/codex/' + session.id
    async function waitFor(predicate: (value: Conversation) => boolean, from = path) {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const value: Conversation = await request(from)
        if (predicate(value)) return value
        await delay(40)
      }
      throw new Error('等待宿主 Codex 交互超时')
    }
    async function submit(id: string, text: string, target: object, codexPlan = false, actor = 'owner', hostToolApproval: boolean | 'shared' = true,
      files: File[] = []) {
      const form = new FormData()
      form.set('payload', JSON.stringify({ id, owner: actor, text, target, hostToolApproval, codexPlan }))
      for (const file of files) form.append('files', file, file.name)
      await request('/submissions', form, actor)
    }
    await submit('host-question', 'fixture interactive question', { draft: { ...session, folder: folder.id, parent: null } }, true)
    const asking = await waitFor(value => !!value.turn?.questionRequests?.length)
    const question = asking.turn!.questionRequests![0]!
    await request(path + '/tool-question/' + question.id, { turnId: asking.turn!.id, answers: { color: '绿色' } })
    const plan = await waitFor(value => !value.queue.length)
    assert.equal(plan.messages.at(-1)?.text, '拟定隔离检查计划')
    await submit('host-command', 'fixture hosted approved command', { session })
    const waiting = await waitFor(value => !!value.turn?.approvals?.length)
    const approval = waiting.turn!.approvals![0]!
    const marker = join(cwd, 'fixture-host-approved.txt')
    assert.equal(existsSync(marker), false)
    await request(path + '/tool-approval/' + approval.id, { turnId: waiting.turn!.id, allow: true })
    await waitFor(value => !value.queue.length)
    assert.equal(readFileSync(marker, 'utf8').trim(), 'approval proof')
    for (const [allow, outcome] of [[false, 'denied'], [true, 'approved']] as const) {
      await submit('host-patch-' + outcome, 'fixture hosted ' + outcome + ' patch', { session })
      const pending = await waitFor(value => !!value.turn?.approvals?.length || !value.queue.length)
      const patchApproval = pending.turn?.approvals?.[0]
      if (patchApproval?.tool !== '文件修改') {
        const payload = JSON.parse(bodies.at(-1)!)
        const inputs = payload.input as { call_id?: string }[]
        const patchResult = inputs.filter(item => item.call_id?.startsWith('call_fixture_patch-'))
        assert.fail('宿主未发出补丁审批：' + JSON.stringify(patchResult).slice(-650))
      }
      const filename = `fixture-patch-${allow ? 'approve' : 'deny'}.txt`
      assert.ok(patchApproval.input.includes(filename))
      const patched = join(cwd, filename)
      assert.equal(existsSync(patched), false)
      await request(path + '/tool-approval/' + patchApproval.id, { turnId: pending.turn!.id, allow })
      await waitFor(value => !value.queue.length)
      if (allow) assert.equal(readFileSync(patched, 'utf8').trim(), 'patch approval proof')
      else assert.equal(existsSync(patched), false)
    }
    await request('/folders/' + folder.id + '/permissions', { manage: ['owner'], edit: ['editor'], read: [] }, 'owner', 'PUT')
    const sharedSession = 'hosted-shared-plan'
    const sharedPath = '/sessions/codex/' + sharedSession
    await submit('host-shared-plan', 'fixture interactive question',
      { draft: { ai: 'codex', id: sharedSession, folder: folder.id, parent: null } }, true, 'owner', false)
    const sharedTurn = (await waitFor(value => !!value.turn?.questionRequests?.length, sharedPath)).turn!
    assert.equal(sharedTurn.approvals?.length ?? 0, 0)
    await request(sharedPath + '/tool-question/' + sharedTurn.questionRequests![0]!.id,
      { turnId: sharedTurn.id, answers: { color: '绿色' } }, 'editor')
    const sharedPlan = await waitFor(value => !value.queue.length, sharedPath)
    assert.equal(sharedPlan.messages.at(-1)?.text, '拟定隔离检查计划')
    await submit('host-shared-command', 'fixture hosted read-only command',
      { session: { ai: 'codex', id: sharedSession } }, true, 'editor', false)
    const readOnly = await waitFor(value => !value.queue.length, sharedPath)
    assert.equal(readOnly.messages.at(-1)?.text, '真实 CLI 协议回归')
    assert.ok(JSON.parse(bodies.at(-1)!).input.some((item: { type: string; call_id?: string; output?: unknown }) =>
      item.type === 'function_call_output' && item.call_id === 'call_fixture_host-readonly' && item.output !== undefined))
    assert.equal(existsSync(join(cwd, 'fixture-plan-write.txt')), false)

    const delegated = { ai: 'codex', id: 'hosted-shared-tool' }
    const delegatedPath = '/sessions/codex/' + delegated.id
    await submit('host-delegated-command', 'fixture hosted shared command',
      { draft: { ...delegated, folder: folder.id, parent: null } }, false, 'owner', 'shared')
    const pending = (await waitFor(value => !!value.turn?.approvals?.length, delegatedPath)).turn!
    const sharedMarker = join(cwd, 'fixture-shared-approved.txt')
    assert.equal(existsSync(sharedMarker), false)
    await request(delegatedPath + '/tool-approval/' + pending.approvals![0]!.id, { turnId: pending.id, allow: true }, 'editor')
    await waitFor(value => !value.queue.length, delegatedPath)
    assert.equal(readFileSync(sharedMarker, 'utf8').trim(), 'approval proof')

    const steered = { ai: 'codex', id: 'hosted-active-steer' }
    const steeredPath = '/sessions/codex/' + steered.id
    await submit('host-steer-start', 'fixture hold for steering',
      { draft: { ...steered, folder: folder.id, parent: null } }, false, 'owner', 'shared')
    const active = (await waitFor(value => !!value.turn?.approvals?.length && !!value.turn.steerable, steeredPath)).turn!
    await submit('host-steer-guide', 'native steer proof', { session: steered }, false, 'owner', false)
    assert.deepEqual(await request(steeredPath + '/queue/host-steer-guide/steer', { turnId: active.id }), { result: 'accepted' })
    await request(steeredPath + '/tool-approval/' + active.approvals![0]!.id, { turnId: active.id, allow: false })
    const guided = await waitFor(value => !value.queue.length, steeredPath)
    assert.deepEqual(guided.messages.map(row => row.text), ['fixture hold for steering', 'native steer proof', '真实 CLI 协议回归'])
    assert.ok(bodies.some(body => body.includes('fixture hold for steering') && body.includes('native steer proof')))
    assert.equal(existsSync(join(cwd, 'fixture-steer-denied.txt')), false)

    const rollover = { ai: 'codex', id: 'hosted-steer-rollover' }
    const rolloverPath = '/sessions/codex/' + rollover.id
    await submit('rollover-start', 'fixture steer rollover', { draft: { ...rollover, folder: folder.id, parent: null } },
      false, 'owner', 'shared', [new File(['rollover original bytes'], 'root.txt', { type: 'text/plain' })])
    const oldTurn = (await waitFor(value => !!value.turn?.approvals?.length && !!value.turn.steerable, rolloverPath)).turn!
    await submit('rollover-guide', 'use the updated value', { session: rollover }, false, 'owner', false,
      [new File(['rollover guidance bytes'], 'guide.txt', { type: 'text/plain' })])
    assert.deepEqual(await request(rolloverPath + '/queue/rollover-guide/steer', { turnId: oldTurn.id }), { result: 'accepted' })
    await request(rolloverPath + '/tool-approval/' + oldTurn.approvals![0]!.id, { turnId: oldTurn.id, allow: false })
    const recovered = await waitFor(value => !value.queue.length, rolloverPath)
    assert.deepEqual(recovered.messages.map(row => row.text), ['fixture steer rollover', 'use the updated value', '真实 CLI 协议回归'])
    const pickup = bodies.find(body => body.includes('【已送达的后续引导】'))
    assert.ok(pickup?.includes('rollover original bytes') && pickup.includes('rollover guidance bytes'))
    assert.doesNotMatch(pickup!, /call_fixture_steer-rollover/)
  } finally {
    child.kill()
    await closed
  }
}
