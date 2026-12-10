import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { NativeRunner } from '../server/harness.ts'

function runner(path: string, mode = '') {
  return new NativeRunner(path, {
    LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-catalog-fixture.mjs'),
    LINGNET_CODEX_HOME: join(path, 'codex'),
    LINGNET_WORKDIR: join(path, 'unavailable-project'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_MODELS: 'fixture-retired,fixture-hidden',
    LINGNET_CODEX_MODEL_EFFORTS: '{"fixture-fast":["high"],"fixture-hidden":["low"]}',
    LINGNET_CODEX_ENV_CATALOG_TEST_MODE: mode,
  })
}

test('Codex model discovery paginates, respects configured limits and publishes only once', async () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-catalog-'))
  try {
    const config = runner(root.path)
    let changes = 0
    const first = config.discoverCodexModels(AbortSignal.timeout(5000), () => changes++)
    assert.equal(config.discoverCodexModels(AbortSignal.timeout(5000)), first)
    await first
    assert.equal(changes, 1)
    assert.deepEqual(config.models('codex')?.modelEfforts, {
      'fixture-fast': { efforts: ['high'], defaultEffort: 'high' },
      'fixture-retired': { efforts: ['medium'], defaultEffort: 'medium' },
      'fixture-hidden': { efforts: ['low'] },
    })
    assert.equal(config.models('codex')?.models.includes('unconfigured'), false)
    await config.discoverCodexModels(AbortSignal.timeout(5000), () => changes++)
    assert.equal(changes, 1)
  } finally { root.remove() }
})

test('Codex discovery keeps declared options on partial failure, repeated cursors and cancellation', async () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-catalog-'))
  try {
    for (const [mode, expected] of [['fail-second', /请求失败/], ['repeat-cursor', /游标无效/], ['hang', /timeout/i]] as const) {
      const config = runner(root.path, mode)
      const initial = config.models('codex')
      await assert.rejects(config.discoverCodexModels(AbortSignal.timeout(mode === 'hang' ? 350 : 5000)), expected)
      assert.equal(config.models('codex'), initial)
    }
  } finally { root.remove() }
})

test('a recovered message can use a discovered effort while the startup probe is in flight', async () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-catalog-'))
  try {
    const log = join(root.path, 'turns.jsonl')
    const config = new NativeRunner(root.path, {
      LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
      LINGNET_CODEX_HOME: join(root.path, 'codex'), LINGNET_CODEX_MODEL: 'fixture-fast',
      LINGNET_CODEX_ENV_MODEL_TEST_LOG: log,
    })
    const signal = AbortSignal.timeout(5000)
    const discovery = config.discoverCodexModels(signal)
    const result = await config.run({ ai: 'codex', prompt: 'queued before restart', effort: 'high',
      nativeId: 'model-fixture-thread', signal, delta() {} })
    await discovery
    assert.equal(result.text, '模型更换后完成')
    await assert.rejects(config.run({ ai: 'codex', prompt: 'must not be sent', effort: 'medium', signal, delta() {} }),
      /reasoning effort/)
    const rows = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].resumed, true)
    assert.equal(rows[0].prompt, 'queued before restart')
  } finally { root.remove() }
})
