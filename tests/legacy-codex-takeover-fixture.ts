import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { NativeRunner } from '../server/harness.ts'
import { stageLegacyPeerTasks } from '../server/legacy-peer-tasks.ts'
import { readLegacyCodexThreads, matchLegacyCodexEvidence } from '../server/legacy-codex-evidence.ts'
import { auditLegacyPeerTakeover, stageLegacyPeerTakeover, verifyLegacyPeerTakeover } from '../server/legacy-peer-task-takeover.ts'
import { withTakeoverCandidate } from './peer-fixture.ts'

const codex = process.env.LINGNET_SMOKE_CODEX
export const codexTakeoverFixtureAvailable = !!codex
type Verify = (base: string, final: string, resumed: string) => Promise<void>
const model = 'gpt-5.4'
const nodeId = 'old-codex-checkpoint-node'
const contexts = { request_id: 'old-request', note: '隔离业务上下文' }

function sourceTurn(id: string, started_at: number) {
  return { id: `${id}-turn`, session_id: id, instruction: `隔离旧请求 ${id}`, requester: { id: 'fixture-peer', display_name: '旧节点', kind: 'device', session: '' },
    context: { ...contexts, request_id: id + '-request' }, request_type: 'diagnose', runtime: 'codex', model, status: 'running', stage: 'calling_ai',
    created_at: started_at, started_at, updated_at: started_at, heartbeat_at: started_at, finished_at: null, result_report: null, error_message: null }
}

function prompt(row: ReturnType<typeof sourceTurn>) {
  return `灵网会话 ${row.session_id}，来自 旧节点（排查）：\n\n${row.instruction}\n\n附带上下文：{"note": "隔离业务上下文"}`
}

export function verifyCodexEvidenceMatching() {
  const row = sourceTurn('first', 1800.1)
  const turn = { startedAt: 1800, status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: prompt(row) }] },
    { type: 'agentMessage', phase: 'final_answer', text: '已答复' }] }
  const thread = { id: 'fixture-thread', source: 'exec', turns: [turn] }
  assert.deepEqual(matchLegacyCodexEvidence(row, undefined, thread.id, thread), { nativeId: thread.id, final: '已答复' })
  assert.deepEqual(matchLegacyCodexEvidence(row, thread.id, thread.id, thread), { nativeId: thread.id, final: '已答复' })
  assert.equal(matchLegacyCodexEvidence({ ...row, started_at: 1801 }, undefined, thread.id, thread), undefined)
  assert.equal(matchLegacyCodexEvidence({ ...row, instruction: '另一句话' }, undefined, thread.id, thread), undefined)
  assert.equal(matchLegacyCodexEvidence(row, undefined, thread.id, { ...thread, parentThreadId: 'parent' }), undefined)
  const continued = { ...thread, turns: [{ ...turn, items: [{ type: 'userMessage', content: [{ type: 'text',
    text: prompt(row).replace(`灵网会话 ${row.session_id}，来自 `, '') }] }] }] }
  assert.equal(matchLegacyCodexEvidence(row, undefined, thread.id, continued), undefined)
  assert.deepEqual(matchLegacyCodexEvidence(row, thread.id, thread.id, continued), { nativeId: thread.id })
}

export async function runCodexTakeoverFixture(verify?: Verify) {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-old-codex-evidence-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  const rows: ReturnType<typeof sourceTurn>[] = []
  const inputs: string[][] = []
  let reached!: () => void
  const atModel = new Promise<void>(resolve => { reached = resolve })
  const server = createServer(async (req, res) => {
    const path = req.url
    if (path === '/api/lingnet/admin/task-export' && req.headers.authorization === 'Bearer archive-fixture') {
      const frames = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: nodeId },
        ...rows.flatMap(row => [{ type: 'session', row: { id: row.session_id, local_device_id: nodeId, peer_device_id: 'fixture-peer',
          peer_name: '旧节点', title: row.session_id, status: 'running', last_turn_id: row.id, created_at: row.created_at, updated_at: row.updated_at } },
        { type: 'turn', row }]), { type: 'end', sessions: rows.length, turns: rows.length }]
      return res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
    }
    if (path !== '/v1/responses' || req.headers.authorization !== 'Bearer codex-fixture') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const user = (JSON.parse(body).input ?? []).filter((item: { role?: string }) => item.role === 'user')
      .flatMap((item: { content?: { text?: string }[] }) => item.content?.map(content => content.text ?? '') ?? []) as string[]
    inputs.push(user)
    if (user.at(-1)?.includes('old-interrupted')) {
      sendCodex(res)
      return reached()
    }
    sendCodex(res, user.at(-1)?.includes('old-final') ? '旧版已保存答复' : '接管续接答复')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
check_for_update_on_startup = false
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Legacy checkpoint fixture"
base_url = "${origin}/v1"
env_key = "FIXTURE_KEY"
wire_api = "responses"
`)
  const settings = { LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: codex,
    LINGNET_CODEX_MODEL: model, LINGNET_CODEX_ENV_FIXTURE_KEY: 'codex-fixture', LINGNET_CODEX_DISCOVER: '0' }
  try {
    await rehearse(scratch.path, settings, rows, origin, atModel, inputs, verify)
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
}

async function rehearse(scratch: string, settings: NodeJS.ProcessEnv, rows: ReturnType<typeof sourceTurn>[], origin: string,
  atModel: Promise<void>, inputs: string[][], verify?: Verify) {
  const native = new NativeRunner(scratch, settings)
  const finished = sourceTurn('old-final', Date.now() / 1000)
  const answer = await native.run({ ai: 'codex', prompt: prompt(finished), signal: AbortSignal.timeout(15_000), delta() {} })
  assert.ok(answer.nativeId)
  const interrupted = sourceTurn('old-interrupted', Date.now() / 1000)
  const stop = new AbortController()
  let interruptedId: string | undefined
  const flight = native.run({ ai: 'codex', prompt: prompt(interrupted), signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]),
    delta() {}, checkpoint(id) { interruptedId = id } })
  const cancelled = assert.rejects(flight)
  await Promise.race([atModel, delay(12_000, undefined, { ref: false }).then(() => assert.fail('原生请求没有进入隔离模型'))])
  await delay(200)
  stop.abort()
  await cancelled
  assert.ok(interruptedId)
  rows.push(finished, interrupted)

  const archive = join(scratch, 'archive')
  const candidate = join(scratch, 'candidate')
  const bindings = join(scratch, 'threads.json')
  await stageLegacyPeerTasks(origin, 'archive-fixture', nodeId, archive)
  writeFileSync(bindings, JSON.stringify({ [finished.id]: answer.nativeId, [interrupted.id]: interruptedId }))
  await readLegacyCodexThreads(archive, candidate, settings, async read => {
    for (const [row, id] of [[finished, answer.nativeId!], [interrupted, interruptedId!]] as const) {
      const thread = await read(id)
      const last = (thread.turns as { startedAt?: number; status?: string; items: { type: string }[] }[]).at(-1)
      assert.ok(matchLegacyCodexEvidence(row, undefined, id, thread), JSON.stringify({ source: thread.source,
        startedAt: last?.startedAt, oldStart: row.started_at, updatedAt: thread.updatedAt, status: last?.status, items: last?.items.map(item => item.type) }))
    }
  })
  const staged = await stageLegacyPeerTakeover(archive, undefined, candidate, true, { codex: bindings }, settings)
  assert.equal(staged.codexCheckpoints, 2)
  assert.equal(staged.queued, 2)
  assert.equal((await verifyLegacyPeerTakeover(candidate)).codexCheckpoints, 2)
  assert.equal((await auditLegacyPeerTakeover(archive, candidate, { codex: bindings }, settings)).audit.checkpoints, 2)
  assert.equal(inputs.length, 2)
  await withTakeoverCandidate(candidate, { LINGNET_DSH_HOME: '', LINGNET_CLAUDE_HOME: '', ...settings }, nodeId, 'codex', async (base, get) => {
    const [saved, resumed] = await Promise.all([get(finished.id), get(interrupted.id)])
    assert.equal(saved.result_report?.final_message, '旧版已保存答复')
    assert.equal(resumed.result_report?.final_message, '接管续接答复')
    await verify?.(base, finished.session_id, interrupted.session_id)
  })
  assert.equal(inputs.length, 3)
  assert.equal(inputs[2]?.filter(input => input.includes(interrupted.instruction)).length, 1)
  assert.match(inputs[2]?.at(-1) ?? '', /继续完成原始请求/)
}

function sendCodex(res: ServerResponse, text?: string) {
  const response = { id: 'resp_' + randomUUID(), object: 'response', model, status: 'completed',
    usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 } }
  const events: object[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }]
  if (text !== undefined) {
    const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] }
    events.push({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...response, output: [item] } })
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
  for (const [sequence_number, event] of events.entries()) res.write(`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
  if (text !== undefined) res.end()
}
