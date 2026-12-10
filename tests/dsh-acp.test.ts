import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { LegacyCheckpoint } from '../src/domain.ts'
import { NativeRunner, type RunInput } from '../server/harness.ts'
import { historicalDshAttachments, proveHostedThreads, verifyHostedThread } from '../server/legacy-hosted-threads.ts'
import { stageLegacyNativeRollback, stageLegacyWebNativeRollback } from '../server/legacy-native-rollback.ts'
import { attemptPrompt, initialAttempt } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { rollbackImageFile, rollbackPdfFile, rollbackTextFile, rollbackWireFiles, stoppedNativeTurnBackup, takeoverCandidate, verifyOldNativeReport } from './native-candidate-fixture.ts'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'

const fixture = resolve('tests/dsh-acp-fixture.mjs')
const realDsh = process.env.LINGNET_SMOKE_DSH
const root = () => mkdtempSync(join(realpathSync(tmpdir()), 'lingnet-dsh-'))
const rollbackImagePrompt = 'DSH new thread after handoff'
const legacyImagePrompt = 'DSH v1 reopens the restored image'
const webAttachmentPrompt = 'DSH web attachments before rollback'
const opaqueFile = { name: '附件.bin', type: 'application/octet-stream', bytes: Buffer.from([0, 1, 255, 42]) }
const webFiles = [rollbackImageFile, rollbackPdfFile, opaqueFile,
  { name: '长文本.txt', type: 'text/plain', bytes: Buffer.alloc(128 * 1024 + 1, 65) }]

function clean(path: string) {
  assert.equal(dirname(realpathSync(path)), realpathSync(tmpdir()))
  assert.equal(lstatSync(path).isSymbolicLink(), false)
  rmSync(path, { recursive: true, maxRetries: 3 })
}

function settings(path: string, mode = '', executable = fixture, provider?: string) {
  const model = provider ? 'deepseek-v4-flash' : 'fixture-dsh'
  return {
    LINGNET_DSH_EXECUTABLE: executable, LINGNET_DSH_HOME: join(path, 'dsh'), LINGNET_WORKDIR: path,
    LINGNET_DSH_MODEL: model, LINGNET_DSH_ENV_DSH_FIXTURE_CASE: mode,
    LINGNET_DSH_ENV_DSH_PERMISSION_MODE: 'danger-full-access',
    ...(provider ? { LINGNET_DSH_ENV_DEEPSEEK_API_KEY: 'dsh-loopback-test-key',
      LINGNET_DSH_ENV_DEEPSEEK_BASE_URL: provider, LINGNET_DSH_ENV_DEEPSEEK_SEARCH_BASE_URL: provider } : {}),
  }
}

function runner(path: string, mode = '') {
  return new NativeRunner(path, settings(path, mode))
}

function input(extra: Partial<RunInput> = {}): RunInput {
  return { ai: 'dsh', prompt: 'fixture prompt', signal: new AbortController().signal,
    idleTimeoutMs: 3000, delta() {}, ...extra }
}

test('DSH awaits one-shot workspace file approval and declines ineligible escalation', async () => {
  const path = root()
  try {
    for (const mode of ['approval', 'approval-outside', 'approval-full', 'approval-forever']) {
      const config = new NativeRunner(path, { ...settings(path, mode), LINGNET_DSH_APPROVALS: '1' })
      // Keep enough time for a Windows CLI cold start while still exceeding the idle deadline during approval.
      const idleTimeoutMs = 2_500
      let requested = false
      await config.run(input({ idleTimeoutMs, async approve(request) {
        requested = true
        assert.equal(request.tool, 'write')
        assert.equal(JSON.parse(request.input).file_path, 'inside.txt')
        await delay(idleTimeoutMs + 200)
        return true
      } }))
      assert.equal(requested, mode === 'approval')
    }
    const config = new NativeRunner(path, { ...settings(path, 'approval-cancel'), LINGNET_DSH_APPROVALS: '1' })
    const stop = new AbortController()
    let cancelled = false
    await assert.rejects(() => config.run(input({ signal: stop.signal, approve(_request, signal) {
      queueMicrotask(() => stop.abort(new Error('fixture stop')))
      return new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(false) }, { once: true }))
    } })), /fixture stop/)
    assert.equal(cancelled, true)
  } finally { clean(path) }
})

test('ACP checkpoints, groups model options, streams attachments and declines permissions', async () => {
  const path = root()
  try {
    const config = runner(path)
    assert.equal(config.available('dsh'), true)
    assert.deepEqual(config.models('dsh'), { models: ['fixture-dsh'], defaultModel: 'fixture-dsh' })
    const checkpoints: [string, boolean][] = []
    const delta: string[] = []
    const closed: string[] = []
    const activity: string[] = []
    const contexts: unknown[] = []
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
    const files = [{ name: 'notes.txt', bytes: Buffer.from('attachment evidence') }, { name: 'image.png', bytes: png }, rollbackPdfFile]
    const first = await config.run(input({ prompt: 'with files', files,
      checkpoint: (id, accepted) => checkpoints.push([id, accepted]), delta: text => delta.push(text),
      activity: rows => activity.push(rows[0]!.status), final: answer => closed.push(answer.text),
      contextUsage: usage => contexts.push(usage),
    }))
    const context = { used: 17, size: 100 }
    assert.deepEqual(first, { text: 'DSH 回复', model: 'fixture-dsh', nativeId: 'dsh-fixture-thread', usage: { context } })
    assert.deepEqual(contexts, [context])
    assert.deepEqual(checkpoints, [['dsh-fixture-thread', false], ['dsh-fixture-thread', true]])
    assert.deepEqual(delta, ['DSH 回复'])
    assert.deepEqual(closed, delta)
    assert.deepEqual(activity, ['running', 'completed'])
    assert.deepEqual(await runner(path, 'no-images').run(input({ prompt: 'with files', files })), first)
    assert.deepEqual(await runner(path, 'route-no-images').run(input({ prompt: 'with files', files })), first)
    assert.deepEqual(await config.run(input({ nativeId: first.nativeId })), first)
    const isolated = new NativeRunner(path, settings(path, 'legacy-full'), { ai: 'dsh', mode: 'danger-full-access' })
    assert.equal((await isolated.run(input())).text, 'DSH 回复')
  } finally { clean(path) }
})

test('ACP distinguishes rejected, interrupted and accepted input across exit and cancel', async () => {
  const path = root()
  try {
    for (const [mode, expected, error] of [
      ['reject', [false], /model unavailable/],
      ['ambiguous', [false], /model unavailable/],
      ['mismatch', [false], /model unavailable/],
      ['quota', [false], /quota 暂不可用/],
      ['auth', [false], /authentication failed/],
      ['disconnect', [false, true], /stream disconnected/],
      ['disconnect-pipe', [false, true], /stream disconnected/],
    ] as const) {
      const checkpoints: boolean[] = []
      await assert.rejects(runner(path, mode).run(input({ checkpoint: (_id, accepted) => checkpoints.push(accepted) })), (failure: Error) => {
        assert.match(failure.message, error)
        assert.doesNotMatch(failure.message, /secret-fixture/)
        return true
      })
      assert.deepEqual(checkpoints, expected)
    }
    const stop = new AbortController()
    await assert.rejects(runner(path, 'hold').run(input({ signal: stop.signal,
      checkpoint: (_id, accepted) => { if (accepted) stop.abort(new Error('cancelled fixture')) } })), /cancelled fixture/)
  } finally { clean(path) }
})

test('ACP validates and confirms reasoning effort after selecting the model', async () => {
  const path = root()
  const env = { ...settings(path), LINGNET_DSH_EFFORTS: 'low,high,other' }
  try {
    const config = new NativeRunner(path, env)
    assert.deepEqual(config.models('dsh')?.efforts, ['low', 'high', 'other'])
    assert.equal((await config.run(input({ prompt: 'expect high', effort: 'high' }))).text, 'DSH 回复')
    await assert.rejects(config.run(input({ effort: 'other' })), /reasoning effort/)
    const mismatch = new NativeRunner(path, { ...env, LINGNET_DSH_ENV_DSH_FIXTURE_CASE: 'effort-mismatch' })
    await assert.rejects(mismatch.run(input({ effort: 'high' })), /reasoning effort/)
  } finally { clean(path) }
})

test('DSH discovery reads model-specific levels without prompting or advertising unconfigured models', async () => {
  const path = root()
  try {
    const env = { ...settings(path, 'discovery-only'), LINGNET_DSH_MODELS: 'fixture-fast,not-offered' }
    const config = new NativeRunner(path, env)
    const changes: string[] = []
    await config.discoverDshModels(AbortSignal.timeout(3000), () => changes.push('changed'))
    assert.deepEqual(changes, ['changed'])
    assert.deepEqual(config.models('dsh')?.modelEfforts, {
      'fixture-dsh': { efforts: ['low', 'high'], defaultEffort: 'low' },
      'fixture-fast': { efforts: ['medium'], defaultEffort: 'medium' },
    })
    const limited = new NativeRunner(path, { ...env, LINGNET_DSH_MODEL_EFFORTS: '{"fixture-dsh":["high"],"fixture-fast":[]}' })
    await limited.discoverDshModels(AbortSignal.timeout(3000))
    assert.deepEqual(limited.models('dsh')?.modelEfforts, { 'fixture-dsh': { efforts: ['high'] }, 'fixture-fast': { efforts: [] } })
  } finally { clean(path) }
})

test('ACP idle timeout releases a child that ignores cancellation and EOF', { timeout: 8500 }, async () => {
  const path = root()
  try {
    await assert.rejects(runner(path, 'stuck').run(input({ idleTimeoutMs: 1500 })), /harness 无输出超时/)
  } finally { clean(path) }
})

async function rehearseDshColdThread(path: string, env: ReturnType<typeof settings>, nativeId: string, observed: string[],
  readImages: string[]) {
  const source = join(env.LINGNET_DSH_HOME, 'sessions')
  const files = readdirSync(source, { recursive: true, withFileTypes: true }).filter(file =>
    file.isFile() && file.parentPath.endsWith(nativeId) && /session(?:\.v\d+)?\.jsonl\.zstd$/.test(file.name))
  assert.equal(files.length, 1)
  const log = join(files[0]!.parentPath, files[0]!.name)
  const mirror = join(path, 'stopped-mirror')
  const transcript = relative(env.LINGNET_DSH_HOME, log)
  const sealedLog = join(mirror, 'runner-home', '.dsh', transcript)
  mkdirSync(dirname(sealedLog), { recursive: true })
  copyFileSync(log, sealedLog)
  const home = join(path, 'dsh-cold-copy')
  const settings = { ...env, LINGNET_DSH_HOME: home, LINGNET_DSH_SUPPLIERS: '[]' }
  const candidate = new NativeRunner(path, settings)
  const target = { ai: 'dsh', id: nativeId } as const
  const proof = await proveHostedThreads(mirror, join(path, 'candidate'), 'dsh-test', 'a'.repeat(32),
    [{ target, supplier: null }], settings)
  assert.equal(proof.unverified, 0)
  const binding = proof.bindings[0]!
  assert.ok(binding.source)
  await verifyHostedThread(binding)
  await candidate.restoreHostedThread(binding, AbortSignal.timeout(8000))
  assert.deepEqual(readFileSync(join(home, transcript)), readFileSync(sealedLog))
  const continued = await candidate.run(input({ nativeId, prompt: 'DSH from a stopped mirror', idleTimeoutMs: 35_000 }))
  assert.equal(continued.nativeId, nativeId)
  assert.ok(observed.some(body => body.includes('DSH loopback alpha') && body.includes('DSH from a stopped mirror')))
  const returnedHome = join(path, 'returned-dsh')
  mkdirSync(returnedHome)
  const web = { ai: target.ai, id: 'original-dsh-web-address' }
  const successorPrompt = rollbackImagePrompt
  const sentFiles = [rollbackTextFile, rollbackImageFile]
  const successor = await candidate.run(input({ idleTimeoutMs: 35_000, files: sentFiles, prompt: attemptPrompt({
    ...initialAttempt(), phase: 'handoff', context: 'DSH from a stopped mirror\n' + continued.text,
  }, successorPrompt).prompt }))
  const imageDigest = createHash('sha256').update(rollbackImageFile.bytes).digest('hex')
  assert.ok(observed.some(body => body.includes(successorPrompt) && body.includes(imageDigest)))
  assert.deepEqual(readImages, [imageDigest])
  assert.ok(successor.nativeId && successor.nativeId !== nativeId)
  const backup = await stoppedNativeTurnBackup(path, web, 'DSH from a stopped mirror', continued, undefined,
    { prompt: successorPrompt, answer: successor, files: sentFiles })
  const returned = await stageLegacyNativeRollback(backup.archive, web, returnedHome, true, settings)
  assert.equal(returned.nativeId, successor.nativeId)
  assert.equal(returned.predecessors?.[0]?.nativeId, nativeId)
  if (process.env.LINGNET_TEST_LEGACY_PYTHON && process.env.LINGNET_TEST_LEGACY_ROOT) {
    const differentImage = { ...rollbackImageFile, bytes: Buffer.concat([rollbackImageFile.bytes, Buffer.from('other bytes')]) }
    await assert.rejects(verifyOldNativeReport(returned, { DSH_HOME: returnedHome }, 4, 'DSH from a stopped mirror', continued.text,
      { prompt: successorPrompt, answer: successor.text, files: [rollbackTextFile, differentImage] }),
    /native rollback lineage does not match completed turns/)
  }
  await verifyOldNativeReport(returned, { DSH_HOME: returnedHome }, 4, 'DSH from a stopped mirror', continued.text,
    { prompt: successorPrompt, answer: successor.text, files: sentFiles })
  const rollback = new NativeRunner(path, { ...settings, LINGNET_DSH_HOME: returnedHome })
  const prompt = 'DSH follow-up after rollback'
  assert.equal((await rollback.run(input({ nativeId: returned.nativeId, prompt, idleTimeoutMs: 35_000 }))).nativeId,
    successor.nativeId)
  assert.ok(observed.some(body => body.includes('DSH from a stopped mirror') && body.includes(successorPrompt) && body.includes(prompt)))
  assert.ok(observed.at(-1)?.includes(imageDigest))
  assert.ok(observed.some(body => body.includes(prompt) && body.includes(imageDigest)))
}

async function rehearseDshWebReturn(path: string, env: ReturnType<typeof settings>, config: NativeRunner) {
  const python = process.env.LINGNET_TEST_LEGACY_PYTHON
  const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
  if (!python || !legacy) return false
  const target = { ai: 'dsh', id: 'dsh-original-web-address' } as const
  const prompt = webAttachmentPrompt
  const dshReferenceDirectory = join(path, 'dsh-attachments', createHash('sha256').update('dsh/' + target.id).digest('hex'))
  const sent = await config.run(input({ prompt, files: webFiles, idleTimeoutMs: 35_000, dshReferenceDirectory }))
  assert.ok(sent.nativeId && sent.nativeId !== target.id)
  const opaqueDigest = createHash('sha256').update(opaqueFile.bytes).digest('hex')
  const work = join(path, 'dsh-web-return')
  const data = join(work, 'legacy')
  const home = join(work, 'runner')
  mkdirSync(data, { recursive: true })
  mkdirSync(home)
  const resumedPrompt = 'DSH resume after attachment relocation'
  const resumed = await config.run(input({ nativeId: sent.nativeId, prompt: resumedPrompt, idleTimeoutMs: 35_000,
    dshReferenceDirectory: join(work, 'dsh-attachments', dshReferenceDirectory.split(/[\\/]/).at(-1)!),
    dshReferences: {
      list: () => [{ attachment: 'opaque-file', directory: dshReferenceDirectory, filename: opaqueDigest + '.bin' }],
      read: id => id === 'opaque-file' ? opaqueFile.bytes : undefined,
      remember() {},
    },
  }))
  assert.equal(resumed.nativeId, sent.nativeId)
  const snapshot = await stoppedNativeTurnBackup(work, target, prompt, sent, undefined,
    { prompt: resumedPrompt, answer: resumed })
  const node = 'dsh-return-node'
  const time = Date.now()
  const originals = rollbackWireFiles(webFiles)
  const bundle = join(work, 'rollback.json')
  const profiles = join(work, 'profiles.json')
  const manifest = join(work, 'native-manifest.json')
  writeFileSync(join(data, 'node.json'), JSON.stringify({ node_id: node }))
  writeFileSync(profiles, JSON.stringify({ dsh: home }))
  writeFileSync(bundle, JSON.stringify({
    format: 'lingnet-web-session-rollback-v1', node, sourceWorkspaceSha256: snapshot.sha256, sessions: [{
      ...target, name: 'DSH 回切测试', folder: 'initial-web', base: null,
      completed: [{ id: 'dsh-attachment-turn', requestId: 'dsh-attachment-request', messages: [
        { id: 'dsh-attachment-user', role: 'user', text: prompt, createdAt: time, attachments: originals },
        { id: 'dsh-attachment-answer', role: 'assistant', text: sent.text, createdAt: time + 1 },
      ] }, { id: 'dsh-rebase-turn', requestId: 'dsh-rebase-request', messages: [
        { id: 'dsh-rebase-user', role: 'user', text: resumedPrompt, createdAt: time + 2 },
        { id: 'dsh-rebase-answer', role: 'assistant', text: resumed.text, createdAt: time + 3 },
      ] }],
      queue: [{ id: 'dsh-queued-image', requestId: 'dsh-queued-request', text: legacyImagePrompt, createdAt: time + 4,
        attachments: originals.map(file => ({ ...file, id: 'queued-' + file.id })) }],
    }],
  }))
  const staged = await stageLegacyWebNativeRollback(snapshot.archive, bundle, profiles, manifest, true, env)
  assert.partialDeepStrictEqual(staged, { sessions: 1, threads: 1 })
  const execution = promisify(execFile)
  const options = { cwd: legacy, windowsHide: true, timeout: 55_000,
    env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', DSH_HOME: home, DSH_PERMISSION_MODE: 'read-only',
      DEEPSEEK_API_KEY: env.LINGNET_DSH_ENV_DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL: env.LINGNET_DSH_ENV_DEEPSEEK_BASE_URL,
      DEEPSEEK_SEARCH_BASE_URL: env.LINGNET_DSH_ENV_DEEPSEEK_SEARCH_BASE_URL } }
  await execution(python, ['-B', '-c', 'import sys; from pathlib import Path; from lingnet.store import Store; Store(Path(sys.argv[1]) / "lingnet.db")',
    data], options)
  await execution(python, ['-B', '-m', 'lingnet.web_session_rollback', '--data-dir', data,
    '--target-stopped', '--native-manifest', manifest, bundle], options)
  const restored = JSON.parse((await execution(python, ['-B', join(import.meta.dirname, 'legacy-web-native-return.py'),
    data, target.id, sent.nativeId, env.LINGNET_DSH_EXECUTABLE, target.ai], options)).stdout)
  assert.deepEqual(restored, { resumed: sent.nativeId, webSession: target.id, delivered: true,
    history: ['dsh-attachment-user', 'dsh-attachment-answer', 'dsh-rebase-user', 'dsh-rebase-answer'],
    files: originals.map(({ name, sha256 }) => ({ name, sha256 })) })
  writeFileSync(join(dshReferenceDirectory, opaqueDigest + '.bin'), Buffer.alloc(opaqueFile.bytes.length))
  await assert.rejects(config.run(input({ prompt: 'must refuse corrupt attachment', files: [opaqueFile],
    idleTimeoutMs: 35_000, dshReferenceDirectory })), /DSH 附件副本与原件不一致/)
  return true
}

function seedEarlyDshWorkspace(path: string, target: { ai: 'dsh'; id: string }, cwd: string, prompt: string,
  outcome: Awaited<ReturnType<NativeRunner['run']>>) {
  mkdirSync(path)
  const db = new Repository(join(path, databaseName('native')), false, false, true)
  try {
    const folder = db.createFolder('旧 DSH 临时附件', 'dsh')
    db.submit('early-dsh-user', { draft: { ...target, folder: folder.id, parent: null } }, prompt,
      [opaqueFile, { ...opaqueFile, bytes: Buffer.from('different original of the same name') }], undefined,
      { defaultCwd: cwd, requested: outcome.model, allowed: [outcome.model] })
    db.claim()
    db.settle(target, 'early-dsh-user', outcome)
  } finally { db.close() }
}

test('installed DSH ACP resumes saved sessions, replays sealed takeover and switches a quota-blocked combination', { skip: !realDsh, timeout: 180_000 }, async () => {
  const path = root()
  const observed: string[] = []
  const observedRoutes: string[] = []
  const readImages: string[] = []
  const webFileDigests: string[][] = []
  const fake = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = Buffer.concat(chunks).toString('utf8')
    const route = request.url === '/chat/completions' ? 'default' : request.url === '/backup/chat/completions' ? 'backup' : undefined
    const key = route === 'backup' ? 'dsh-loopback-backup-key' : 'dsh-loopback-test-key'
    if (!route || request.headers.authorization !== 'Bearer ' + key) {
      response.writeHead(401, { 'Content-Type': 'application/json' }).end('{}')
      return
    }
    if (!readImages.length && payload.includes(rollbackImagePrompt) && payload.includes('lingnet-dsh-files-')) {
      const message = JSON.parse(payload).messages.find((entry: { content: unknown }) =>
        JSON.stringify(entry.content ?? '').includes('lingnet-dsh-files-'))
      const content = message?.content
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : ''
      const quoted = /图片附件 .+ 的本机文件（sha256 [a-f0-9]{64}）：\n("[^\r\n]+")/.exec(text)?.[1]
      if (quoted) readImages.push(createHash('sha256').update(readFileSync(JSON.parse(quoted))).digest('hex'))
    }
    if ((!webFileDigests.length && payload.includes(webAttachmentPrompt)) || payload.includes(legacyImagePrompt)) {
      const legacyDispatch = payload.includes(legacyImagePrompt)
      const marker = legacyDispatch ? legacyImagePrompt : webAttachmentPrompt
      const text = JSON.parse(payload).messages.filter((entry: { role: string }) => entry.role === 'user')
        .map(({ content }: { content: string | { text?: string }[] }) =>
          typeof content === 'string' ? content : content.map(part => part.text ?? '').join(''))
        .findLast((content: string) => content.includes(marker)) as string | undefined
      const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
      if (legacyDispatch) {
        webFileDigests.push([...(text ?? '').matchAll(/^- (.+)（[^，\r\n]+，\d+ 字节）$/gm)].map(match => hash(match[1]!)))
      } else {
        webFileDigests.push([...(text ?? '').matchAll(/的本机文件（sha256 [a-f0-9]{64}）：\n("[^\r\n]+")/g)]
          .map(match => hash(JSON.parse(match[1]!))))
      }
    }
    observed.push(payload)
    observedRoutes.push(route)
    if (route === 'default' && payload.includes('dsh-combination-quota')) {
      response.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'Provider credit balance is insufficient' },
      }))
      return
    }
    const frame = { id: 'dsh-fixture-answer', object: 'chat.completion.chunk', model: 'deepseek-v4-flash', created: 1 }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: '本地模型回复' }, finish_reason: null }] }) + '\n\n')
    response.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n')
    response.end('data: [DONE]\n\n')
  })
  fake.listen(0, '127.0.0.1')
  await once(fake, 'listening')
  try {
    const address = fake.address()
    assert.ok(address && typeof address !== 'string')
    const base = 'http://127.0.0.1:' + address.port
    const projects = join(path, 'projects')
    const project = join(projects, 'dsh-project')
    mkdirSync(project, { recursive: true })
    await promisify(execFile)('git', ['init', '--quiet', '--template='], { cwd: project, windowsHide: true })
    const env = { ...settings(path, '', realDsh, base), LINGNET_DSH_EFFORTS: 'max',
      LINGNET_WORKDIRS: '[]', LINGNET_WORKDIR_ROOTS: JSON.stringify([projects]), LINGNET_PROJECT_ROOTS: JSON.stringify([projects]),
      LINGNET_DSH_SUPPLIERS: '[{"id":"backup","label":"Loopback backup"}]',
      LINGNET_DSH_SUPPLIER_BACKUP_HOME: join(path, 'dsh-backup'), LINGNET_DSH_SUPPLIER_BACKUP_MODEL: 'deepseek-v4-flash',
      LINGNET_DSH_SUPPLIER_BACKUP_ENV_DEEPSEEK_API_KEY: 'dsh-loopback-backup-key',
      LINGNET_DSH_SUPPLIER_BACKUP_ENV_DEEPSEEK_BASE_URL: base + '/backup',
      LINGNET_DSH_SUPPLIER_BACKUP_ENV_DEEPSEEK_SEARCH_BASE_URL: base + '/backup' }
    const config = new NativeRunner(path, env)
    // Exercise the runner's production discovery deadline on a cold CLI.
    await config.discoverDshModels(new AbortController().signal)
    assert.equal(observed.length, 0)
    assert.deepEqual(config.models('dsh')?.modelEfforts?.['deepseek-v4-flash']?.efforts, ['max'])
    const first = await config.run(input({ prompt: 'DSH loopback alpha', effort: 'max', idleTimeoutMs: 35_000 }))
    assert.equal(first.text, '本地模型回复')
    assert.ok(first.nativeId)
    assert.equal(first.usage?.input, undefined)
    assert.equal(JSON.parse(observed[0]!).reasoning_effort, 'max')
    const second = await config.run(input({ prompt: 'DSH loopback beta', nativeId: first.nativeId, idleTimeoutMs: 35_000 }))
    assert.equal(second.nativeId, first.nativeId)
    assert.equal(second.text, first.text)
    assert.ok(observed.some(payload => payload.includes('DSH loopback alpha') && payload.includes('DSH loopback beta')))
    await rehearseDshColdThread(path, env, first.nativeId, observed, readImages)
    if (await rehearseDshWebReturn(path, env, config)) {
      const restored = observed.find(body => body.includes(legacyImagePrompt))
      assert.ok(restored?.includes(webAttachmentPrompt))
      const expected = rollbackWireFiles(webFiles).map(file => file.sha256)
      assert.deepEqual(webFileDigests, [expected, expected])
    }

    const target = { ai: 'dsh', id: first.nativeId } as const
    const checkpoint: LegacyCheckpoint = { runId: 'dsh-takeover', nativeId: first.nativeId, startedAt: Date.now(), status: 'failed',
      outboxId: 'old-submission', delivered: true, recoveryDelivered: false, pendingHandoff: false,
      retryOriginal: false, resumeRequested: false, awaitingEvidence: false, handoffs: 0,
      prompt: 'DSH loopback beta', options: { cwd: path, model: 'deepseek-v4-flash', effort: 'max' } }
    const candidate = await takeoverCandidate(path, target, path, checkpoint)
    const original = readFileSync(join(candidate, 'preview.sqlite'))
    const rehearsal = (directory: string, extra: NodeJS.ProcessEnv = {}) => promisify(execFile)(process.execPath, [
      'server/recovery-cli.ts', 'rehearse-legacy-native', directory, target.ai, target.id,
    ], { env: { ...process.env, ...env, LINGNET_LEGACY_NATIVE_PERMISSION: '', LINGNET_LEGACY_NATIVE_WORKDIR: '', ...extra },
      windowsHide: true, timeout: 60_000 })
    const resumed = JSON.parse((await rehearsal(candidate)).stdout)
    assert.equal(resumed.nativeId, first.nativeId)
    assert.equal(resumed.action, 'continue-thread')
    assert.equal(JSON.parse(observed.at(-1)!).reasoning_effort, 'max')
    const inputContaining = (text: string) => {
      const messages: { role: string; content: unknown }[] = JSON.parse(observed.at(-1)!).messages
      const content = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content))
        .find(message => message.includes(text))
      assert.ok(content, 'Expected user input in the local model request')
      return content
    }
    assert.doesNotMatch(inputContaining('继续完成原始请求'), /DSH loopback beta|takeover-attachment-marker/)
    await assert.rejects(rehearsal(candidate), /已记录该轮演练/)
    assert.deepEqual(readFileSync(join(candidate, 'preview.sqlite')), original)

    const handoff = await takeoverCandidate(path, target, path, { ...checkpoint, runId: 'dsh-handoff', pendingHandoff: true,
      prompt: 'DSH loopback handoff' })
    const replacement = JSON.parse((await rehearsal(handoff)).stdout)
    assert.equal(replacement.action, 'new-thread')
    assert.notEqual(replacement.nativeId, first.nativeId)
    const handoffInput = inputContaining('DSH loopback handoff')
    assert.match(handoffInput, /已核对先前进度/)
    assert.match(handoffInput, /takeover-attachment-marker/)
    const explicitCandidate = await takeoverCandidate(path, target, path, { ...checkpoint, runId: 'dsh-legacy-full',
      pendingHandoff: true, options: { ...checkpoint.options, permission_mode: 'danger-full-access' } })
    await assert.rejects(rehearsal(explicitCandidate), /运行权限未在隔离运行器中开放/)
    const permissionWorkdir = join(env.LINGNET_DSH_HOME, 'permission-workspace')
    mkdirSync(permissionWorkdir)
    const selected = JSON.parse((await rehearsal(explicitCandidate, {
      LINGNET_LEGACY_NATIVE_PERMISSION: 'danger-full-access',
      LINGNET_LEGACY_NATIVE_WORKDIR: permissionWorkdir,
    })).stdout)
    assert.equal(selected.permissionMode, 'danger-full-access')
    assert.equal(selected.action, 'new-thread')
    const [cwd] = await config.directories.projects()
    assert.equal(cwd, project)
    const backup = await config.run(input({ prompt: 'DSH backup alpha', supplier: 'backup', cwd, idleTimeoutMs: 35_000 }))
    assert.notEqual(backup.nativeId, first.nativeId)
    const continued = await config.run(input({ prompt: 'DSH backup beta', supplier: 'backup', cwd, nativeId: backup.nativeId, idleTimeoutMs: 35_000 }))
    assert.equal(continued.nativeId, backup.nativeId)
    assert.deepEqual(observedRoutes.slice(-2), ['backup', 'backup'])
    assert.match(inputContaining('DSH backup alpha'), /DSH backup alpha/)
    assert.ok(!observed.at(-1)!.includes('DSH loopback alpha'))

    const appEnv = { ...process.env, ...env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0',
      LINGNET_PORT: '0', LINGNET_DATA_DIR: join(path, 'app'), LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
      LINGNET_NODE_ID: '', LINGNET_NODE_TOKEN: '', LINGNET_NODE_NAME: '', LINGNET_COMBINATION_FILE: '',
      LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '', LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
      LINGNET_DSH_DISCOVER: '0', LINGNET_DSH_COMBINATION: '{"deepseek-v4-flash":["default","backup"]}',
      LINGNET_DSH_SUPPLIER_BACKUP_EFFORTS: 'max', LINGNET_IDLE_TIMEOUT_MS: '35000' }
    let app: ReturnType<typeof spawn> | undefined
    let closed: Promise<unknown> | undefined
    const start = async (workspace = appEnv.LINGNET_DATA_DIR) => {
      app = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...appEnv, LINGNET_DATA_DIR: workspace } })
      closed = once(app, 'close')
      return createClient((await listening(app)) + '/api')
    }
    const stop = async () => {
      if (!app) return
      if (app.exitCode === null && app.signalCode === null) app.kill()
      await closed
      app = undefined
    }
    const combination = { ai: 'dsh', id: 'dsh-combination-proof' } as const
    const settled = async (api: ReturnType<typeof createClient>, target: { ai: 'dsh'; id: string } = combination) => {
      for (let attempt = 0; attempt < 320; attempt++) {
        const view = await api.conversation(target)
        const blocked = view.queue.find(row => row.error && row.error !== '额度耗尽，正在切换组合供应')
        if (blocked) throw new Error(blocked.error)
        if (!view.queue.length) return view
        await delay(200)
      }
      throw new Error('DSH 组合供应未完成')
    }
    try {
      const early = { ai: 'dsh', id: 'initial-ephemeral-dsh' } as const
      const earlyPrompt = 'DSH original temporary attachment'
      const sent = await config.run(input({ prompt: earlyPrompt, files: [opaqueFile], cwd, idleTimeoutMs: 35_000 }))
      assert.ok(sent.nativeId)
      const content = JSON.parse(inputContaining(earlyPrompt)) as string | { text?: string }[]
      const temporaryInput = typeof content === 'string' ? content : content.map(part => part.text ?? '').join('')
      const oldPath = /的本机文件（sha256 [a-f0-9]{64}）：\n("[^\r\n]+")/.exec(temporaryInput)?.[1]
      assert.ok(oldPath)
      assert.throws(() => readFileSync(JSON.parse(oldPath)), { code: 'ENOENT' })
      const earlySource = join(path, 'early-dsh-source')
      const earlyArchive = join(path, 'early-dsh-archive')
      const earlyRestored = join(path, 'early-dsh-restored')
      const digest = createHash('sha256').update(opaqueFile.bytes).digest('hex')
      assert.deepEqual([...await historicalDshAttachments(realpathSync(env.LINGNET_DSH_HOME), sent.nativeId,
        new Set([opaqueFile.name]), AbortSignal.timeout(8000))], [
        { name: opaqueFile.name, directory: dirname(JSON.parse(oldPath)), digest, filename: digest + '.bin' },
      ])
      seedEarlyDshWorkspace(earlySource, early, cwd, earlyPrompt, sent)
      assert.equal((await backupWorkspace('native', earlySource, earlyArchive)).counts.dsh_attachment_references, 0)
      await restoreWorkspace(earlyArchive, earlyRestored)
      let earlyApi = await start(earlyRestored)
      const directory = join(earlyRestored, 'dsh-attachments', createHash('sha256').update('dsh/' + early.id).digest('hex'))
      for (const id of ['early-dsh-resume', 'early-dsh-resume-after-restart']) {
        await earlyApi.send({ id, target: { session: early }, text: id, files: [] })
        await settled(earlyApi, early)
        assert.match(inputContaining(id), /旧临时附件按消息标注的 SHA-256 查找/)
        assert.ok(observed.at(-1)?.includes(earlyPrompt))
        assert.deepEqual(readdirSync(directory), [digest + '.bin'])
        assert.deepEqual(readFileSync(join(directory, digest + '.bin')), opaqueFile.bytes)
        assert.throws(() => readFileSync(JSON.parse(oldPath)), { code: 'ENOENT' })
        await stop()
        if (id === 'early-dsh-resume') {
          renameSync(directory, join(path, 'early-dsh-retired-cache'))
          earlyApi = await start(earlyRestored)
        }
      }

      let api = await start()
      const folder = await api.createFolder('组合供应 DSH', 'dsh')
      const begin = observed.length
      await api.send({ id: 'dsh-combination-quota', target: { draft: { ...combination, folder: folder.id, parent: null } },
        text: 'dsh-combination-quota', supplier: '@combination', model: 'deepseek-v4-flash', cwd,
        effort: 'max', files: [new File(['dsh-combination-attachment'], 'proof.txt', { type: 'text/plain' }),
          new File([opaqueFile.bytes], opaqueFile.name, { type: opaqueFile.type })] })
      const recovered = await settled(api)
      assert.equal(recovered.activeCombinationSupplier, 'backup')
      assert.equal(recovered.messages.filter(message => message.id === 'dsh-combination-quota').length, 1)
      assert.deepEqual([...new Set(observedRoutes.slice(begin))], ['default', 'backup'])
      assert.match(inputContaining('dsh-combination-quota'), /dsh-combination-quota/)
      assert.ok(observed.at(-1)?.includes('dsh-combination-attachment'))
      const opaqueDigest = createHash('sha256').update(opaqueFile.bytes).digest('hex')
      assert.ok(inputContaining('dsh-combination-quota').includes(opaqueDigest))
      assert.equal(JSON.parse(observed.at(-1)!).reasoning_effort, 'max')
      await stop()
      renameSync(join(appEnv.LINGNET_DATA_DIR, 'dsh-attachments'), join(path, 'dsh-attachments-before-restart'))
      api = await start()
      const resume = observed.length
      await api.send({ id: 'dsh-combination-resume', target: { session: combination },
        text: 'dsh-combination-resume', effort: 'max', files: [] })
      await settled(api)
      assert.deepEqual(observedRoutes.slice(resume), ['backup'])
      assert.match(observed.at(-1)!, /dsh-combination-quota/)
      assert.doesNotMatch(inputContaining('dsh-combination-resume'), /接替同一用户会话/)
      const messages = JSON.parse(observed.at(-1)!).messages as { content: string | { text?: string }[] }[]
      const transcript = messages.map(({ content }) => typeof content === 'string' ? content :
        (content ?? []).map(part => part.text ?? '').join('')).join('\n')
      const pathInHistory = /文件附件 "附件\.bin" 的本机文件（sha256 [a-f0-9]{64}）：\n("[^\r\n]+")/.exec(transcript)?.[1]
      assert.ok(pathInHistory)
      assert.deepEqual(readFileSync(JSON.parse(pathInHistory)), opaqueFile.bytes)
      await stop()
      const archived = join(path, 'dsh-workspace-backup')
      const relocated = join(path, 'dsh-workspace-restored')
      const priorWorkspace = join(appEnv.LINGNET_DATA_DIR, databaseName('native'))
      const beforeIndex = new DatabaseSync(priorWorkspace)
      try { beforeIndex.exec('DROP TABLE dsh_attachment_references') } finally { beforeIndex.close() }
      const cached = dirname(JSON.parse(pathInHistory))
      writeFileSync(join(cached, opaqueDigest + '.dat'), Buffer.alloc(opaqueFile.bytes.length))
      const unowned = Buffer.from('unowned sidecar')
      writeFileSync(join(cached, createHash('sha256').update(unowned).digest('hex') + '.bin'), unowned)
      const snapshot = await backupWorkspace('native', appEnv.LINGNET_DATA_DIR, archived)
      assert.equal(snapshot.counts.dsh_attachment_references, 1)
      const source = new DatabaseSync(priorWorkspace, { readOnly: true })
      try {
        assert.equal(source.prepare("SELECT 1 FROM sqlite_schema WHERE name='dsh_attachment_references'").get(), undefined)
      } finally { source.close() }
      await restoreWorkspace(archived, relocated)
      renameSync(join(appEnv.LINGNET_DATA_DIR, 'dsh-attachments'), join(path, 'retired-dsh-attachments'))
      assert.throws(() => readFileSync(JSON.parse(pathInHistory)), { code: 'ENOENT' })
      api = await start(relocated)
      await api.send({ id: 'dsh-relocated-resume', target: { session: combination }, text: 'dsh-relocated-resume',
        effort: 'max', files: [] })
      await settled(api)
      const continued = JSON.parse(inputContaining('dsh-relocated-resume'))
      const instruction = typeof continued === 'string' ? continued :
        continued.map((part: { text?: string }) => part.text ?? '').join('')
      const newDirectory = /【灵网附件目录已迁移，读取时沿用历史路径末尾含摘要的文件名】\n("[^\r\n]+")/.exec(instruction)?.[1]
      assert.ok(newDirectory)
      assert.equal(JSON.parse(newDirectory), join(relocated, 'dsh-attachments',
        createHash('sha256').update('dsh/' + combination.id).digest('hex')))
      assert.deepEqual(readFileSync(join(JSON.parse(newDirectory), opaqueDigest + '.bin')), opaqueFile.bytes)
      assert.match(observed.at(-1)!, /dsh-combination-quota/)
    } finally { await stop() }
    for (const payload of observed) assert.equal(JSON.parse(payload).model, 'deepseek-v4-flash')
  } finally {
    fake.closeAllConnections()
    await new Promise<void>(resolve => fake.close(() => resolve()))
    clean(path)
  }
})
