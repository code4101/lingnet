import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { NativeRunner } from '../server/harness.ts'
import { stageLegacyCombinations } from '../server/legacy-combination.ts'
import { Repository } from '../server/repository.ts'
import { databaseName } from '../server/storage-snapshot.ts'
import { combinationSupplier } from '../server/runtime-model.ts'
import { RuntimeQuota } from '../server/runtime-quota.ts'
import { fixtureToken, listening } from './peer-fixture.ts'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const run = promisify(execFile)

test('combination staging refuses a changed effective order and leaves no candidate', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-combination-drift-'))
  let reads = 0
  const methods: string[] = []
  const model = 'gpt-fixture'
  const source = createServer((request, response) => {
    methods.push(request.method ?? '')
    const url = new URL(request.url ?? '', 'http://127.0.0.1')
    let data: unknown
    if (url.pathname.endsWith('/combos/profile')) data = {
      current_digest: '0'.repeat(64), profile: { format: 'lingnet.ai-profile', schema_version: 1, supply_order: ['one', 'two'],
        settings: { routes: { [model]: { cells: { codex: ['one', 'two'] } } } } },
    }
    else if (url.pathname.endsWith('/channels')) data = { default_model: model,
      channels: [{ resource: '', combination: true, families: [{ models: [model] }] }] }
    else if (url.pathname.endsWith('/combination')) {
      if (!url.searchParams.get('model')) data = { model }
      else data = { model, candidates: (++reads === 1 ? ['one', 'two'] : ['two', 'one'])
        .map(resource => ({ resource, compatible: true })) }
    }
    response.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(data ?? {}))
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  try {
    const address = source.address()
    assert.ok(address && typeof address !== 'string')
    const input = join(scratch.path, 'mapping.json')
    const output = join(scratch.path, 'candidate.json')
    writeFileSync(input, '{"codex":{"one":"default","two":"backup"}}')
    await assert.rejects(stageLegacyCombinations('http://127.0.0.1:' + address.port, 'fixture', input, output, {
      LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
      LINGNET_CODEX_HOME: join(scratch.path, 'primary'), LINGNET_CODEX_MODEL: model,
      LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用"}]',
      LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(scratch.path, 'backup'), LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: model,
    }), /有效候选在读取期间变化/)
    assert.equal(reads, 2)
    assert.ok(methods.every(method => method === 'GET'))
    assert.equal(existsSync(output), false)
  } finally {
    await new Promise<void>(resolve => source.close(() => resolve()))
  }
})

test('legacy combination staging uses effective routes and preserves the old default model', { skip: !python || !legacy, timeout: 55_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-combination-migration-'))
  const key = 'lna_isolated-combination-migration-fixture'
  const headers = { Authorization: 'Bearer ' + key }
  const child = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve-combinations'], { windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1',
      LINGNET_FIXTURE_TOKEN: fixtureToken, LINGNET_FIXTURE_ADMIN_TOKEN: key } })
  const exited = once(child, 'close')
  try {
    const origin = await listening(child)
    const quotaUrl = origin + '/api/lingnet/admin/combos/channels/{resource}/quota'
    const quotas = '{"codex":{"default":"legacy-quota-a","backup":"legacy-quota-b","missing":"unknown"}}'
    const signal = new AbortController().signal
    const quota = new RuntimeQuota(quotaUrl, key, quotas)
    await quota.refresh('codex', [null, 'backup', 'missing'], signal)
    assert.equal(quota.observation('codex', null)?.state, 'exhausted')
    assert.equal(quota.observation('codex', 'backup')?.state, 'available')
    assert.equal(quota.observation('codex', 'missing')?.state, 'unknown')
    const rejected = new RuntimeQuota(quotaUrl, 'wrong-fixture-token', quotas)
    await rejected.refresh('codex', ['backup'], signal)
    assert.equal(rejected.observation('codex', 'backup')?.state, 'unknown')
    const profile = async () => fetch(origin + '/api/lingnet/admin/combos/profile', { headers })
      .then(async response => { assert.equal(response.status, 200); return response.json() })
    const before = await profile()
    const mapped = join(scratch.path, 'mapping.json')
    const output = join(scratch.path, 'candidate.json')
    const env = { ...process.env, LINGNET_LEGACY_URL: origin, LINGNET_LEGACY_TOKEN: key,
      LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
      LINGNET_CODEX_HOME: join(scratch.path, 'primary'), LINGNET_CODEX_MODEL: 'gpt-legacy-main',
      LINGNET_CODEX_MODELS: 'gpt-legacy-other,gpt-legacy-hidden',
      LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用"}]',
      LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(scratch.path, 'backup'),
      LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'gpt-legacy-main',
      LINGNET_CODEX_SUPPLIER_BACKUP_MODELS: 'gpt-legacy-other',
      LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
      LINGNET_CODEX_COMBINATION: '', LINGNET_COMBINATION_FILE: '',
    }
    const cli = async (operation: string, ...args: string[]) => JSON.parse((await run(process.execPath,
      ['server/recovery-cli.ts', operation, ...args], { timeout: 12000, windowsHide: true, env })).stdout)
    writeFileSync(mapped, '{"codex":{"legacy-a":"default"}}')
    await assert.rejects(cli('stage-legacy-combinations', mapped, output), /有生效的旧供应未映射/)
    assert.equal(existsSync(output), false)
    writeFileSync(mapped, '{"codex":{"legacy-a":"default","legacy-b":"backup"}}')
    const staged = await cli('stage-legacy-combinations', mapped, output)
    assert.deepEqual(staged, { sourceDigest: before.current_digest, models: { codex: 2 },
      unsupportedHarnesses: [], sharedCombosHarnesses: ['api', 'opencode'], emptyHarnesses: [], blockedModels: [] })
    assert.deepEqual(await cli('verify-legacy-combinations', output), staged)
    const original = readFileSync(output, 'utf8')
    await assert.rejects(cli('stage-legacy-combinations', mapped, output))
    assert.equal(readFileSync(output, 'utf8'), original)
    assert.equal(existsSync(env.LINGNET_CODEX_HOME), false)
    assert.equal(original.includes(key) || original.includes('fixture.invalid') || original.includes('legacy-disabled'), false)
    assert.deepEqual(await cli('verify-legacy-combinations', output, '--runtime'), staged)
    assert.equal(existsSync(join(scratch.path, 'workspace')), false)
    const runtime = new NativeRunner(scratch.path, { ...env, LINGNET_COMBINATION_FILE: output })
    assert.equal(runtime.models('codex', combinationSupplier)?.defaultModel, 'gpt-legacy-other')
    assert.deepEqual(runtime.models('codex', combinationSupplier)?.models, ['gpt-legacy-other', 'gpt-legacy-main'])
    assert.deepEqual(runtime.combinationChannels('codex', 'gpt-legacy-other'), [null, 'backup'])
    assert.deepEqual(runtime.combinationChannels('codex', 'gpt-legacy-main'), ['backup', null])
    const target = { ai: 'codex', id: '11111111-2222-3333-4444-555555555555' } as const
    const fixed = { ai: 'codex', id: '44444444-5555-6666-7777-888888888888' } as const
    const select = join(scratch.path, 'selection.json')
    const batch = join(scratch.path, 'history')
    writeFileSync(select, JSON.stringify([target, fixed]))
    const planned = await fetch(origin + '/api/lingnet/admin/outbox/codex/' + fixed.id + '/autoplan', {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: true, resource: 'legacy-a', model: 'gpt-legacy-main', effort: 'high' }),
    })
    assert.equal(planned.status, 200)
    const outbox = origin + '/api/lingnet/admin/outbox/codex/' + fixed.id
    const barrier = await fetch(outbox + '/controls', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'old-route-barrier', kind: 'pause', control: { resume_at: 0 } }),
    })
    assert.equal(barrier.status, 200, await barrier.clone().text())
    const paused = await fetch(outbox + '/paused', { method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ paused: true }),
    })
    assert.equal(paused.status, 200, await paused.clone().text())
    const changeSupplier = await fetch(outbox + '/controls', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'old-route-change', kind: 'model', control: { resource: 'legacy-a', model: 'gpt-legacy-main' } }),
    })
    assert.equal(changeSupplier.status, 200, await changeSupplier.clone().text())
    const prepared = await cli('stage-legacy-batch', select, batch, '--include-outbox', '--supplier-mapping', mapped, '--combinations', output)
    assert.equal(prepared.supplierSessions, 2)
    assert.equal(prepared.autoPlanSessions, 1)
    assert.equal((await cli('verify-legacy-history', batch)).supplierSessions, 2)
    const repo = new Repository(join(batch, databaseName('demo')), false, true)
    try {
      const session = repo.conversation(target).session
      assert.equal(session.supplier, combinationSupplier)
      assert.equal(session.model, 'gpt-legacy-main')
      assert.deepEqual(repo.legacySupplierSettings(target), { supplier: combinationSupplier, model: 'gpt-legacy-main',
        active: 'backup', pending: null })
      assert.equal(repo.combinationActive(target, 'gpt-legacy-main'), 'backup')
      assert.equal(repo.combinationPending(target, 'gpt-legacy-main'), null)
      assert.equal(repo.nativeThread(target), undefined)
      assert.equal(repo.conversation(fixed).session.supplier, 'backup')
      assert.equal(repo.conversation(fixed).session.model, 'gpt-legacy-other')
      assert.deepEqual(repo.legacySupplierSettings(fixed), { supplier: 'backup' })
      assert.deepEqual(repo.legacyControlSuppliers(fixed), { 'old-route-change': null })
      assert.deepEqual(repo.conversation(fixed).queue[1]?.control, { kind: 'model', model: 'gpt-legacy-main', runtime: { supplier: null } })
      assert.deepEqual(repo.legacyAutoQueuePlan(fixed), { model: 'gpt-legacy-main', effort: 'high', supplier: null })
      assert.equal(repo.conversation(fixed).queueAutoPlan, true)
    } finally { repo.close() }
    const damaged = join(scratch.path, 'damaged.json')
    writeFileSync(damaged, original.replace('gpt-legacy-other', 'gpt-legacy-main'))
    await assert.rejects(cli('verify-legacy-combinations', damaged), /校验值不符/)
    assert.deepEqual(await profile(), before)
    const enabled = ['gpt-legacy-other', 'gpt-legacy-main', 'gpt-legacy-hidden']
    const changed = await fetch(origin + '/api/lingnet/admin/combos/family-models/GPT', { method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ order: enabled, enabled }) })
    assert.equal(changed.status, 200)
    const stale = join(scratch.path, 'stale.json')
    await assert.rejects(cli('stage-legacy-combinations', mapped, stale), /尚未同步到当前启用模型/)
    assert.equal(existsSync(stale), false)
  } finally {
    child.stdin.end()
    const watchdog = setTimeout(() => child.kill(), 4000).unref()
    try { await exited } finally { clearTimeout(watchdog) }
    assert.equal(child.exitCode, 0)
  }
})
