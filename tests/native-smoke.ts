import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createClient } from '../src/client.ts'
import type { Conversation, LegacyCheckpoint, Overview } from '../src/domain.ts'
import { Repository } from '../server/repository.ts'
import { sealCombinationStage } from '../server/runtime-combination.ts'
import { takeoverCandidate } from './native-candidate-fixture.ts'
import type { AclBinding } from '../server/acl-binding.ts'
import { readLegacyCodexThreads } from '../server/legacy-codex-evidence.ts'

// These are deliberately fake model endpoints. The CLI binaries and their
// on-disk session handling are real. No saved account or API key is needed.
const codex = process.env.LINGNET_SMOKE_CODEX
const claude = process.env.LINGNET_SMOKE_CLAUDE
assert.ok(codex && claude, 'Set both CLI binary paths')
const scratch = process.env.LINGNET_SMOKE_DIR ? undefined : mkdtempDisposableSync(join(tmpdir(), 'lingnet-native-smoke-'))
const root = process.env.LINGNET_SMOKE_DIR || scratch!.path
mkdirSync(root, { recursive: true })
assert.equal(readdirSync(root).length, 0, 'The smoke directory must be empty')
const received: Record<string, string[]> = { codex: [], claude: [] }
const codexRoutes: { path: string; input: string }[] = []
const claudeBackupInputs: string[] = []
const claudeCombinationRoutes: { path: string; model: string; input: string }[] = []
const efforts: Record<string, unknown[]> = { codex: [], claude: [] }
let codexInferenceRequests = 0
let claudeInferenceRequests = 0
const quotaStart = Date.now()
let quotaRecovery: number | undefined
const execute = promisify(execFile)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
const memo = '本机附件核验 α\n第二行'
const textFile = new File([memo], '核验,附件.txt', { type: 'text/plain' })
const pngFile = new File([png], '蓝色,截图.png', { type: 'application/octet-stream' })
const pdf = '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\n%%EOF'
const pdfFile = new File([pdf], '一页.pdf', { type: 'application/pdf' })

const completed = { status: 'completed', id: 'resp_smoke', model: 'gpt-5.4', object: 'response' }
const output = { type: 'message', role: 'assistant', id: 'msg_smoke', status: 'completed',
  content: [{ type: 'output_text', text: 'Codex mock reply', annotations: [] }] }
const codexEvents = [
  { type: 'response.created', response: { ...completed, status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: output.id, delta: 'Codex mock reply' },
  { type: 'response.output_item.done', output_index: 0, item: output },
  { type: 'response.completed', response: { ...completed, output: [output], usage: { input_tokens: 110,
    input_tokens_details: { cached_tokens: 80 }, output_tokens: 8, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 118 } } },
]
const claudeEvents = [
  { type: 'message_start', message: { id: 'msg_smoke', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6',
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 60, cache_creation_input_tokens: 10 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude mock reply' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
]
const planIds = Array.from({ length: 5 }, (_, index) => `smoke-plan-${index + 1}`)
const combinedPlan = 'lingnet smoke prompt combined independent branch'
let manualPlans = 0
const autoIds = ['smoke-auto-first', 'smoke-auto-second']
let linkedReply: { path: string; markdown: string } | undefined
let legacyClaudeToolCount = 0
const remote = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const path = new URL(req.url ?? '', 'http://127.0.0.1').pathname
  if (path === '/identity') {
    if (req.headers.authorization !== 'Bearer smoke-hosted-takeover') { res.writeHead(401).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'test-owner', name: 'Smoke owner', issuer: 'codeyun', superuser: false,
    }))
    return
  }
  if (path === '/quota/account%3Acodex' && req.method === 'GET' && req.headers.authorization === 'Bearer smoke-quota') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      resource: 'account:codex', stale: false, data: { balance: 1, observed_at: (quotaRecovery ?? quotaStart) / 1000 },
    }))
    return
  }
  const family = path.endsWith('/responses') ? 'codex' : path.endsWith('/messages') ? 'claude' : null
  if (!family || req.method !== 'POST') {
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
    return
  }
  if (path.startsWith('/backup/') && req.headers.authorization !== 'Bearer synthetic-backup') {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    return
  }
  if (path.startsWith('/claude-backup/') && req.headers['x-api-key'] !== 'synthetic-claude-backup') {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    return
  }
  const request = JSON.parse(body)
  if (family === 'codex') codexInferenceRequests++
  else claudeInferenceRequests++
  const inputs = JSON.stringify(family === 'codex' ? request.input : request.messages)
  if (family === 'claude' && inputs.includes('lingnet smoke prompt legacy-permission-mode')) {
    legacyClaudeToolCount = Array.isArray(request.tools) ? request.tools.length : 0
  }
  if (family === 'codex') codexRoutes.push({ path, input: inputs })
  if (family === 'claude' && inputs.includes('claude-combination-')) {
    claudeCombinationRoutes.push({ path, model: request.model, input: inputs })
  }
  if (path.startsWith('/claude-backup/') && inputs.includes('claude-supplier-switch')) claudeBackupInputs.push(inputs)
  const planning = family === 'codex' && inputs.includes('你只负责给发件箱排序')
  if (family === 'codex' && quotaRecovery === undefined && !path.startsWith('/backup/') && inputs.includes('combo-confirmed-quota')) {
    res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({
      error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'Provider quota exhausted' },
    }))
    return
  }
  if (family === 'claude' && !path.startsWith('/claude-backup/') && inputs.includes('claude-combination-quota')) {
    res.writeHead(402, { 'content-type': 'application/json' }).end(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'Provider credit balance is insufficient' },
    }))
    return
  }
  if (inputs.includes('lingnet smoke reject')) {
    res.writeHead(401, { 'content-type': 'application/json' })
      .end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid api key synthetic' } }))
    return
  }
  if (planning) {
    const batch = [planIds, autoIds].find(ids => ids.every(id => inputs.includes(id)))
    const split = batch === planIds && ++manualPlans === 2 ? planIds.slice(-2) : []
    const planAnswer = batch ? JSON.stringify({ order: [...batch].reverse().filter(id => !split.includes(id)), summary: '本地回归排序', reasons: {},
      ...(split.length && { parallel: [{ ids: split, task: combinedPlan }] }) }) : '无效计划'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [index, event] of codexEvents.entries()) {
      const data = JSON.stringify({ ...event, sequence_number: index }).replaceAll(JSON.stringify('Codex mock reply'), JSON.stringify(planAnswer))
      res.write(`event: ${event.type}\ndata: ${data}\n\n`)
    }
    res.end()
    return
  }
  if (!inputs.includes('lingnet smoke prompt')) {
    // Claude Code can issue separate short helper requests, e.g. to generate a title.
    if (family === 'codex') {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{}')
      return
    }
  } else {
    received[family]!.push(inputs)
    efforts[family]!.push(family === 'codex' ? request.reasoning?.effort : request.output_config?.effort)
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [index, event] of (family === 'codex' ? codexEvents : claudeEvents).entries()) {
    const data = JSON.stringify({ ...event, sequence_number: index })
    const response = linkedReply && inputs.includes('smoke prompt verify-local-artifact')
      ? data.replaceAll(JSON.stringify(family === 'codex' ? 'Codex mock reply' : 'Claude mock reply'), JSON.stringify(linkedReply.markdown)) : data
    res.write(`event: ${event.type}\ndata: ${response}\n\n`)
  }
  res.end()
})
let server: ChildProcess | undefined
async function startServer(env: NodeJS.ProcessEnv, takeover?: { dir: string; binding: AclBinding }) {
  const processRunner = spawn(process.execPath, ['server/main.ts'], {
    env: { ...process.env, ...env, LINGNET_DATA_DIR: root, LINGNET_NATIVE: '1',
      LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0', LINGNET_RECOVERY: '0',
      LINGNET_MOUNT_PATH: '', LINGNET_LEGACY_WRITE_REHEARSAL: '0', LINGNET_PEER_TASKS: '0',
      LINGNET_LEGACY_HOSTED_TAKEOVER: takeover ? '1' : '0',
      LINGNET_ACL_REHEARSAL_ISSUER: takeover?.binding.issuer ?? '',
      LINGNET_HOST_VERIFY_URL: takeover?.binding.verifier ?? '', LINGNET_HOST_ORIGIN: takeover?.binding.origin ?? '',
      ...(takeover ? { LINGNET_DATA_DIR: takeover.dir } : {}) },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  })
  server = processRunner
  const listening = createInterface({ input: processRunner.stdout })
  for await (const line of listening) {
    const port = line.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1]
    if (port) return `http://127.0.0.1:${port}/api`
  }
  throw new Error('LingNet smoke server did not start')
}
async function start(env: NodeJS.ProcessEnv) { return createClient(await startServer(env)) }
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  const exit = once(server, 'exit')
  server.kill()
  await exit
}
async function waitFor<View extends Conversation | Overview>(read: () => Promise<View>, condition: (value: View) => boolean, allowedError?: string) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const view = await read()
    if (condition(view)) return view
    if ('queue' in view) {
      const failed = view.queue.find(item => item.error && item.error !== allowedError)
      if (failed) throw new Error(failed.error)
    }
    await setTimeout(200)
  }
  throw new Error('LingNet smoke turn timed out')
}

remote.listen(0, '127.0.0.1')
await once(remote, 'listening')
const artifacts = mkdtempDisposableSync(join(tmpdir(), 'lingnet-smoke-artifacts-'))
try {
  const address = remote.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const artifact = join(realpathSync(artifacts.path), '运行器核验.txt').replaceAll('\\', '/')
  const report = join(realpathSync(artifacts.path), '运行器报告.pdf').replaceAll('\\', '/')
  const artifactBytes = 'CLI artifact fixture only'
  writeFileSync(artifact, artifactBytes)
  writeFileSync(report, pdf)
  linkedReply = { path: artifact, markdown: `[核验文件](${encodeURI(artifact)})\n\n[核验报告](${encodeURI(report)})` }
  const codexHome = join(root, 'codex')
  const backupHome = join(root, 'codex-backup')
  const claudeHome = join(root, 'claude')
  const notesHome = join(root, 'user')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(backupHome, { recursive: true })
  mkdirSync(notesHome, { recursive: true })
  const projectRoot = join(realpathSync(root), 'projects')
  mkdirSync(projectRoot)
  const projects = { codex: join(projectRoot, 'codex-project'), claude: join(projectRoot, 'claude-project') }
  for (const project of Object.values(projects)) {
    mkdirSync(project)
    await execute('git', ['init', '--quiet', '--template='], { cwd: project, windowsHide: true })
  }
  writeFileSync(join(codexHome, 'config.toml'), `model_provider = "smoke"\n
[features]
plugins = false
plugin_discovery_prefetch = false

[model_providers.smoke]
name = "LingNet smoke"
base_url = "${base}/v1"
env_key = "SMOKE_CODEX_KEY"
wire_api = "responses"
`)
  const primaryConfig = readFileSync(join(codexHome, 'config.toml'), 'utf8')
  writeFileSync(join(backupHome, 'config.toml'), primaryConfig.replace('/v1"', '/backup/v1"').replace('SMOKE_CODEX_KEY', 'SMOKE_BACKUP_KEY'))
  const combinations = join(root, 'staged-combination.json')
  writeFileSync(combinations, JSON.stringify(sealCombinationStage({ sourceDigest: '0'.repeat(64),
    policies: { codex: { model: 'gpt-5.4', routes: { 'gpt-5.4': ['default', 'backup'] } },
      'claude-code': { model: 'claude-sonnet-4-6', routes: { 'claude-sonnet-4-6': ['default', 'backup'] } } },
    unsupportedHarnesses: [], emptyHarnesses: [], blockedModels: [] })))
  const settings = {
    LINGNET_WORKDIR: join(root, 'workspace'), LINGNET_WORKDIRS: '[]', LINGNET_WORKDIR_ROOTS: JSON.stringify([projectRoot]),
    LINGNET_PROJECT_ROOTS: JSON.stringify([projectRoot]),
    LINGNET_DOCUMENT_ROOTS: JSON.stringify([artifacts.path]),
    LINGNET_QUOTA_URL: base + '/quota/{resource}', LINGNET_QUOTA_TOKEN: 'smoke-quota',
    LINGNET_QUOTA_MAPPING: '{"codex":{"default":"account:codex"}}', LINGNET_QUOTA_POLL_MS: '1000',
    LINGNET_CODEX_EXECUTABLE: codex, LINGNET_CODEX_HOME: codexHome, LINGNET_CODEX_MODEL: 'gpt-5.4',
    LINGNET_CODEX_WORKSPACE_WRITE: '1',
    LINGNET_CODEX_DISCOVER: '1', LINGNET_CODEX_MODELS: process.env.LINGNET_SMOKE_DISCOVERY_MODELS || 'gpt-6.1-sol,gpt-5.5',
    LINGNET_CODEX_EFFORTS: '', LINGNET_CODEX_MODEL_EFFORTS: '{"gpt-5.4":["low","medium"]}',
    LINGNET_CODEX_ENV_SMOKE_CODEX_KEY: 'synthetic-only',
    LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"Loopback backup"}]',
    LINGNET_CODEX_COMBINATION: '', LINGNET_COMBINATION_FILE: combinations,
    LINGNET_CODEX_SUPPLIER_BACKUP_HOME: backupHome,
    LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'gpt-5.4',
    LINGNET_CODEX_SUPPLIER_BACKUP_MODELS: 'gpt-5.5',
    LINGNET_CODEX_SUPPLIER_BACKUP_ENV_SMOKE_BACKUP_KEY: 'synthetic-backup',
    LINGNET_CLAUDE_EXECUTABLE: claude, LINGNET_CLAUDE_HOME: claudeHome, LINGNET_CLAUDE_MODEL: 'claude-sonnet-4-6',
    LINGNET_CLAUDE_DISCOVER: '1', LINGNET_CLAUDE_MODELS: 'sonnet,haiku',
    LINGNET_CLAUDE_EFFORTS: '', LINGNET_CLAUDE_MODEL_EFFORTS: '{"claude-sonnet-4-6":["low","medium"]}',
    LINGNET_CLAUDE_ENV_ANTHROPIC_API_KEY: 'synthetic-only', LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL: base,
    LINGNET_CLAUDE_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    LINGNET_CLAUDE_ENV_HOME: notesHome, LINGNET_CLAUDE_ENV_USERPROFILE: notesHome,
    LINGNET_CLAUDE_SUPPLIERS: '[{"id":"backup","label":"Loopback backup"}]',
    LINGNET_CLAUDE_COMBINATION: '',
    LINGNET_CLAUDE_SUPPLIER_BACKUP_HOME: join(root, 'claude-backup'),
    LINGNET_CLAUDE_SUPPLIER_BACKUP_MODEL: 'claude-sonnet-4-6',
    LINGNET_CLAUDE_SUPPLIER_BACKUP_ENV_ANTHROPIC_API_KEY: 'synthetic-claude-backup',
    LINGNET_CLAUDE_SUPPLIER_BACKUP_ENV_ANTHROPIC_BASE_URL: base + '/claude-backup',
    LINGNET_CLAUDE_SUPPLIER_BACKUP_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    LINGNET_CLAUDE_SUPPLIER_BACKUP_ENV_HOME: notesHome, LINGNET_CLAUDE_SUPPLIER_BACKUP_ENV_USERPROFILE: notesHome,
  }
  let api = await start(settings)
  assert.deepEqual((await api.directories(projectRoot, '')).directories.map(entry => entry.path).sort(), Object.values(projects).sort())
  const discoveredProjects = (await api.projectDirectories()).paths
  assert.deepEqual(discoveredProjects.toSorted(), Object.values(projects).sort())
  const probeModels = settings.LINGNET_CODEX_MODELS.split(',').map(model => model.trim())
  const discovered = await waitFor(() => api.overview(), view => probeModels.some(model =>
    !!view.runtimeModels?.codex?.modelEfforts?.[model]?.efforts.length))
  assert.equal(discovered.runtimeModels?.codex?.defaultModel, settings.LINGNET_CODEX_MODEL)
  assert.equal(codexInferenceRequests, 0)
  console.log('codex: discovered allowlisted model capabilities without an inference request')
  const claudeCatalog = await waitFor(() => api.overview(), view =>
    !!view.runtimeModels?.['claude-code']?.modelEfforts?.sonnet?.efforts.length)
  assert.equal(claudeCatalog.runtimeModels?.['claude-code']?.defaultModel, settings.LINGNET_CLAUDE_MODEL)
  assert.equal(claudeInferenceRequests, 0)
  console.log('claude-code: discovered allowlisted model capabilities without an inference request')
  for (const [ai, family, text, total] of [
    ['codex', 'codex', 'Codex mock reply', 110], ['claude-code', 'claude', 'Claude mock reply', 90],
  ] as const) {
    const target = { ai, id: `smoke-${family}` }
    const cwd = discoveredProjects.find(project => project === projects[family])
    assert.ok(cwd)
    const initial = { id: `${family}-alpha`, text: 'lingnet smoke prompt alpha', files: [pngFile, textFile], cwd, draftEffort: 'low',
      target: { draft: { ...target, folder: ai === 'codex' ? 'default' : 'claude', parent: null } } }
    assert.deepEqual(await api.send(initial).then(({ session }) => ({ id: session.id, cwd: session.cwd })), { id: target.id, cwd: projects[family] })
    await api.send(initial)
    const read = () => api.conversation(target)
    const first = await waitFor(read, view => !view.queue.length && view.messages.length === 2)
    assert.equal(first.session.effort, 'low')
    assert.equal(first.messages[1]?.text, text)
    assert.equal(first.messages[1]?.usage?.input, total)
    const firstContext = first.messages[1]?.usage?.context
    if (ai === 'claude-code') assert.equal(firstContext?.used, 97)
    const image = first.messages[0]?.attachments?.find(file => file.name === pngFile.name)
    assert.ok(image)
    assert.equal(image.type, 'image/png')
    assert.ok(received[family]?.[0]?.includes('本机附件核验'))
    assert.match(received[family]?.[0] ?? '', ai === 'codex' ? /"type":"input_image"/ : /"type":"image".*"media_type":"image\/png"/)
    if (ai === 'claude-code') assert.ok(received[family]?.[0]?.includes(png.toString('base64')))
    // Reconnect against the same data directory after restarting the host process.
    await stop()
    api = await start({ ...settings, LINGNET_WORKDIR: join(root, 'new-default') })
    assert.deepEqual((await read()).messages[1]?.usage?.context, firstContext)
    const followup = ai === 'codex' ? [pngFile] : [pdfFile]
    const fetched = await fetch(api.attachmentUrl(image, true))
    assert.equal(fetched.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png)
    const followupId = `${family}-beta`
    await api.pauseQueue(target, true)
    await api.send({ id: followupId, target: { session: target }, text: 'lingnet smoke prompt beta', files: followup,
      notBefore: Date.now() + 60_000 })
    const note = await api.addComment(target, followupId, 'runner-private comment marker', 'smoke')
    const gate = `${family}-maintenance-gate`
    await api.addQueueControl(target, gate, { kind: 'pause', resumeAt: null }, { anchor: followupId, side: 'before' })
    await api.addQueueControl(target, `${family}-effort`, { kind: 'model', effort: 'medium' }, { anchor: followupId, side: 'before' })
    const waiting = await read()
    assert.equal(waiting.queuePaused, true)
    assert.equal(waiting.queue.find(item => item.id === followupId)?.effort, 'low')
    assert.equal(waiting.messages.length, 2)
    assert.equal(received[family]!.length, 1)
    const edit = await api.beginQueueEdit(target, followupId)
    await api.saveQueueEdit(target, followupId, { token: edit.token, text: edit.text, files: [],
      retain: edit.attachments.map(file => file.id), notBefore: null })
    await api.pauseQueue(target, false)
    assert.deepEqual((await read()).queue[0]?.control, { kind: 'pause', resumeAt: null })
    assert.equal(received[family]!.length, 1)
    const controlEdit = await api.beginQueueEdit(target, gate)
    await api.saveQueueControl(target, gate, controlEdit.token, { kind: 'pause', resumeAt: Date.now() + 100 })
    const second = await waitFor(read, view => !view.queue.length && view.messages.length === 4)
    assert.equal(second.session.effort, 'medium')
    assert.equal(second.session.cwd, projects[family])
    assert.equal(second.messages[3]?.text, text)
    assert.equal(second.messages[3]?.usage?.input, total)
    assert.equal(second.messages[3]?.usage?.usd, undefined)
    if (ai === 'claude-code') assert.equal(second.messages[3]?.usage?.context?.used, 97)
    assert.equal(received[family]!.length, 2)
    assert.deepEqual(efforts[family], ['low', 'medium'])
    const bound = await api.comments(target, followupId)
    assert.equal(bound.phase, 'history')
    assert.equal(bound.items[0]?.id, note.id)
    assert.equal(second.messages.some(message => message.id === gate), false)
    const resumed = received[family]?.[1] ?? ''
    if (ai === 'claude-code') {
      assert.match(resumed, /"type":"document".*"media_type":"application\/pdf"/)
      assert.ok(resumed.includes(Buffer.from(pdf).toString('base64')))
    } else assert.match(resumed, /"type":"input_image"/)
    assert.ok(received[family]!.some(request => request.includes('prompt alpha') && request.includes('prompt beta')))
    assert.ok(received[family]!.every(request => !request.includes('runner-private comment marker')))
    console.log(`${ai}: submit, de-duplicate, restart, pause/edit/resume the outbox, usage, image and document payloads`)

    const live: Repository = new Repository(join(root, 'native.sqlite'), false, true)
    let nativeId: string | undefined
    try { nativeId = live.nativeThread(target)?.nativeId } finally { live.close() }
    assert.ok(nativeId)
    const legacy = { ai, id: nativeId }
    const checkpoint: LegacyCheckpoint = { runId: 'legacy-smoke-run', status: 'failed', startedAt: Date.now(),
      nativeId, outboxId: 'old-submission', delivered: true, recoveryDelivered: false, pendingHandoff: false,
      retryOriginal: false, resumeRequested: false, awaitingEvidence: false, handoffs: 0,
      prompt: 'lingnet smoke prompt beta', options: { cwd: projects[family], effort: 'low',
        model: ai === 'codex' ? settings.LINGNET_CODEX_MODEL : settings.LINGNET_CLAUDE_MODEL,
        ...(ai === 'codex' ? { permission_mode: 'read-only' } : {}) } }
    const candidate = await takeoverCandidate(root, legacy, projects[family], checkpoint)
    const sealed = readFileSync(join(candidate, 'preview.sqlite'))
    const runRehearsal = (directory: string, extra: NodeJS.ProcessEnv = {}) => execute(process.execPath, [
      'server/recovery-cli.ts', 'rehearse-legacy-native', directory, ai, legacy.id,
    ], { windowsHide: true, timeout: 45_000, env: { ...process.env, ...settings,
      LINGNET_LEGACY_NATIVE_PERMISSION: '', LINGNET_LEGACY_NATIVE_WORKDIR: '', ...extra } })
    if (ai === 'codex') {
      const unsupported = await takeoverCandidate(root, legacy, projects[family], {
        ...checkpoint, runId: 'legacy-unavailable-permission',
        options: { ...checkpoint.options, permission_mode: 'danger-full-access' },
      })
      const before = received[family]!.length
      await assert.rejects(() => runRehearsal(unsupported), /旧版运行权限未在隔离运行器中开放/)
      assert.equal(received[family]!.length, before)
    }
    const result = JSON.parse((await runRehearsal(candidate)).stdout)
    assert.equal(result.status, 'completed')
    assert.equal(result.action, 'continue-thread')
    assert.equal(result.nativeId, nativeId)
    assert.equal(result.answerBytes, Buffer.byteLength(text))
    assert.equal(received[family]!.length, 3)
    assert.equal(efforts[family]![2], 'low')
    const resumeInput = JSON.stringify(JSON.parse(received[family]![2]!).filter((item: { role?: string }) => item.role === 'user').at(-1))
    assert.match(resumeInput, /继续完成原始请求/)
    assert.ok(!resumeInput.includes(checkpoint.prompt))
    assert.ok(!resumeInput.includes('takeover-attachment-marker'))
    await assert.rejects(runRehearsal(candidate), /已记录该轮演练/)
    assert.equal(received[family]!.length, 3)
    assert.deepEqual(readFileSync(join(candidate, 'preview.sqlite')), sealed)
    const receipts = join(ai === 'codex' ? codexHome : claudeHome, '.lingnet-native-rehearsal')
    const [receipt] = readdirSync(receipts)
    assert.ok(receipt?.endsWith('.jsonl'))
    const record = readFileSync(join(receipts, receipt), 'utf8')
    assert.deepEqual(record.trim().split('\n').map(line => JSON.parse(line).status), ['started', 'completed'])
    assert.doesNotMatch(record, /lingnet smoke prompt|takeover-attachment-marker|mock reply/)
    console.log(`${ai}: sealed legacy checkpoint resumed in the original CLI thread without replaying its request`)

    const handoff = await takeoverCandidate(root, legacy, projects[family], {
      ...checkpoint, runId: 'legacy-smoke-handoff', pendingHandoff: true, prompt: 'lingnet smoke prompt handoff',
    })
    const replacement = JSON.parse((await runRehearsal(handoff)).stdout)
    assert.equal(replacement.action, 'new-thread')
    assert.notEqual(replacement.nativeId, nativeId)
    assert.equal(received[family]!.length, 4)
    assert.match(received[family]![3]!, /已核对先前进度/)
    assert.match(received[family]![3]!, /lingnet smoke prompt handoff/)
    assert.match(received[family]![3]!, /takeover-attachment-marker/)
    console.log(`${ai}: sealed handoff opened a new CLI thread with prior progress and the original attachment`)

    const held = await takeoverCandidate(root, legacy, projects[family], {
      ...checkpoint, runId: 'legacy-smoke-hold', awaitingEvidence: true,
    })
    await assert.rejects(runRehearsal(held), /尚需核对原生运行结果/)
    assert.equal(received[family]!.length, 4)

    if (ai === 'codex') {
      const retry = await takeoverCandidate(root, legacy, projects[family], {
        ...checkpoint, runId: 'legacy-smoke-retry', delivered: false, retryOriginal: true, prompt: 'lingnet smoke prompt retry',
      })
      const retried = JSON.parse((await runRehearsal(retry)).stdout)
      assert.equal(retried.action, 'retry-original')
      assert.notEqual(retried.nativeId, nativeId)
      assert.equal(received[family]!.length, 5)
      assert.match(received[family]![4]!, /lingnet smoke prompt retry/)
      assert.match(received[family]![4]!, /takeover-attachment-marker/)
      assert.doesNotMatch(received[family]![4]!, /已核对先前进度/)
      console.log('codex: an explicitly undelivered request was retried with its attachment')
    }
    const permissionMode = ai === 'codex' ? 'danger-full-access' : 'bypassPermissions'
    const permissionCandidate = await takeoverCandidate(root, legacy, projects[family], {
      ...checkpoint, runId: 'legacy-smoke-permission-mode', pendingHandoff: true,
      prompt: 'lingnet smoke prompt legacy-permission-mode', options: { ...checkpoint.options, permission_mode: permissionMode },
    })
    const sandboxHome = ai === 'codex' ? codexHome : claudeHome
    const permissionWorkspace = join(sandboxHome, 'permission-workspace')
    mkdirSync(permissionWorkspace)
    const explicit = { LINGNET_LEGACY_NATIVE_PERMISSION: permissionMode }
    const beforePermission = received[family]!.length
    await assert.rejects(runRehearsal(permissionCandidate), /运行权限未在隔离运行器中开放/)
    await assert.rejects(runRehearsal(permissionCandidate, { ...explicit, LINGNET_LEGACY_NATIVE_WORKDIR: projects[family] }),
      /工作目录须位于隔离运行器目录内/)
    assert.equal(received[family]!.length, beforePermission)
    const selectedPermission = JSON.parse((await runRehearsal(permissionCandidate, {
      ...explicit, LINGNET_LEGACY_NATIVE_WORKDIR: permissionWorkspace,
    })).stdout)
    assert.equal(selectedPermission.permissionMode, permissionMode)
    assert.equal(selectedPermission.action, 'new-thread')
    assert.equal(received[family]!.length, beforePermission + 1)
    if (ai === 'claude-code') assert.ok(legacyClaudeToolCount > 0)
  }
  const session = { ai: 'codex', id: 'smoke-codex' } as const
  const beforePlan = await api.conversation(session)
  await api.pauseQueue(session, true)
  for (const id of planIds) await api.send({ id, target: { session }, text: `lingnet smoke prompt ${id}`, files: id === planIds.at(-1) ? [textFile] : [] })
  const startedPlan = await api.planQueue(session)
  const planned = await waitFor(() => api.conversation(session), view => view.queuePlan?.state === 'ready' || view.queuePlan?.state === 'failed')
  assert.equal(planned.queuePlan?.state, 'ready', planned.queuePlan?.error)
  assert.deepEqual(planned.queue.map(item => item.id), planIds)
  assert.deepEqual(planned.messages, beforePlan.messages)
  await api.applyQueuePlan(session, startedPlan.id)
  await api.orderQueue(session, planIds)
  const immediate = await api.planQueue(session, 'immediate')
  const applied = await waitFor(() => api.conversation(session), view =>
    view.queuePlan?.id === immediate.id && (view.queuePlan.state === 'applied' || view.queuePlan.state === 'failed'))
  assert.equal(applied.queuePlan?.state, 'applied', applied.queuePlan?.error)
  assert.equal(applied.queuePlan?.immediate, true)
  assert.equal(applied.queuePaused, true)
  assert.deepEqual(applied.queue.map(item => item.id), planIds.slice(0, -2).reverse())
  const branch = applied.queuePlan?.branches?.[0]
  assert.ok(branch)
  assert.deepEqual(branch.ids, planIds.slice(-2))
  await stop()
  api = await start(settings)
  assert.deepEqual((await api.conversation(session)).queue.map(item => item.id), planIds.slice(0, -2).reverse())
  const child = await api.conversation(branch.session)
  assert.deepEqual(child.session.parent, session)
  assert.equal(child.queuePaused, true)
  assert.deepEqual(child.queue.map(item => item.text), [combinedPlan])
  assert.deepEqual(child.queue[0]?.planSources?.map(item => item.id), branch.ids)
  assert.equal(child.queue[0]?.attachments?.[0]?.name, textFile.name)
  await api.pauseQueue(session, false)
  await api.pauseQueue(branch.session, false)
  const delivered = await waitFor(() => api.conversation(session), view => view.queue.length === 0)
  assert.deepEqual(delivered.messages.filter(message => planIds.includes(message.id)).map(message => message.id), planIds.slice(0, -2).reverse())
  const childResult = await waitFor(() => api.conversation(branch.session), view => view.queue.length === 0)
  assert.deepEqual(childResult.messages.filter(item => item.role === 'user').map(item => item.text), [combinedPlan])
  assert.deepEqual(childResult.messages[0]?.planSources?.map(item => item.id), branch.ids)
  const combinedRequests = received.codex!.filter(input => input.includes(combinedPlan))
  assert.equal(combinedRequests.length, 1)
  assert.match(combinedRequests[0]!, /本机附件核验/)
  console.log('codex: two queue rows become one durable CLI task with their original sources and attachment')
  await api.pauseQueue(session, true)
  await api.setAutoQueuePlan(session, true)
  for (const id of autoIds) await api.send({ id, target: { session }, text: `lingnet smoke prompt ${id}`, files: [] })
  await stop()
  api = await start(settings)
  assert.equal((await api.conversation(session)).queueAutoPlan, true)
  await api.pauseQueue(session, false)
  const automaticallyDelivered = await waitFor(() => api.conversation(session), view => view.queue.length === 0)
  assert.deepEqual(automaticallyDelivered.messages.filter(item => autoIds.includes(item.id)).map(item => item.id), [...autoIds].reverse())
  assert.equal(automaticallyDelivered.queuePlan?.automatic, true)
  const failOpen = ['smoke-auto-invalid-first', 'smoke-auto-invalid-second']
  await api.pauseQueue(session, true)
  for (const id of failOpen) await api.send({ id, target: { session }, text: `lingnet smoke prompt ${id}`, files: [] })
  await api.pauseQueue(session, false)
  const failedPlan = await waitFor(() => api.conversation(session), view => view.queue.length === 0)
  assert.deepEqual(failedPlan.messages.filter(item => failOpen.includes(item.id)).map(item => item.id), failOpen)
  assert.equal(failedPlan.queuePlan?.state, 'failed')
  await api.setAutoQueuePlan(session, false)
  console.log('codex: automatic plan survives restart, reorders two messages and fails open on invalid output')
  const routeStart = codexRoutes.length
  await api.refreshModels('codex', 'backup')
  assert.equal(codexRoutes.length, routeStart)
  await api.pauseQueue(session, true)
  const sendRoute = (id: string) => api.send({ id, target: { session }, text: `lingnet smoke prompt ${id}`, files: [] })
  await sendRoute('primary-snapshot')
  assert.equal((await api.setSessionSupplier(session, 'backup')).supplier, 'backup')
  await sendRoute('backup-switch')
  await sendRoute('backup-followup')
  await stop()
  api = await start(settings)
  const pending = await api.conversation(session)
  assert.equal(pending.session.supplier, 'backup')
  assert.deepEqual(pending.queue.map(item => item.supplier), [undefined, 'backup', 'backup'])
  await api.pauseQueue(session, false)
  await waitFor(() => api.conversation(session), view => !view.queue.length)
  assert.deepEqual(codexRoutes.slice(routeStart).map(item => item.path), ['/v1/responses', '/backup/v1/responses', '/backup/v1/responses'])
  assert.match(codexRoutes[routeStart + 1]!.input, /primary-snapshot/)
  assert.match(codexRoutes[routeStart + 1]!.input, /同一用户会话在新供应上的下一轮/)
  assert.equal(readdirSync(join(backupHome, 'sessions'), { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.jsonl')).length, 1)
  await api.setSessionSupplier(session, null)
  console.log('codex: queued supplier survives restart, switches endpoint once and carries history')
  const combination = { ai: 'codex', id: 'smoke-combination' } as const
  await api.send({ id: 'combo-initial', target: { draft: { ...combination, folder: 'default', parent: null } },
    text: 'lingnet smoke prompt combo-initial', supplier: '@combination', model: 'gpt-5.4', cwd: projects.codex, files: [] })
  await waitFor(() => api.conversation(combination), view => !view.queue.length)
  const deferred = codexRoutes.length
  await api.setCombinationSupplier(combination, 'backup')
  assert.equal((await api.conversation(combination)).pendingCombinationSupplier, 'backup')
  await api.send({ id: 'combo-deferred', target: { session: combination }, text: 'lingnet smoke prompt combo-deferred', files: [] })
  const deferredDelivery = await waitFor(() => api.conversation(combination), view => !view.queue.length)
  assert.equal(deferredDelivery.pendingCombinationSupplier, undefined)
  assert.deepEqual(codexRoutes.slice(deferred).map(item => item.path), ['/backup/v1/responses'])
  await api.setCombinationSupplier(combination, null)
  const combinationStart = codexRoutes.length
  await api.send({ id: 'combo-confirmed-quota', target: { session: combination },
    text: 'lingnet smoke prompt combo-confirmed-quota', files: [textFile] })
  const recovered = await waitFor(() => api.conversation(combination), view => !view.queue.length, '额度耗尽，正在切换组合供应')
  assert.equal(recovered.messages.at(-1)?.text, 'Codex mock reply')
  assert.equal(recovered.messages.filter(message => message.id === 'combo-confirmed-quota').length, 1)
  assert.deepEqual([...new Set(codexRoutes.slice(combinationStart).map(item => item.path))],
    ['/v1/responses', '/backup/v1/responses'])
  assert.match(codexRoutes.slice(combinationStart).find(item => item.path.startsWith('/backup/'))!.input, /本机附件核验/)
  await stop()
  api = await start(settings)
  const continuationStart = codexRoutes.length
  await api.send({ id: 'combo-after-restart', target: { session: combination },
    text: 'lingnet smoke prompt combo-after-restart', supplier: '@combination', model: 'gpt-5.4', files: [] })
  await waitFor(() => api.conversation(combination), view => !view.queue.length)
  assert.deepEqual(codexRoutes.slice(continuationStart).map(item => item.path), ['/backup/v1/responses'])
  assert.match(codexRoutes[continuationStart]!.input, /combo-confirmed-quota/)
  console.log('codex: combination kept its model, recovered quota failure and resumed the backup after restart')
  await assert.rejects(api.setCombinationSupplier(combination, null), /暂不支持/)
  quotaRecovery = Date.now()
  await waitFor(() => api.conversation(combination), view => !!view.combinationSuppliers?.includes(null))
  await api.setCombinationSupplier(combination, null)
  const quotaResumed = codexRoutes.length
  await api.send({ id: 'combo-quota-recovered', target: { session: combination },
    text: 'lingnet smoke prompt combo-quota-recovered', files: [] })
  await waitFor(() => api.conversation(combination), view => !view.queue.length)
  assert.deepEqual(codexRoutes.slice(quotaResumed).map(item => item.path), ['/v1/responses'])
  console.log('codex: fresh quota proof removed the persisted cooldown and restored the primary')
  const initialPolicy = await api.combinationSettings('codex')
  const managedPolicy = await api.saveCombinationSettings('codex', initialPolicy.revision, { ...initialPolicy.policy,
    routes: { ...initialPolicy.policy.routes, 'gpt-5.4': ['backup'] } })
  const managedStart = codexRoutes.length
  await api.send({ id: 'combo-admin-route', target: { session: combination },
    text: 'lingnet smoke prompt combo-admin-route', files: [] })
  await waitFor(() => api.conversation(combination), view => !view.queue.length)
  assert.deepEqual(codexRoutes.slice(managedStart).map(item => item.path), ['/backup/v1/responses'])
  assert.match(codexRoutes[managedStart]!.input, /combo-quota-recovered/)
  await api.saveCombinationSettings('codex', managedPolicy.revision, initialPolicy.policy)
  console.log('codex: changing the managed route moved the next turn to the configured supplier with history')
  const claudeSession = { ai: 'claude-code', id: 'smoke-claude' } as const
  await api.setSessionSupplier(claudeSession, 'backup')
  await api.send({ id: 'claude-supplier-switch', target: { session: claudeSession }, text: 'lingnet smoke prompt claude-supplier-switch', files: [] })
  const switchedClaude = await waitFor(() => api.conversation(claudeSession), view => !view.queue.length)
  assert.equal(switchedClaude.messages.at(-1)?.text, 'Claude mock reply')
  assert.ok(claudeBackupInputs.some(input => input.includes('同一用户会话在新供应上的下一轮')))
  console.log('claude-code: changed to the isolated backup endpoint with session history')
  const claudeCombination = { ai: 'claude-code', id: 'smoke-claude-combination' } as const
  const claudeFolder = await api.createFolder('组合供应 Claude Code', 'claude-code')
  await api.send({ id: 'claude-combination-quota', target: { draft: { ...claudeCombination, folder: claudeFolder.id, parent: null } },
    text: 'lingnet smoke prompt claude-combination-quota', supplier: '@combination', model: 'claude-sonnet-4-6',
    cwd: projects.claude, files: [textFile, pngFile] })
  const claudeRecovered = await waitFor(() => api.conversation(claudeCombination), view => !view.queue.length,
    '额度耗尽，正在切换组合供应')
  assert.equal(claudeRecovered.messages.at(-1)?.text, 'Claude mock reply')
  assert.equal(claudeRecovered.messages.filter(message => message.id === 'claude-combination-quota').length, 1)
  assert.equal(claudeRecovered.activeCombinationSupplier, 'backup')
  assert.deepEqual([...new Set(claudeCombinationRoutes.map(item => item.path))], ['/v1/messages', '/claude-backup/v1/messages'])
  const claudeHandoff = claudeCombinationRoutes.find(item => item.path.startsWith('/claude-backup/'))!
  assert.match(claudeHandoff.input, /本机附件核验/)
  assert.ok(claudeHandoff.input.includes(png.toString('base64')))
  assert.ok(claudeCombinationRoutes.every(item => item.model === 'claude-sonnet-4-6'))
  await stop()
  api = await start(settings)
  const claudeContinuation = claudeCombinationRoutes.length
  await api.send({ id: 'claude-combination-resume', target: { session: claudeCombination },
    text: 'lingnet smoke prompt claude-combination-resume', files: [] })
  await waitFor(() => api.conversation(claudeCombination), view => !view.queue.length)
  const claudeResumed = claudeCombinationRoutes.slice(claudeContinuation)
  assert.ok(claudeResumed.length > 0 && claudeResumed.every(item => item.path.startsWith('/claude-backup/')))
  assert.ok(claudeResumed.some(item => item.input.includes('claude-combination-quota') && item.input.includes('claude-combination-resume')))
  console.log('claude-code: combination kept the model and attachments, then resumed the backup after restart')
  for (const target of [session, claudeSession]) {
    await api.send({ id: `${target.ai}-local-artifact`, target: { session: target }, text: 'lingnet smoke prompt verify-local-artifact', files: [] })
    const completed = await waitFor(() => api.conversation(target), view => !view.queue.length)
    const message = completed.messages.at(-1)!
    assert.equal(message.text, linkedReply.markdown)
    const response: Response = await fetch(api.replyFileUrl(target) + '?' + new URLSearchParams({ path: linkedReply.path, message: message.id, view: 'preview' }))
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/)
    assert.equal(await response.text(), artifactBytes)
    const preview: Response = await fetch(api.replyFileUrl(target) + '?' + new URLSearchParams({ path: report, message: message.id, view: 'preview' }))
    assert.equal(preview.status, 200)
    assert.equal(preview.headers.get('content-type'), 'application/pdf')
    assert.match(preview.headers.get('content-disposition') ?? '', /^inline/)
    assert.equal(await preview.text(), pdf)
  }
  console.log('codex and claude-code: delivered message-bound artifact links from actual CLI output')
  linkedReply = undefined
  const codexHistory = (home = codexHome) => readdirSync(join(home, 'sessions'), { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.jsonl')).sort()
  const recordedCodexPolicy = (marker: string, home = codexHome) => {
    const rollout = codexHistory(home).map(path => readFileSync(join(home, 'sessions', path), 'utf8'))
      .find(contents => contents.includes(`lingnet smoke prompt ${marker}`))
    assert.ok(rollout, `Codex did not record ${marker}`)
    return rollout.split('\n').filter(Boolean).map(line => JSON.parse(line))
      .findLast(entry => entry.type === 'turn_context')?.payload
  }
  const existingHistory = codexHistory()
  assert.equal(recordedCodexPolicy('legacy-permission-mode')?.sandbox_policy?.type, 'danger-full-access')
  await api.send({ id: 'workspace-permission', target: { session }, text: 'lingnet smoke prompt workspace-permission',
    files: [], sandbox: 'workspace-write' })
  const permitted = await waitFor(() => api.conversation(session), view => !view.queue.length)
  assert.equal(permitted.messages.at(-1)?.text, 'Codex mock reply')
  assert.deepEqual(codexHistory(), existingHistory)
  const authorized = recordedCodexPolicy('workspace-permission')
  assert.equal(authorized?.approval_policy, 'never')
  assert.equal(authorized?.sandbox_policy?.type, 'workspace-write')
  assert.equal(authorized?.sandbox_policy?.network_access, false)
  assert.equal(authorized?.sandbox_policy?.exclude_tmpdir_env_var, true)
  assert.equal(authorized?.sandbox_policy?.exclude_slash_tmp, true)
  await api.send({ id: 'workspace-default-again', target: { session }, text: 'lingnet smoke prompt workspace-default-again', files: [] })
  const baseline = await waitFor(() => api.conversation(session), view => !view.queue.length)
  assert.equal(baseline.messages.at(-1)?.text, 'Codex mock reply')
  assert.deepEqual(codexHistory(), existingHistory)
  assert.equal(recordedCodexPolicy('workspace-default-again')?.sandbox_policy?.type, 'read-only')
  console.log('codex: actual CLI records workspace-write and then read-only in the same native thread')
  await assert.rejects(() => api.send({ id: 'unsupported-pdf', target: { session }, text: '', files: [pdfFile] }), /PDF/)
  await api.send({ id: 'reject-check', target: { session }, text: 'lingnet smoke reject', files: [pngFile] })
  const rejected = await waitFor(() => api.conversation(session), view =>
    view.queue[0]?.state === 'pending' && !!view.queue[0]?.error?.includes('授权失败'))
  assert.match(rejected.queue[0]?.error ?? '', /授权失败/)
  assert.equal(rejected.messages.at(-1)?.text, 'lingnet smoke reject')
  assert.equal(rejected.queue[0]?.attachments?.[0]?.id, rejected.messages.at(-1)?.attachments?.[0]?.id)
  assert.equal(rejected.messages.at(-1)?.attachments?.[0]?.name, pngFile.name)
  await assert.rejects(() => api.retry(session, 'reject-check'), /不能重试/)
  console.log('codex: rejected model request retains the original message and waits for automatic recovery')

  await stop()
  const binding: AclBinding = { issuer: 'codeyun', origin: base, verifier: base + '/identity' }
  const imported = { ai: 'codex', id: 'hosted-native-history' } as const
  const checkpoint: LegacyCheckpoint = {
    runId: 'hosted-smoke-legacy-run', status: 'failed', startedAt: Date.now(),
    outboxId: 'old-submission', delivered: true, recoveryDelivered: false, pendingHandoff: true,
    retryOriginal: false, resumeRequested: false, awaitingEvidence: true, handoffs: 0,
    prompt: 'old unconfirmed checkpoint must not be sent',
    options: { cwd: projects.codex, model: settings.LINGNET_CODEX_MODEL, permission_mode: 'danger-full-access' },
  }
  const pendingTarget = { ai: 'codex', id: 'hosted-native-pending' } as const
  const aclCandidate = await takeoverCandidate(root, imported, projects.codex, checkpoint, binding,
    { target: pendingTarget, nextCwd: projects.claude })
  const nativeCandidate = join(root, 'hosted-native')
  await execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-hosted-takeover',
    aclCandidate, nativeCandidate, '--source-stopped'], { windowsHide: true })
  const hostedSettings = { ...settings, LINGNET_CODEX_DISCOVER: '0', LINGNET_CLAUDE_DISCOVER: '0',
    LINGNET_QUOTA_URL: '', LINGNET_LEGACY_HOSTED_PERMISSION_MODES: '{"codex":["danger-full-access"]}' }
  let hostApi = await startServer(hostedSettings, { dir: nativeCandidate, binding })
  const headers = { Authorization: 'Bearer smoke-hosted-takeover', Origin: base }
  const sendHosted = (id: string, marker: string, extra = '', image?: File) => {
    const body = new FormData()
    body.set('payload', JSON.stringify({ id, owner: 'test-owner', target: { session: imported },
      text: 'lingnet smoke prompt ' + marker + extra }))
    if (image) body.append('files', image)
    return fetch(hostApi + '/submissions', { method: 'POST', headers, body })
  }
  const readHosted = async (id = String(imported.id)) => {
    const response = await fetch(hostApi + '/sessions/codex/' + id, { headers })
    assert.equal(response.status, 200)
    return response.json() as Promise<Conversation>
  }
  assert.equal((await sendHosted('old-request', 'hosted-native-replay')).status, 409)
  assert.equal((await sendHosted('hosted-first', 'hosted-native-takeover')).status, 200)
  const fresh = await waitFor(readHosted, view => !view.queue.length && view.messages.at(-1)?.text === 'Codex mock reply')
  assert.equal(fresh.session.id, imported.id)
  const hostedInput = received.codex!.find(request => request.includes('hosted-native-takeover'))
  assert.ok(hostedInput)
  assert.ok(hostedInput.includes('已核对先前进度'))
  assert.ok(!hostedInput.includes('old unconfirmed checkpoint must not be sent'))
  assert.equal(recordedCodexPolicy('hosted-native-takeover')?.sandbox_policy?.type, 'danger-full-access')
  const historyAfterTakeover = codexHistory()
  await stop()
  hostApi = await startServer(hostedSettings, { dir: nativeCandidate, binding })
  const acceptedFile = { name: 'accepted-report.txt', type: 'text/plain', bytes: Buffer.from('accepted native document') }
  const acceptedPath = join(projects.codex, acceptedFile.name)
  writeFileSync(acceptedPath, acceptedFile.bytes)
  const acceptedExtra = `\n\n附件（已保存在本机）：\n- ${acceptedPath}（${acceptedFile.name}，${acceptedFile.bytes.length} 字节）`
  assert.equal((await sendHosted('hosted-next', 'hosted-native-restart', acceptedExtra, pngFile)).status, 200)
  const resumed = await waitFor(readHosted, view => !view.queue.length && view.messages.length === fresh.messages.length + 2)
  assert.equal(resumed.messages.at(-1)?.text, 'Codex mock reply')
  assert.deepEqual(codexHistory(), historyAfterTakeover)
  assert.equal(recordedCodexPolicy('hosted-native-restart')?.sandbox_policy?.type, 'danger-full-access')
  console.log('codex: hosted takeover executes a new request with mapped permissions and resumes after restart')

  const readPending = () => readHosted(pendingTarget.id)
  const updatePending = (path: string, method: string, body: object) => fetch(
    hostApi + '/sessions/codex/' + pendingTarget.id + '/queue/' + path,
    { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const restorePending = async (item: Conversation['queue'][number]) => {
    assert.deepEqual(item.deliveryEvidence?.decisions, ['restore-queue', 'discard'])
    const response = await updatePending(item.id + '/reconcile', 'POST',
      { confirmed: true, decision: 'restore-queue', revision: item.deliveryEvidence?.revision })
    assert.equal(response.status, 200, await response.text())
  }
  const prior = await readPending()
  assert.equal(prior.session.model, 'gpt-5.5')
  assert.deepEqual(prior.queue[0]?.control, { kind: 'model', model: null, effort: null,
    runtime: { supplier: 'backup', cwd: projects.claude, permissionMode: 'danger-full-access' } })
  await restorePending(prior.queue[0]!)
  assert.equal((await readPending()).queuePaused, true)
  assert.equal((await updatePending('paused', 'PUT', { paused: false })).status, 200)
  const changed = await waitFor(readPending, view => view.queue.length === 1)
  assert.equal(changed.session.model, undefined)
  assert.equal(changed.session.effort, undefined)
  assert.equal(changed.session.supplier, 'backup')
  assert.equal(changed.session.cwd, projects.claude)
  assert.equal(changed.session.legacyPermissionMode, 'danger-full-access')
  const original = changed.queue[0]!
  await restorePending(original)
  await stop()
  hostApi = await startServer(hostedSettings, { dir: nativeCandidate, binding })
  const stagedPending = await readPending()
  assert.equal(stagedPending.queuePaused, true)
  assert.equal(stagedPending.queue[0]?.state, 'pending')
  assert.equal(received.codex!.some(request => request.includes('hosted-pending-restore')), false)
  assert.equal((await updatePending('paused', 'PUT', { paused: false })).status, 200)
  const restoredPending = await waitFor(readPending, view => !view.queue.length && view.messages.at(-1)?.text === 'Codex mock reply')
  assert.equal(restoredPending.messages[0]?.id, original.id)
  assert.equal(restoredPending.messages[0]?.attachments?.[0]?.name, 'hosted-pending-proof.txt')
  const pendingInputs = received.codex!.filter(request => request.includes('hosted-pending-restore'))
  assert.equal(pendingInputs.length, 1)
  assert.ok(pendingInputs[0]!.includes('hosted-pending-proof.txt'))
  assert.ok(codexRoutes.some(row => row.path.startsWith('/backup/') && row.input.includes('hosted-pending-restore')))
  const restoredPolicy = recordedCodexPolicy('hosted-pending-restore', backupHome)
  assert.equal(restoredPolicy?.model, settings.LINGNET_CODEX_SUPPLIER_BACKUP_MODEL)
  assert.equal(restoredPolicy?.sandbox_policy?.type, 'danger-full-access')
  assert.equal(restoredPolicy?.cwd, projects.claude)
  console.log('codex: restored runtime control uses the mapped supplier, directory and permissions')

  await stop()
  const taken = new Repository(join(nativeCandidate, 'native.sqlite'), false, true, false, true, binding)
  let nativeId: string | undefined
  try { nativeId = taken.nativeThread(imported)?.nativeId } finally { taken.close() }
  assert.ok(nativeId)
  const completedTarget = { ai: 'codex', id: nativeId } as const
  const completedCandidate = join(root, 'hosted-final')
  const imagePath = await readLegacyCodexThreads(nativeCandidate, completedCandidate, hostedSettings, async read => {
    const thread = await read(nativeId!)
    const turns = thread.turns as { items: { type: string; content?: { type: string; path?: string }[] }[] }[]
    return turns.at(-1)?.items.find(item => item.type === 'userMessage')?.content?.find(block => block.type === 'localImage')?.path
  })
  assert.ok(imagePath)
  const restoredImage = { name: pngFile.name, type: 'image/png', bytes: png }
  const completedCheckpoint: LegacyCheckpoint = { ...checkpoint, runId: 'hosted-smoke-recorded-final',
    nativeId, pendingHandoff: false, startedAt: Date.now() - 120_000, prompt: 'lingnet smoke prompt hosted-native-restart' }
  const completedAcl = await takeoverCandidate(root, completedTarget, projects.codex, completedCheckpoint, binding, undefined,
    { files: [acceptedFile, restoredImage], nativeText: completedCheckpoint.prompt + acceptedExtra,
      images: [{ index: 1, path: imagePath, mime: restoredImage.type }] })
  const selected = join(root, 'hosted-final-selection.json')
  writeFileSync(selected, JSON.stringify([completedTarget]))
  const stageResult = await execute(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-hosted-takeover',
    completedAcl, completedCandidate, '--source-stopped', '--native-checkpoints', selected],
  { windowsHide: true, env: { ...process.env, ...hostedSettings } })
  assert.equal(JSON.parse(stageResult.stdout).checkpoints, 1)
  hostApi = await startServer(hostedSettings, { dir: completedCandidate, binding })
  const recorded = await readHosted(nativeId)
  assert.equal(recorded.queuePaused, true)
  const finalItem = recorded.queue[0]!
  assert.deepEqual(finalItem.deliveryEvidence?.decisions, ['save-final', 'discard'])
  const inferenceBeforeSettlement = codexInferenceRequests
  const saved = await fetch(hostApi + '/sessions/codex/' + nativeId + '/queue/' + finalItem.id + '/reconcile', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'save-final', confirmed: true, revision: finalItem.deliveryEvidence?.revision }),
  })
  assert.equal(saved.status, 200, await saved.text())
  const completed = await readHosted(nativeId)
  assert.deepEqual(completed.messages.map(message => message.text), [completedCheckpoint.prompt, 'Codex mock reply'])
  for (const [index, original] of [acceptedFile, restoredImage].entries()) {
    const restored = completed.messages[0]?.attachments?.[index]
    assert.equal(restored?.name, original.name)
    const downloaded = await fetch(hostApi + '/attachments/' + restored!.id, { headers })
    assert.equal(downloaded.status, 200)
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), original.bytes)
  }
  assert.equal(completed.queue.length, 0)
  assert.equal(codexInferenceRequests, inferenceBeforeSettlement)
  console.log('codex: recovered completed document and image input without a second inference request')
} finally {
  await stop()
  remote.closeAllConnections()
  await new Promise<void>(resolve => remote.close(() => resolve()))
  artifacts.remove()
  scratch?.remove()
}
