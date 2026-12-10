import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { streamClaude } from './legacy-claude-takeover-fixture.ts'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT
const executable = process.env.LINGNET_TEST_CLAUDE_EXECUTABLE

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  if (child.stdin) child.stdin.end('\n')
  else child.kill()
  const forced = setTimeout(() => child.kill(), 10_000).unref()
  try { await exited }
  finally { clearTimeout(forced) }
}

async function eventually<T>(read: () => Promise<T | undefined>, timeout = 25_000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value !== undefined) return value
    await delay(200)
  } while (Date.now() < end)
  assert.fail('Timed out waiting for the shared Claude Code state')
}

function streamWrite(res: ServerResponse, path: string) {
  const model = 'claude-sonnet-4-6'
  const write = { file_path: path, content: 'approved by the React client' }
  const events = [
    { type: 'message_start', message: { id: 'msg_fixture_write', type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture_write', name: 'Write', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(write) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
}

test('React and Vue share a Claude Code session, tools, outbox and runtime preferences', {
  skip: !python || !legacyRoot || !executable, timeout: 75_000,
}, async () => {
  await mkdir(join(tmpdir(), 'codeyun'), { recursive: true })
  const root = await mkdtemp(join(tmpdir(), 'codeyun', 'shared-claude-'))
  await using _scratch = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true, maxRetries: 10 }) }
  const directory = join(root, 'old')
  const cwd = join(root, 'group-cwd')
  const claude = join(root, '.claude')
  await Promise.all([mkdir(directory), mkdir(cwd), mkdir(claude)])
  const targetFile = join(cwd, 'fixture.txt')
  const approvalFile = join(cwd, 'approval.txt')
  await writeFile(targetFile, 'proof-from-Claude-Code-Read')
  const requests: string[] = []
  await using provider = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages')) return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (body.includes('Write approval.txt')) {
      return /"tool_use_id":\s*"toolu_fixture_write"/.test(body)
        ? streamClaude(res, 'Claude finished the approved write') : streamWrite(res, approvalFile)
    }
    if (body.includes('proof-from-Claude-Code-Read')) return streamClaude(res, 'Claude used the Read tool')
    if (body.includes('Read fixture.txt')) return streamClaude(res, undefined, targetFile)
    return streamClaude(res, 'First reply in the shared session')
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address === 'object')
  const upstream = spawn(python!, ['-B', 'tests/legacy-claude-shared-fixture.py', directory], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1', HOME: root, USERPROFILE: root,
      CLAUDE_CONFIG_DIR: claude, CODEX_HOME: join(root, '.codex'), DSH_HOME: join(root, '.dsh'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port,
      ANTHROPIC_API_KEY: 'claude-fixture', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: 'claude-sonnet-4-6' },
  })
  let node: ChildProcess | undefined
  let legacyAddress: string | undefined
  try {
    const output = createInterface({ input: upstream.stdout! })
    const [line] = await once(output, 'line')
    const [port, token] = String(line).split(' ')
    output.close()
    const old = 'http://127.0.0.1:' + port
    legacyAddress = old
    async function oldJson(path: string, body?: object, method = 'POST') {
      const response = await fetch(old + '/api/lingnet/admin' + path, {
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(body && { method, body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
      })
      assert.ok(response.ok, await response.clone().text())
      return response.json()
    }
    await eventually(async () => (await fetch(old + '/api/lingnet/health').catch(() => undefined))?.ok ? true : undefined)
    const group = await oldJson('/sessions/folders', { name: '共享 Claude Code' })
    await oldJson('/sessions/folders/' + group.id + '/directory', { cwd }, 'PUT')
    await oldJson('/sessions/folders/' + group.id + '/settings', { configs: {
      'claude-code': { model: 'claude-sonnet-4-6', permission_mode: 'bypassPermissions' },
    } }, 'PUT')
    node = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, LINGNET_LEGACY_URL: old, LINGNET_LEGACY_TOKEN: token, LINGNET_LEGACY_CLAUDE: '1',
        LINGNET_HOST_VERIFY_URL: '', LINGNET_NATIVE: '', LINGNET_MOUNT_PATH: '', LINGNET_PORT: '0',
        LINGNET_DATA_DIR: join(root, 'new'), LINGNET_IN_MEMORY: '1' } })
    const nodeOutput = createInterface({ input: node.stdout! })
    const [startup] = await once(nodeOutput, 'line')
    nodeOutput.close()
    const address = String(startup).match(/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(address, String(startup))
    const base = 'http://' + address
    const get = async (path: string) => {
      const response = await fetch(base + '/api' + path, { signal: AbortSignal.timeout(12_000) })
      assert.ok(response.ok, await response.clone().text())
      return response.json()
    }
    const view = await get('/overview')
    assert.equal(view.legacyClaude, true)
    assert.ok(view.runtimeModels['claude-code'].models.includes('claude-sonnet-4-6'))
    const sendInitial = async () => {
      const body = new FormData()
      body.set('payload', JSON.stringify({ id: 'new-shared-message', text: 'Initial message from React',
        target: { draft: { ai: 'claude-code', id: 'new-shared-draft', folder: group.id } } }))
      body.append('files', new File(['attachment text'], 'sample.txt', { type: 'text/plain' }))
      const response = await fetch(base + '/api/submissions', { method: 'POST', body, signal: AbortSignal.timeout(15_000) })
      if (response.status === 503) return
      assert.equal(response.status, 202, await response.clone().text())
      return (await response.json()).session.id as string
    }
    const id = await eventually(sendInitial)
    const session = { ai: 'claude-code', id }
    const original = (await oldJson('/sessions')).web.find((row: { id: string }) => row.id === id)
    assert.equal(original.folder, group.id)
    assert.equal(original.cwd.toLowerCase(), cwd.toLowerCase())
    await eventually(async () => (await get('/sessions/claude-code/' + id)).messages.some((row: { text: string }) =>
      row.text.includes('First reply in the shared session')) ? true : undefined)
    assert.ok(requests.some(body => body.includes('sample.txt')))
    assert.equal(await eventually(sendInitial), id)

    await oldJson('/chat/claude-code/model-preferences', { resource: '', model: 'claude-sonnet-4-6', effort: '' }, 'PUT')
    assert.equal((await get('/runtime-preferences/claude-code')).suppliers[''].model, 'claude-sonnet-4-6')
    const updated = await fetch(base + '/api/runtime-preferences/claude-code', { method: 'PUT',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        session: id, choice: { supplier: null, model: 'claude-sonnet-4-6', effort: null },
      }) })
    assert.ok(updated.ok, await updated.clone().text())
    assert.equal((await oldJson('/chat/claude-code/sessions/' + id + '/settings')).settings.model, 'claude-sonnet-4-6')

    const pause = (paused: boolean) => fetch(base + '/api/sessions/claude-code/' + id + '/queue/paused', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused }),
    })
    assert.equal((await pause(true)).status, 200)
    const next = new FormData()
    next.set('payload', JSON.stringify({ id: 'shared-followup-message', text: 'Read fixture.txt', target: { session } }))
    const sendTwice = await Promise.all([1, 2].map(() =>
      fetch(base + '/api/submissions', { method: 'POST', body: next, signal: AbortSignal.timeout(12_000) })))
    assert.deepEqual(sendTwice.map(response => response.status), [202, 202])
    assert.deepEqual((await oldJson('/outbox/claude-code/' + id)).items.map((item: { id: string }) => item.id),
      ['shared-followup-message'])
    assert.equal((await pause(false)).status, 200)
    await eventually(async () => {
      const page = await oldJson('/chat/claude-code/sessions/' + id + '/messages')
      return page.items.some((item: { text?: string }) => item.text === 'Claude used the Read tool') ? page.items : undefined
    }).then(items => assert.equal(items.filter((item: { kind: string; text?: string }) =>
      item.kind === 'user' && item.text === 'Read fixture.txt').length, 1))
    assert.ok(requests.some(body => body.includes('proof-from-Claude-Code-Read')))
    await oldJson('/outbox/claude-code/' + id, { id: 'legacy-cross-view', channel: 'chat', text: 'Continuation from Vue' })
    await eventually(async () => (await get('/sessions/claude-code/' + id)).messages.some((row: { text: string }) =>
      row.text === 'Continuation from Vue') ? true : undefined)
    await oldJson('/chat/claude-code/sessions/' + id + '/settings', { permission_mode: 'default' }, 'PUT')
    await oldJson('/outbox/claude-code/' + id, { id: 'legacy-approval', channel: 'chat', text: 'Write approval.txt' })
    const turn = await eventually(async () => {
      const view = await get('/sessions/claude-code/' + id)
      return view.turn?.approvals?.some((row: { tool: string }) => row.tool === 'Write') ? view.turn : undefined
    })
    const decision = await fetch(base + '/api/sessions/claude-code/' + id + '/tool-approval/' + turn.approvals[0].id, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ turnId: turn.id, allow: true }),
    })
    assert.equal(decision.status, 200, await decision.clone().text())
    await eventually(async () => await readFile(approvalFile, 'utf8').catch(() => undefined))
      .then(text => assert.equal(text, 'approved by the React client'))
  } catch (error) {
    throw new Error(`Shared Claude run failed after ${requests.length} model requests`, { cause: error })
  } finally {
    if (legacyAddress && upstream.exitCode === null) await eventually(async () => {
      const res = await fetch(legacyAddress + '/fixture-idle', { signal: AbortSignal.timeout(1200) }).catch(() => undefined)
      return (res?.ok && (await res.json()).idle) ? true : undefined
    }, 6_000).catch(() => {})
    provider.closeAllConnections()
    await Promise.all([stop(node), stop(upstream)])
  }
})
