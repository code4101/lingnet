import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { afterFailure, initialAttempt } from '../server/native-recovery.ts'
import { configuredModels, modelUnavailable } from '../server/runtime-model.ts'
import { allEffortLevels, effortLevels } from '../src/runtime-efforts.ts'
import { Repository, ServiceError } from '../server/repository.ts'
import { legacyRuntimePreferences } from '../server/legacy-runtime-preferences.ts'
import { preferredRuntimeChoice } from '../src/runtime-preferences.ts'

test('runtime preferences restore each account, harness, supplier and model after reopening storage', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'lingnet-runtime-preferences-'))
  const path = join(directory.path, 'preferences.sqlite')
  const alice = { id: 'alice', name: 'Alice', superuser: false }
  const bob = { id: 'bob', name: 'Bob', superuser: false }
  const catalog = { models: ['claude-opus-5-5', 'sonnet'], efforts: ['low', 'high'] }
  const legacy = legacyRuntimePreferences({ resource: 'old-backup', resources: {
    'old-backup': { model: 'claude-opus-5.5', efforts: { 'claude-opus-5.5': 'high', sonnet: 'low' } },
    removed: { model: 'sonnet', efforts: { sonnet: 'high' } },
  } }, resource => resource === 'old-backup' ? 'backup' : undefined)!
  const writer = new Repository(path)
  try {
    writer.importRuntimePreferences('claude-code', legacy, alice)
    writer.rememberRuntimeChoice('claude-code', { supplier: null, model: 'sonnet', effort: 'high' }, undefined, alice)
    writer.rememberRuntimeChoice('codex', { supplier: 'backup', model: 'sonnet', effort: 'high' }, undefined, alice)
    writer.rememberRuntimeChoice('claude-code', { supplier: 'backup', model: 'sonnet', effort: 'high' },
      { supplier: 'backup', model: 'sonnet', effort: 'low' }, bob)
    writer.rememberRuntimeChoice('claude-code', { supplier: null, model: null, effort: null },
      { supplier: 'backup', model: 'claude-opus-5-5', effort: 'low' }, bob)
  } finally { writer.close() }
  const reader = new Repository(path)
  try {
    const saved = reader.runtimePreferences('claude-code', alice)
    assert.equal(saved.supplier, '')
    assert.deepEqual(preferredRuntimeChoice(saved, 'backup', catalog, null, true),
      { supplier: 'backup', model: 'claude-opus-5-5', effort: 'high' })
    assert.equal(preferredRuntimeChoice(saved, 'backup', catalog, 'sonnet').effort, 'low')
    assert.equal(preferredRuntimeChoice(saved, 'backup', { ...catalog, efforts: ['high'] }, 'sonnet').effort, null)
    assert.equal(reader.runtimePreferences('codex', alice).suppliers.backup?.efforts.sonnet, 'high')
    assert.deepEqual(reader.runtimePreferences('claude-code', bob), {
      supplier: '', suppliers: { '': { model: '', efforts: { '': '' } },
        backup: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'low', sonnet: 'high' } } },
    })
    assert.equal(reader.runtimePreferencesImported('claude-code', alice), true)
    assert.equal(reader.runtimePreferencesImported('claude-code', bob), false)
  } finally { reader.close() }
})

test('supplier changes preserve queued routing and fence queued model controls by supplier', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'supplier-snapshot' } as const
  const base = { defaultModel: 'shared', models: ['shared', 'base-only'] }
  const backup = { defaultModel: 'shared', models: ['shared'] }
  try {
    repo.submit('first', { draft: { ...target, folder: 'default', parent: null } }, '旧供应第一轮', [], undefined,
      { allowed: base.models, defaultModel: base.defaultModel })
    const initial = repo.claim()
    assert.equal(initial?.attempt?.phase, 'original')
    repo.settle(target, 'first', { text: '旧供应完成', model: 'shared', nativeId: 'old-thread' })
    repo.addQueueControl(target, 'base-model', { kind: 'model', model: 'base-only' })
    repo.submit('base-pending', { session: target }, '仍使用旧供应', [], undefined,
      { allowed: base.models, defaultModel: base.defaultModel })
    repo.setSessionOptions(target, { supplier: 'backup' }, undefined, backup)
    repo.submit('backup-pending', { session: target }, '新供应任务', [], undefined,
      { allowed: backup.models, defaultModel: backup.defaultModel })
    assert.deepEqual(repo.applyNextQueueControl(Date.now(), (_ai, supplier) => supplier ? backup : base), target)
    const current = repo.conversation(target)
    assert.equal(current.session.supplier, 'backup')
    assert.equal(current.session.model, undefined)
    assert.deepEqual(current.queue.map(item => [item.supplier, item.model]), [[undefined, 'base-only'], ['backup', 'shared']])
    assert.equal(repo.claim()?.attempt?.nativeId, 'old-thread')
    repo.settle(target, 'base-pending', { text: '完成待发', model: 'base-only', nativeId: 'old-thread' })
    const switched = repo.claim()
    assert.equal(switched?.attempt?.nativeId, undefined)
    assert.equal(switched?.attempt?.phase, 'supplier')
    assert.match(switched?.attempt?.context ?? '', /完成待发/)
    repo.settle(target, 'backup-pending', { text: '备用供应完成', model: 'shared', nativeId: 'backup-thread' })
    assert.equal(repo.nativeThread(target)?.supplier, 'backup')
  } finally { repo.close() }
})

test('folder model defaults apply once; changing preferences does not reroute an accepted submission', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'model-snapshot' } as const
  const catalog = { allowed: ['alpha', 'beta', 'gamma'], defaultModel: 'gamma' }
  try {
    const group = repo.createFolder('模型组', 'codex', undefined, 'alpha')
    const draft = { draft: { ...target, folder: group.id, parent: null } }
    const first = repo.submit('first-model', draft, 'first', [], undefined, catalog)
    repo.updateFolder(group.id, group.name, undefined, 'beta')
    assert.equal(repo.conversation(target).session.model, 'alpha')
    assert.equal(first.model, 'alpha')
    repo.setSessionModel(target, 'gamma')
    assert.equal(repo.submit('first-model', draft, 'first', [], undefined, { allowed: ['gamma'] }).id, target.id)
    assert.equal(repo.claim()?.item.model, 'alpha')
    repo.settle(target, 'first-model', { text: 'done', model: 'alpha' })
    assert.throws(() => repo.submit('invalid-model', { session: target }, 'bad', [], undefined, { ...catalog, requested: 'unknown' }), /目录/)
    repo.submit('next-model', { session: target }, 'next', [], undefined, catalog)
    assert.equal(repo.claim()?.item.model, 'gamma')
  } finally { repo.close() }
})

test('a draft inherits its runtime defaults and a later group edit leaves the accepted session unchanged', () => {
  const repo = new Repository(':memory:')
  const catalog = { models: ['claude-a', 'claude-b'], modelEfforts: {
    'claude-a': { efforts: ['low', 'high'] }, 'claude-b': { efforts: ['low'] },
  } }
  const target = { ai: 'claude-code', id: 'runtime-default' } as const
  try {
    const folder = repo.createFolder('双运行器', 'codex', undefined, 'codex-model', undefined, 'medium')
    const update = (model?: string | null, effort?: string | null) => repo.updateFolder(
      folder.id, undefined, undefined, model, undefined, effort, catalog, { runtime: target.ai })
    update('claude-a', 'high')
    repo.submit('first-runtime-default', { draft: { ...target, folder: folder.id, parent: null } },
      '首条', [], undefined, { allowed: catalog.models, catalog })
    assert.throws(() => update('claude-b', 'high'), /思考强度/)
    update('claude-b')
    const listed = repo.overview().folders.find(item => item.id === folder.id)!
    assert.equal(listed.model, 'codex-model')
    assert.equal(listed.effort, 'medium')
    assert.equal(listed.runtimeDefaults?.[target.ai]?.model, 'claude-b')
    assert.equal(listed.runtimeDefaults?.[target.ai]?.effort, undefined)
    const first = repo.conversation(target)
    assert.equal(first.session.model, 'claude-a')
    assert.equal(first.session.effort, 'high')
    assert.equal(first.queue[0]?.model, 'claude-a')
    assert.equal(first.queue[0]?.effort, 'high')
    update(null)
    assert.equal(repo.overview().folders.find(item => item.id === folder.id)?.runtimeDefaults, undefined)
  } finally { repo.close() }
})

test('draft supplier inheritance is resolved once and a missing supplier leaves no partial submission', () => {
  const repo = new Repository(':memory:')
  const catalog = { models: ['chosen'], defaultModel: 'chosen' }
  const target = { ai: 'codex', id: 'folder-supplier-draft' } as const
  try {
    const folder = repo.createFolder('原供应', target.ai, undefined, 'chosen', undefined, undefined, catalog,
      { legacyResource: 'original' })
    const draft = { draft: { ...target, folder: folder.id, parent: null } }
    const absent = () => { throw new ServiceError(422, '分组默认供应不可用') }
    assert.throws(() => repo.submit('inherit-supplier', draft, '首条', [], undefined,
      { allowed: catalog.models, catalog, resolveDraftSupplier: absent }), /不可用/)
    assert.equal(repo.overview().sessions.length, 0)
    const first = repo.submit('inherit-supplier', draft, '首条', [], undefined, {
      allowed: catalog.models, catalog, resolveDraftSupplier: setting => {
        assert.deepEqual(setting, { legacyResource: 'original' })
        return { supplier: 'mapped', catalog }
      },
    })
    assert.equal(first.supplier, 'mapped')
    repo.updateFolder(folder.id, undefined, undefined, undefined, undefined, undefined, catalog, { supplier: { supplier: 'different' } })
    const retried = repo.submit('inherit-supplier', draft, '首条', [], undefined,
      { allowed: catalog.models, catalog, resolveDraftSupplier: absent })
    assert.equal(retried.supplier, 'mapped')
    assert.deepEqual(repo.conversation(target).queue.map(item => item.supplier), ['mapped'])
  } finally { repo.close() }
})

test('missing models and quota back off without a handoff and explicit model changes keep the same queued item', () => {
  const now = Date.now()
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'missing-model' } as const
  try {
    repo.submit('model-wait', { draft: { ...target, folder: 'default', parent: null } }, 'same request', [], undefined,
      { requested: 'retired', allowed: ['retired'] })
    assert.throws(() => repo.changeBlockedModel(target, 'model-wait', 'beta'), /只能修改/)
    const item = repo.claim()!
    const attempt = { ...item.attempt!, nativeId: 'existing-native', accepted: true, retries: 3 }
    const waiting = afterFailure(attempt, 'dsh 没有这个模型：retired', now, 100, 3)
    const quota = afterFailure(attempt, 'quota', now, 100, 3)
    assert.equal(waiting.dueAt, now + 300_000)
    assert.equal(waiting.nativeId, 'existing-native')
    assert.equal(waiting.retries, 3)
    assert.equal(waiting.generation, 0)
    assert.equal(quota.modelBlocked, 'quota')
    repo.deferNativeAttempt(item.item.id, waiting, 'model unavailable')
    assert.equal(repo.claim(now + 100), undefined)
    assert.equal(repo.conversation(target).queue[0]?.modelBlocked, 'model')
    repo.changeBlockedModel(target, item.item.id, 'beta')
    const recovered = repo.claim()!
    assert.equal(recovered.item.id, item.item.id)
    assert.equal(recovered.item.model, 'beta')
    assert.equal(recovered.attempt?.nativeId, 'existing-native')
    assert.equal(recovered.attempt?.accepted, true)
    assert.equal(repo.conversation(target).messages.filter(message => message.role === 'user').length, 1)
  } finally { repo.close() }
})

test('runner model IDs are explicit and errors do not imply unavailable thread context', () => {
  assert.deepEqual(configuredModels('configured', 'model-two, configured'), { models: ['configured', 'model-two'], defaultModel: 'configured' })
  assert.throws(() => configuredModels('--fake'))
  assert.equal(modelUnavailable.test("The model 'retired' does not exist"), true)
  const attempt = afterFailure(initialAttempt({ nativeId: 'existing-native' }), 'model_not_found', 0, 10, 1)
  assert.equal(attempt.modelBlocked, 'model')
  assert.equal(attempt.generation, 0)
})

test('manual retry of a blocked model retains the original delivery checkpoint', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'dsh', id: 'retry-model-block' } as const
  try {
    repo.submit('original', { draft: { ...target, folder: 'default', parent: null } }, '原提问', [])
    const sent = repo.claim()!
    const attempt = { ...sent.attempt!, nativeId: 'same-native-thread', accepted: true }
    repo.deferNativeAttempt(sent.item.id, afterFailure(attempt, 'model unavailable', Date.now(), 100, 3), 'model unavailable')
    assert.equal(repo.claim(), undefined)
    repo.retry(target, sent.item.id)
    const resumed = repo.claim()!
    assert.equal(resumed.item.id, sent.item.id)
    assert.equal(resumed.attempt?.nativeId, 'same-native-thread')
    assert.equal(resumed.attempt?.accepted, true)
    assert.equal(repo.conversation(target).messages.filter(row => row.role === 'user').length, 1)
  } finally { repo.close() }
})

test('reasoning effort is a durable per-message option and can be reset on a blocked item', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'lingnet-effort-'))
  const database = join(directory.path, 'native.sqlite')
  const target = { ai: 'codex', id: 'effort-snapshot' } as const
  const draft = { draft: { ...target, folder: 'default', parent: null } }
  const options = { requested: 'alpha', allowed: ['alpha'], effort: 'high', allowedEfforts: ['high', 'low'] }
  let repo: Repository | undefined
  try {
    repo = new Repository(database, false, false, true)
    assert.throws(() => repo!.submit('invalid-effort', draft, 'bad', [], undefined, { ...options, effort: 'other' }), /思考强度/)
    repo.submit('effort-request', draft, 'first', [], undefined, options)
    assert.throws(() => repo!.submit('effort-request', draft, 'first', [], undefined, { ...options, effort: 'low' }), /编号/)
    repo.close()
    repo = undefined
    const previousSchema = new DatabaseSync(database)
    try { previousSchema.exec('ALTER TABLE queue_models DROP COLUMN effort_override') }
    finally { previousSchema.close() }
    repo = new Repository(database, false, false, true)
    assert.equal(repo.submit('effort-request', draft, 'first', [], undefined, { ...options, allowedEfforts: [] }).id, target.id)
    assert.equal(repo.conversation(target).queue[0]?.effort, 'high')
    repo.addQueueControl(target, 'same-window-control', { kind: 'model', effort: 'low' }, { anchor: 'effort-request', side: 'before' })
    assert.deepEqual(repo.applyNextQueueControl(), target)
    const claimed = repo.claim()!
    assert.equal(claimed.item.effort, 'high')
    const wait = afterFailure(claimed.attempt!, 'model unavailable: reasoning effort', Date.now(), 50, 3)
    repo.deferNativeAttempt(claimed.item.id, wait, '思考强度不可用')
    repo.changeBlockedModel(target, claimed.item.id, undefined, undefined, true)
    const retry = repo.claim()!
    assert.equal(retry.item.id, claimed.item.id)
    assert.equal(retry.item.effort, null)
    assert.equal(retry.item.model, 'alpha')
    assert.equal(repo.conversation(target).messages.filter(message => message.role === 'user').length, 1)
  } finally { repo?.close(); directory.remove() }
})

test('new sessions inherit the folder effort once and snapshot their current default for each accepted message', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'effort-inheritance' } as const
  const catalog = { allowed: ['alpha'], allowedEfforts: ['low', 'medium', 'high'] }
  try {
    const folder = repo.createFolder('Project', target.ai, undefined, 'alpha', undefined, 'low')
    const first = { draft: { ...target, folder: folder.id, parent: null } }
    assert.equal(repo.submit('inherited', first, 'first', [], undefined, catalog).effort, 'low')
    repo.updateFolder(folder.id, folder.name, undefined, undefined, undefined, 'medium')
    assert.equal(repo.conversation(target).session.effort, 'low')
    assert.equal(repo.setSessionOptions(target, { effort: 'high' }).effort, 'high')
    repo.submit('changed', { session: target }, 'second', [], undefined, catalog)
    repo.submit('explicit-default', { session: target }, 'third', [], undefined, { ...catalog, effort: null })
    assert.deepEqual(repo.conversation(target).queue.map(item => item.effort), ['low', 'high', undefined])
    assert.equal(repo.conversation(target).session.model, 'alpha')
    const later = { draft: { ...first.draft, id: 'effort-override-draft' } }
    assert.equal(repo.submit('new-inherits', later, 'first', [], undefined, { ...catalog, draftEffort: null }).effort, undefined)
    assert.equal(repo.submit('new-inherits-again', { draft: { ...later.draft, id: 'effort-inherited-draft' } },
      'first', [], undefined, catalog).effort, 'medium')
  } finally { repo.close() }
})

test('model capability maps limit defaults and requests without changing already accepted queue snapshots', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'model-specific-effort' } as const
  const catalog = configuredModels('alpha', 'beta,gamma', 'low', '{"alpha":["high","high"],"beta":[]}')
  const options = { catalog, allowed: catalog.models, defaultModel: catalog.defaultModel }
  try {
    assert.throws(() => configuredModels('alpha', '', '', '{"unknown":["low"]}'), /未知模型/)
    assert.deepEqual(effortLevels(catalog), ['high'])
    assert.deepEqual(effortLevels(catalog, 'beta'), [])
    assert.deepEqual(effortLevels(catalog, 'gamma'), ['low'])
    assert.deepEqual(allEffortLevels(catalog), ['low', 'high'])
    assert.throws(() => repo.createFolder('bad', target.ai, undefined, 'beta', undefined, 'high', catalog), /不支持/)
    const folder = repo.createFolder('Project', target.ai, undefined, 'alpha', undefined, 'high', catalog)
    const draft = { draft: { ...target, folder: folder.id, parent: null } }
    assert.equal(repo.submit('accepted-alpha', draft, 'first', [], undefined, options).effort, 'high')
    assert.throws(() => repo.setSessionOptions(target, { model: 'beta', effort: 'high' }, undefined, catalog), /不支持/)
    const changed = repo.setSessionOptions(target, { model: 'beta' }, undefined, catalog)
    assert.equal(changed.model, 'beta')
    assert.equal(changed.effort, undefined)
    assert.throws(() => repo.submit('bad-beta', { session: target }, 'bad', [], undefined, { ...options, effort: 'high' }), /不支持/)
    assert.equal(repo.conversation(target).queue[0]?.effort, 'high')
    assert.equal(repo.submit('draft-beta', { draft: { ...draft.draft, id: 'draft-beta' } }, 'new draft', [], undefined, { ...options, requested: 'beta' }).effort, undefined)
    repo.updateFolder(folder.id, folder.name, undefined, 'beta', undefined, undefined, catalog)
    assert.equal(repo.overview().folders.find(item => item.id === folder.id)?.effort, undefined)
  } finally { repo.close() }
})
