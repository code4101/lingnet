import { expect, test, type Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fixtureToken, listening } from './peer-fixture.ts'

const execute = promisify(execFile)
const dshModel = 'deepseek-v4-flash'
const claudeModel = 'claude-sonnet-4-6'
const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const dsh = process.env.LINGNET_SMOKE_DSH
const claude = process.env.LINGNET_SMOKE_CLAUDE
const codex = process.env.LINGNET_SMOKE_CODEX

const probe = async (base: string, phase: string, session = '-', runtime = '-', model = '-', mode = 'wait', context = {}) => JSON.parse((await execute(python!,
  ['tests/peer-legacy-fixture.py', 'probe-task-intake', base, phase, session, runtime, model, mode, JSON.stringify(context)], {
    timeout: 26_000, windowsHide: true,
    env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken },
  })).stdout)

test('legacy peer keeps one session while switching and resuming real native runtimes', async ({ page }) => {
  test.skip(!python || !legacy || !dsh || !claude, 'requires the installed legacy client and two real CLIs')
  test.setTimeout(105_000)
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-runtime-browser-'))
  const cwd = join(scratch.path, 'workspace')
  const home = join(scratch.path, 'home')
  mkdirSync(cwd)
  mkdirSync(home)
  const requests: { runtime: string; text: string }[] = []
  const unexpectedPaths: string[] = []
  let finishParent!: () => void, finishAddition!: () => void
  const parentGate = new Promise<void>(resolve => { finishParent = resolve })
  const additionGate = new Promise<void>(resolve => { finishAddition = resolve })
  const modelServer = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/chat/completions' && req.headers.authorization === 'Bearer test-dsh') {
      requests.push({ runtime: 'dsh', text: body })
      return streamDsh(res, body.includes('dsh-follow') ? 'DSH 续轮答复' : 'DSH 首轮答复')
    }
    if (req.url?.startsWith('/v1/messages') && (req.headers['x-api-key'] === 'test-claude' || req.headers.authorization === 'Bearer test-claude')) {
      requests.push({ runtime: 'claude-code', text: body })
      const messages = JSON.parse(body).messages as { role: string; content: unknown }[]
      const latest = JSON.stringify(messages.findLast(message => message.role === 'user')?.content ?? '')
      if (latest.includes('peer-merge-addition')) return streamClaude(res, '并入补充答复', additionGate)
      if (latest.includes('claude-merge-parent')) return streamClaude(res, '原轮答复', parentGate)
      return streamClaude(res, body.includes('claude-follow') ? 'Claude 续轮答复' : 'Claude 首轮答复')
    }
    unexpectedPaths.push(req.url?.split('?')[0] ?? '')
    res.writeHead(404).end('{}')
  }).listen(0, '127.0.0.1')
  await once(modelServer, 'listening')
  const address = modelServer.address()
  if (!address || typeof address === 'string') throw new Error('隔离模型服务未启动')
  const provider = 'http://127.0.0.1:' + address.port
  let server: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined

  async function start() {
    const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
    server = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
        ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
        LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: cwd, LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
        LINGNET_MOUNT_PATH: '', LINGNET_NODE_ID: 'multi-runtime-fixture', LINGNET_NODE_TOKEN: fixtureToken,
        LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: 'dsh,claude-code', LINGNET_PEER_TASK_ARCHIVE_V1: '0',
        LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '',
        LINGNET_DSH_HOME: join(scratch.path, 'dsh'), LINGNET_DSH_EXECUTABLE: dsh, LINGNET_DSH_MODEL: dshModel,
        LINGNET_DSH_DISCOVER: '0', LINGNET_DSH_SUPPLIERS: '[]', LINGNET_DSH_ENV_DEEPSEEK_API_KEY: 'test-dsh',
        LINGNET_DSH_ENV_DEEPSEEK_BASE_URL: provider, LINGNET_DSH_ENV_DEEPSEEK_SEARCH_BASE_URL: provider,
        LINGNET_CLAUDE_HOME: join(scratch.path, 'claude'), LINGNET_CLAUDE_EXECUTABLE: claude, LINGNET_CLAUDE_MODEL: claudeModel,
        LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_STEERING: '1', LINGNET_CLAUDE_SUPPLIERS: '[]',
        LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL: provider, LINGNET_CLAUDE_ENV_ANTHROPIC_API_KEY: 'test-claude',
        LINGNET_CLAUDE_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', LINGNET_CLAUDE_ENV_HOME: home, LINGNET_CLAUDE_ENV_USERPROFILE: home,
      },
    })
    closed = once(server, 'close')
    return listening(server)
  }
  async function stop() {
    const child = server
    if (!child) return
    server = undefined
    if (child.connected) child.send('shutdown')
    const watchdog = setTimeout(() => child.kill(), 5000).unref()
    try { await closed } finally { clearTimeout(watchdog) }
  }
  try {
    let base = await start()
    const headers = { Authorization: 'Bearer ' + fixtureToken }
    const manifest = await (await fetch(base + '/api/lingnet/manifest', { headers })).json()
    expect(manifest).toMatchObject({ default_provider: 'dsh', default_model: dshModel,
      runtimes: [{ id: 'dsh', available: true }, { id: 'claude-code', available: true }] })
    const first = await probe(base + '/api/lingnet', 'dsh-original')
    const id = first.session.id
    expect(first.turn.status, JSON.stringify({ detail: first.turn.error_message, stage: first.turn.stage_label,
      requests: requests.map(row => row.runtime), unexpectedPaths })).toBe('completed')
    expect(first.turn).toMatchObject({ runtime: 'dsh', model: dshModel, result_report: { final_message: 'DSH 首轮答复' } })
    const second = await probe(base + '/api/device-agent', 'claude-original', id, 'claude-code', claudeModel)
    expect(second.turn).toMatchObject({ session_id: id, runtime: 'claude-code', model: claudeModel,
      result_report: { final_message: 'Claude 首轮答复' } })

    await stop()
    base = await start()
    expect((await probe(base + '/api/device-agent', 'dsh-original')).turn).toEqual(first.turn)
    const third = await probe(base + '/api/lingnet', 'dsh-follow', id)
    expect(third.turn.result_report.final_message).toBe('DSH 续轮答复')
    const fourth = await probe(base + '/api/device-agent', 'claude-follow', id, 'claude-code')
    expect(fourth.turn.result_report.final_message).toBe('Claude 续轮答复')
    expect(fourth.session.turns.map((turn: { id: string }) => turn.id)).toEqual([first, second, third, fourth].map(row => row.turn.id))
    expect(requests.map(row => row.runtime)).toEqual(['dsh', 'claude-code', 'dsh', 'claude-code'])
    expect(requests[2]?.text).toContain('dsh-original')
    expect(requests[2]?.text).not.toContain('claude-original')
    expect(requests[3]?.text).toContain('claude-original')
    expect(requests[3]?.text).not.toContain('dsh-original')

    await page.goto(base + '/#sessions/dsh/' + id)
    await expect(page.getByText('DSH 续轮答复', { exact: true })).toBeVisible()
    await page.goto(base + '/#sessions/claude-code/' + id)
    await expect(page.getByText('Claude 续轮答复', { exact: true })).toBeVisible()

    expect(manifest.capabilities).toContain('steer')
    const path = base + '/api/lingnet'
    const history = async () => (await fetch(path + '/sessions/' + id, { headers })).json()
    const running = await probe(path, 'claude-merge-parent', id, 'claude-code', '-', 'submit')
    await expect.poll(() => requests.some(row => row.text.includes('claude-merge-parent')), { timeout: 15_000 }).toBe(true)
    const addition = probe(base + '/api/device-agent', 'peer-merge-addition', id, 'dsh', dshModel, 'steer')
    addition.catch(() => {})
    await expect.poll(async () => (await history()).turns.at(-1)?.stage_label).toBe('正在并入')
    finishParent()
    await expect.poll(() => requests.some(row => row.text.includes('peer-merge-addition')), { timeout: 15_000 }).toBe(true)
    finishAddition()
    const merged = await addition
    expect(merged.turn).toMatchObject({ runtime: 'claude-code', model: claudeModel,
      context: { merged_into: running.turn.id } })
    await expect.poll(async () => (await history()).turns.at(-1)?.status, { timeout: 20_000 }).toBe('completed')
    const turns = (await history()).turns
    expect(turns.at(-1).result_report).toEqual(turns.at(-2).result_report)
    expect(turns.at(-1).result_report.final_message).toBe('原轮答复\n\n并入补充答复')
    expect(requests.filter(row => row.text.includes('peer-merge-addition')).map(row => row.runtime)).toEqual(['claude-code'])
    await expect(page.getByText('并入补充答复', { exact: true })).toBeVisible()

    const fallback = await probe(path, 'dsh-fallback', id, 'dsh', dshModel, 'steer')
    expect(fallback.turn.runtime).toBe('dsh')
    expect(fallback.turn.context.merged_into).toBeUndefined()
    await expect.poll(async () => (await history()).turns.at(-1)?.status, { timeout: 20_000 }).toBe('completed')
  }
  finally {
    finishParent()
    finishAddition()
    const finished = new Promise<void>(resolve => modelServer.close(() => resolve()))
    modelServer.closeAllConnections()
    await Promise.all([stop(), finished])
  }
})

test('legacy peer merges into a real Codex turn and gets a durable shared result', async ({ page }) => {
  test.skip(!python || !legacy || !codex, 'requires the installed legacy client and Codex CLI')
  test.setTimeout(65_000)
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-codex-merge-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  const bodies: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const model = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer test-codex') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(body)
    await streamCodex(res, body.includes('codex-merge-addition'), gate)
  }).listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  if (!address || typeof address === 'string') throw new Error('隔离模型服务未启动')
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Isolated Codex merge fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
env_key = "FIXTURE_KEY"
wire_api = "responses"
`)
  const signal = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(signal), 'server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: scratch.path, LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
      LINGNET_MOUNT_PATH: '', LINGNET_NODE_ID: 'codex-merge-fixture', LINGNET_NODE_TOKEN: fixtureToken,
      LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: 'codex', LINGNET_PEER_TASK_ARCHIVE_V1: '0',
      LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_MODEL: 'gpt-5.4',
      LINGNET_CODEX_STEERING: '1', LINGNET_CODEX_APPROVALS: '1', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_CODEX_ENV_FIXTURE_KEY: 'test-codex', LINGNET_CLAUDE_HOME: '', LINGNET_DSH_HOME: '',
    },
  })
  const closed = once(child, 'close')
  try {
    await verifyCodexMerge(page, await listening(child), bodies, release)
  } finally {
    release()
    const finished = new Promise<void>(resolve => model.close(() => resolve()))
    model.closeAllConnections()
    if (child.connected) child.send('shutdown')
    const watchdog = setTimeout(() => child.kill(), 5000).unref()
    try { await Promise.all([closed, finished]) } finally { clearTimeout(watchdog) }
  }
})

async function verifyCodexMerge(page: Page, base: string, bodies: string[], release: () => void) {
  const headers = { Authorization: 'Bearer ' + fixtureToken }
  const modern = base + '/api/lingnet'
  const legacy = base + '/api/device-agent'
  const manifest = await (await fetch(modern + '/manifest', { headers })).json()
  expect(manifest.capabilities).toContain('steer')
  const first = await probe(modern, 'codex-merge-parent', '-', 'codex', '-', 'submit',
    { note: 'fixture context value', _lingnet: { hops: 1, trace_id: 'fixture-routing-marker' } })
  const id = first.session.id
  const view = async () => (await fetch(base + '/api/sessions/codex/' + id)).json()
  const history = async () => (await fetch(modern + '/sessions/' + id, { headers })).json()
  await expect.poll(() => bodies.length, { timeout: 15_000 }).toBe(1)
  await expect.poll(async () => (await view()).turn?.steerable).toBe(true)
  const merged = await probe(legacy, 'codex-merge-addition', id, 'codex', '-', 'steer')
  expect(merged.turn).toMatchObject({ runtime: 'codex', status: 'running', context: { merged_into: first.turn.id } })
  expect((await view()).turn?.approvals ?? []).toEqual([])
  release()
  await expect.poll(async () => (await history()).turns.at(-1)?.status, { timeout: 20_000 }).toBe('completed')
  const done = (await history()).turns
  expect(done).toHaveLength(2)
  expect(done[0].result_report).toEqual(done[1].result_report)
  expect(done[1].result_report.final_message).toBe('Codex 已处理节点补充')
  const guided = bodies.filter(body => body.includes('codex-merge-addition'))
  expect(guided.length).toBe(1)
  const native = (body: string) => JSON.parse(JSON.parse(body).client_metadata['x-codex-turn-metadata'])
  expect(native(guided[0]!)).toMatchObject({ thread_id: native(bodies[0]!).thread_id,
    turn_id: native(bodies[0]!).turn_id, sandbox_mode: 'read-only' })
  expect(guided[0]).toContain('codex-merge-parent')
  expect(bodies[0]).toContain('隔离旧客户端')
  expect(bodies[0]).toContain('fixture context value')
  expect(bodies[0]).not.toContain('fixture-routing-marker')
  expect(bodies[0]).not.toContain('receiver-codex-merge-parent')
  expect((await probe(modern, 'codex-merge-addition', id, 'codex', '-', 'steer')).turn).toEqual(done[1])
  await page.goto(base + '/#sessions/codex/' + id)
  await expect(page.getByText('Codex 已处理节点补充', { exact: true })).toBeVisible()
}

async function streamCodex(res: ServerResponse, guided: boolean, gate: Promise<void>) {
  const text = 'Codex 已处理节点补充'
  const response = { id: 'resp_' + randomUUID(), object: 'response', model: 'gpt-5.4', status: 'completed',
    usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } }
  // The unsupported tool creates an intermediate response without a tool side effect.
  const item = guided ? { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] } :
    { type: 'function_call', id: 'fc_fixture_noop', call_id: 'fixture_noop', name: 'fixture_noop', arguments: '{}', status: 'completed' }
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress',
      ...(guided ? { content: [] } : { arguments: '' }) } },
    guided ? { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text }
      : { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: '{}' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, output: [item] } },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  for (const [sequence_number, event] of events.entries()) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
    if (sequence_number === 0) await gate
  }
  res.end()
}

function streamDsh(res: ServerResponse, text: string) {
  const frame = { id: randomUUID(), object: 'chat.completion.chunk', model: dshModel, created: 1 }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

async function streamClaude(res: ServerResponse, text: string, gate?: Promise<void>) {
  const events = [
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [],
      model: claudeModel, stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    if (event.type === 'message_start' && gate) await gate
  }
  res.end()
}
