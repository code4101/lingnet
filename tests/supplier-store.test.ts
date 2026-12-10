import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SupplierStore, normalizeSupplier, resolveLocalSupplier } from '../server/supplier-store.ts'
import { supplierFormat, type LocalSupplier } from '../src/supplier-settings.ts'

const claude = (overrides: Partial<LocalSupplier> = {}): LocalSupplier => ({
  id: 'work-claude', label: '工作 Claude', harness: 'claude-code', provider: 'anthropic',
  baseUrl: 'https://api.example.com/anthropic', apiKey: 'sk-secret', models: ['model-a', 'model-b'],
  defaultModel: 'model-a', ...overrides,
})

test('供应文件只属于本机并隐藏密钥', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-store-'))
  const store = new SupplierStore(scratch.path)
  const saved = store.upsert(claude())
  assert.equal(saved.hasCredential, true)
  assert.equal('apiKey' in saved, false)
  const settings = store.settings()
  assert.equal(settings.format, supplierFormat)
  assert.equal(settings.suppliers.length, 1)
  assert.equal('apiKey' in settings.suppliers[0]!, false)
  const raw = JSON.parse(readFileSync(join(scratch.path, 'suppliers.json'), 'utf8'))
  assert.equal(raw.suppliers[0].apiKey, 'sk-secret')

  // 编辑时不回传密钥，保留原值。
  const updated = store.upsert({ ...claude(), apiKey: undefined, label: '工作 Claude 2', defaultModel: 'model-b' })
  assert.equal(updated.label, '工作 Claude 2')
  assert.equal(updated.defaultModel, 'model-b')
  assert.equal(store.export(true).suppliers[0]!.apiKey, 'sk-secret')
  assert.equal(store.export(false).suppliers[0]!.apiKey, undefined)
})

test('导入按编号合并或整份替换，并拒绝无效供应', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-import-'))
  const store = new SupplierStore(scratch.path)
  store.upsert(claude())
  const imported = store.import({ format: supplierFormat, suppliers: [
    claude({ id: 'other', label: '另一个', apiKey: 'sk-other' }),
    claude({ label: '更新后的名称', apiKey: undefined }),
  ] })
  assert.deepEqual(imported.suppliers.map(row => row.id).sort(), ['other', 'work-claude'])
  assert.equal(imported.suppliers.find(row => row.id === 'work-claude')!.label, '更新后的名称')
  // 合并导入时未带密钥的旧条目保留原密钥。
  assert.equal(store.export(true).suppliers.find(row => row.id === 'work-claude')!.apiKey, 'sk-secret')

  const replaced = store.import({ format: supplierFormat, suppliers: [claude({ id: 'only', apiKey: 'sk-only' })] }, true)
  assert.deepEqual(replaced.suppliers.map(row => row.id), ['only'])

  assert.throws(() => store.import({ format: supplierFormat, suppliers: [claude({ id: 'bad id' })] }))
  assert.throws(() => store.import({ format: supplierFormat, suppliers: [claude({ baseUrl: 'file:///etc/passwd' })] }))
  assert.throws(() => store.import({ format: supplierFormat, suppliers: [claude({ models: ['ok', 'bad model'] })] }))
  assert.throws(() => store.import({ format: 'other', suppliers: [] }))
  assert.throws(() => store.upsert(claude({ provider: 'deepseek' })))
  assert.throws(() => store.upsert(claude({ defaultModel: 'missing' })))
})

test('本机供应按运行器注入上游凭据', () => {
  const anthropic = resolveLocalSupplier(claude({ provider: 'opencode-go', wireModels: { 'model-a': 'wire-a' } }), 'model-a')
  assert.equal(anthropic.wireModel, 'wire-a')
  assert.equal(anthropic.env.ANTHROPIC_BASE_URL, 'https://api.example.com/anthropic')
  assert.equal(anthropic.env.ANTHROPIC_AUTH_TOKEN, 'sk-secret')
  assert.match(String(anthropic.env.ANTHROPIC_CUSTOM_HEADERS), /x-opencode-session: /)

  const dsh = resolveLocalSupplier({ ...claude(), harness: 'dsh', provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }, 'deepseek-chat')
  assert.equal(dsh.env.DEEPSEEK_BASE_URL, 'https://api.deepseek.com')
  assert.equal(dsh.env.DEEPSEEK_API_KEY, 'sk-secret')

  const codex = resolveLocalSupplier({ ...claude(), harness: 'codex', provider: 'openai',
    baseUrl: 'https://api.example.com/v1', models: ['gpt-a'], defaultModel: 'gpt-a' }, 'gpt-a')
  assert.equal(codex.modelProvider?.startsWith('lingnet_'), true)
  assert.equal(codex.env.LINGNET_CODEX_API_KEY, 'sk-secret')
  assert.ok(codex.args.includes('model_provider=' + JSON.stringify(codex.modelProvider)))

  const account = resolveLocalSupplier({ id: 'account', label: '账号', harness: 'codex', provider: 'account',
    models: ['gpt-5'], defaultModel: 'gpt-5' }, 'gpt-5')
  assert.deepEqual(account.args, ['-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"'])
  assert.equal(account.env.ANTHROPIC_AUTH_TOKEN, undefined)
})

test('供应编号和模型列表做稳定规范化', () => {
  const supplier = normalizeSupplier({ label: 'x', harness: 'codex', provider: 'openai',
    baseUrl: 'https://example.com/v1', apiKey: 'k', models: ['a', 'a', 'b'] })
  assert.equal(supplier.id, 'x-' + supplier.id.slice(2))
  assert.deepEqual(supplier.models, ['a', 'b'])
  assert.equal(supplier.defaultModel, 'a')
  assert.throws(() => normalizeSupplier({ label: 'x', harness: 'codex', provider: 'account', apiKey: 'k', models: ['a'] }))
})
