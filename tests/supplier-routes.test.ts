import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { listening } from './peer-fixture.ts'

test('本机供应通过接口增删导出导入，并进入运行器供应列表', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-routes-'))
  const root = scratch.path
  const service = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_HOST_ORIGIN: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_MOUNT_PATH: '', LINGNET_PORT: '0', LINGNET_DATA_DIR: root,
      LINGNET_WORKDIR: root, LINGNET_QUOTA_URL: '', LINGNET_COMBINATION_FILE: '',
      LINGNET_CLAUDE_HOME: join(root, 'primary-claude'), LINGNET_CLAUDE_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
      LINGNET_CLAUDE_MODEL: 'fixture-fast', LINGNET_CLAUDE_MODELS: '', LINGNET_CLAUDE_DISCOVER: '0',
      LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    } })
  const stopped = once(service, 'close')
  try {
    const origin = await listening(service)
    const api = origin + '/api'
    assert.deepEqual((await (await fetch(api + '/suppliers')).json()).suppliers, [])
    const saved = await fetch(api + '/suppliers', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '本机 Claude', harness: 'claude-code', provider: 'anthropic',
        baseUrl: 'https://api.example.com/anthropic', apiKey: 'sk-local', models: ['model-a', 'model-b'], defaultModel: 'model-a' }) })
    assert.equal(saved.status, 200)
    const entry = await saved.json()
    assert.equal(entry.hasCredential, true)
    assert.equal(entry.apiKey, undefined)
    assert.equal(entry.id, 'claude-' + entry.id.slice(7))

    const settings = await (await fetch(api + '/suppliers')).json()
    assert.equal(settings.suppliers.length, 1)
    assert.equal(settings.suppliers[0].label, '本机 Claude')

    const overview = await (await fetch(api + '/overview')).json()
    assert.equal(overview.combinationManagement, true)
    const suppliers = overview.runtimeSuppliers['claude-code']
    assert.deepEqual(suppliers.map((row: { id: string; label: string }) => [row.id, row.label]), [[entry.id, '本机 Claude']])

    const exported = await (await fetch(api + '/suppliers/export')).json()
    assert.equal(exported.suppliers[0].apiKey, 'sk-local')

    assert.equal((await fetch(api + '/suppliers/' + entry.id, { method: 'DELETE' })).status, 200)
    assert.deepEqual((await (await fetch(api + '/suppliers')).json()).suppliers, [])

    const imported = await fetch(api + '/suppliers/import', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: exported, replace: true }) })
    assert.equal(imported.status, 200)
    assert.equal((await imported.json()).suppliers[0].label, '本机 Claude')
  } finally {
    service.kill()
    await stopped
  }
})
