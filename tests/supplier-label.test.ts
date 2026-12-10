import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { NativeRunner } from '../server/harness.ts'

function runner(path: string, label?: string, combination = false) {
  return new NativeRunner(path, {
    LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-catalog-fixture.mjs'),
    LINGNET_CODEX_HOME: join(path, 'codex'), LINGNET_CODEX_MODEL: 'fixture-fast',
    LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用供应"},{"id":"other","label":"其他供应"}]',
    LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(path, 'backup'),
    LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'fixture-fast',
    LINGNET_CODEX_SUPPLIER_OTHER_HOME: join(path, 'other'),
    LINGNET_CODEX_SUPPLIER_OTHER_MODEL: 'fixture-fast',
    ...(combination ? { LINGNET_CODEX_COMBINATION: '{"fixture-fast":["default"]}' } : {}),
    ...(label === undefined ? {} : { LINGNET_CODEX_LABEL: label }),
  })
}

test('the primary channel is listed only with its sealed first-generation name', () => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-label-'))
  try {
    assert.deepEqual(runner(root.path).suppliers('codex').map(item => item.label), ['备用供应', '其他供应'])
    const named = runner(root.path, 'ChatGPT 账号')
    assert.deepEqual(named.suppliers('codex').map(item => item.label), ['ChatGPT 账号', '备用供应', '其他供应'])
    assert.equal(named.suppliers('codex')[0]!.id, null)
    assert.deepEqual(runner(root.path, 'ChatGPT 账号', true).suppliers('codex').map(item => item.label),
      ['组合供应', 'ChatGPT 账号', '备用供应', '其他供应'])
  } finally { root.remove() }
})
