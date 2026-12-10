import { expect, type Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fixtureToken, listening } from './peer-fixture.ts'

const execute = promisify(execFile)
const codex = process.env.LINGNET_TEST_LEGACY_CODEX
const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
export const hostedPeerFixtureAvailable = !!(codex && python && legacy)

type Fixture = { page: Page; scratch: string; origin: string; mount: string; verifier: string;
  admin: string; member: string; previousRuntime: string; mountCandidate(runtime: string): Promise<void> }

export async function rehearseHostedPeerTasks(options: Fixture) {
  const { scratch, verifier, origin, mount } = options
  const data = join(scratch, 'peer-data')
  const home = join(scratch, 'peer-codex')
  mkdirSync(home)
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer test-peer-host') return res.writeHead(401).end()
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    sendCodexFixtureReply(res, '宿主节点任务已完成')
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  if (!address || typeof address === 'string') throw new Error('隔离模型服务未启动')
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Hosted peer fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
env_key = "TEST_PEER_HOST_KEY"
wire_api = "responses"
`)
  const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
  const runner = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_DATA_DIR: data, LINGNET_WORKDIR: scratch, LINGNET_HOST_ORIGIN: origin, LINGNET_HOST_VERIFY_URL: verifier, LINGNET_MOUNT_PATH: mount,
      LINGNET_NODE_ID: 'hosted-peer-fixture', LINGNET_NODE_TOKEN: fixtureToken, LINGNET_PEER_DIRECTORY: '0',
      LINGNET_PEER_TASKS: '1', LINGNET_HOST_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: 'codex',
      LINGNET_PEER_TASK_ARCHIVE_DIR: '', LINGNET_PEER_TASK_ARCHIVE_V1: '0',
      LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_MODEL: 'gpt-5.5',
      LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_CODEX_ENV_TEST_PEER_HOST_KEY: 'test-peer-host', LINGNET_CLAUDE_HOME: '', LINGNET_DSH_HOME: '',
    },
  })
  const exited = once(runner, 'close')
  try {
    await options.mountCandidate(await listening(runner))
    await verifyHostedPeerTasks(options, requests)
  } finally {
    await options.page.goto('about:blank')
    if (runner.connected) runner.send('shutdown')
    const guard = setTimeout(() => runner.kill(), 6000).unref()
    const closed = new Promise<void>(resolve => provider.close(() => resolve()))
    provider.closeAllConnections()
    try { await Promise.all([closed, exited]) } finally { clearTimeout(guard) }
  }
}

async function verifyHostedPeerTasks(options: Fixture, requests: string[]) {
  const { page, origin, mount, admin, member, previousRuntime } = options
  const mounted = origin + mount
  const current = mounted + '/api/lingnet'
  const compat = mounted + '/api/device-agent'
  const standard = mounted + '/api'
  const credentials = (bearer: string) => ({ Authorization: 'Bearer ' + bearer })
  const manifest = await fetch(current + '/manifest', { headers: credentials(fixtureToken) })
  expect(manifest.status).toBe(200)
  expect(await manifest.json()).toMatchObject({ device_id: 'hosted-peer-fixture', status: 'available' })
  expect((await fetch(compat + '/sessions', { headers: credentials(admin) })).status).toBe(401)
  expect((await fetch(standard + '/overview', { headers: credentials(fixtureToken) })).status).toBe(401)
  const memberState = await fetch(standard + '/overview', { headers: credentials(member) })
  expect(memberState.status).toBe(200)
  expect((await memberState.json()).folders).not.toContainEqual(expect.objectContaining({ id: 'peer-tasks-codex' }))

  const legacyRequest = async (prefix: string, phase: string, session?: string) => JSON.parse((await execute(python!,
    ['tests/peer-legacy-fixture.py', 'probe-task-intake', prefix, phase, ...(session ? [session] : [])], {
      timeout: 26_000, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: legacy, LINGNET_FIXTURE_TOKEN: fixtureToken },
    })).stdout)
  const first = await legacyRequest(compat, 'host-peer-original')
  expect(first.turn).toMatchObject({ status: 'completed', result_report: { final_message: '宿主节点任务已完成' } })
  const id = first.session.id
  const follow = await legacyRequest(current, 'host-peer-follow', id)
  expect(follow.session.turns.map((turn: { id: string }) => turn.id)).toEqual([first.turn.id, follow.turn.id])
  expect(requests.length).toBe(2)
  expect(requests[1]).toContain('host-peer-original')
  const session = standard + '/sessions/codex/' + id
  expect((await fetch(session, { headers: credentials(member) })).status).toBe(404)
  const login = await page.request.post(standard + '/host-session', { headers: { ...credentials(admin), Origin: origin }, data: {} })
  expect(login.status()).toBe(200)
  await page.goto(mounted + '/#sessions/codex/' + id)
  await expect(page.getByText('宿主节点任务已完成', { exact: true }).last()).toBeVisible()

  await page.goto('about:blank')
  await options.mountCandidate(previousRuntime)
  expect((await fetch(current + '/manifest', { headers: credentials(fixtureToken) })).status).toBe(404)
}

export function sendCodexFixtureReply(res: ServerResponse, text: string, model = 'gpt-5.5') {
  const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] }
  const response = { id: 'resp_' + randomUUID(), object: 'response', model, status: 'completed',
    usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 } }
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, output: [item] } },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  for (const [sequence_number, event] of events.entries()) res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
  res.end()
}
