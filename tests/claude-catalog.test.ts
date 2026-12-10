import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { NativeRunner } from '../server/harness.ts'

function runner(path: string, mode = '') {
  return new NativeRunner(path, {
    LINGNET_CLAUDE_EXECUTABLE: resolve('tests/claude-catalog-fixture.mjs'),
    LINGNET_CLAUDE_HOME: join(path, 'claude'), LINGNET_WORKDIR: join(path, 'missing-project'),
    LINGNET_CLAUDE_MODEL: 'sonnet', LINGNET_CLAUDE_MODELS: 'fixture-sonnet,haiku,plain,unknown',
    LINGNET_CLAUDE_MODEL_EFFORTS: '{"sonnet":["medium","high"],"unknown":["low"]}',
    LINGNET_CLAUDE_ENV_CATALOG_TEST_MODE: mode,
  })
}

test('Claude discovery reconciles aliases and concrete IDs without adding models or guessing unknown effort', async () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-claude-catalog-'))
  try {
    const runtime = runner(root.path)
    let changes = 0
    const first = runtime.discoverClaudeModels(AbortSignal.timeout(5000), () => changes++)
    assert.equal(runtime.discoverClaudeModels(AbortSignal.timeout(5000)), first)
    await first
    assert.equal(changes, 1)
    assert.deepEqual(runtime.models('claude-code')?.modelEfforts, {
      sonnet: { efforts: ['medium', 'high'] }, 'fixture-sonnet': { efforts: ['medium', 'high', 'max'] },
      haiku: { efforts: ['low'] }, plain: { efforts: [] }, unknown: { efforts: ['low'] },
    })
    assert.equal(runtime.models('claude-code')?.models.includes('unconfigured'), false)
  } finally { root.remove() }
})

test('Claude discovery keeps manual catalog on conflicts, errors and timeout', async () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-claude-catalog-'))
  try {
    for (const [mode, expected] of [['error', /请求失败/], ['conflict', /冲突/], ['hang', /timeout/i]] as const) {
      const runtime = runner(root.path, mode)
      const initial = runtime.models('claude-code')
      await assert.rejects(runtime.discoverClaudeModels(AbortSignal.timeout(mode === 'hang' ? 350 : 5000)), expected)
      assert.equal(runtime.models('claude-code'), initial)
    }
  } finally { root.remove() }
})
