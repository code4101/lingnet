import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository } from '../server/repository.ts'

const target = { ai: 'codex', id: 'control-order' } as const
const draft = { draft: { ...target, folder: 'default', parent: null } }
const session = { session: target }
const catalog = { allowed: ['alpha', 'beta', 'gamma'], defaultModel: 'alpha' }

test('queue controls wait for their predecessors, change only later dispatches, and never become prompts', () => {
  const repo = new Repository(':memory:', false, false, true)
  const now = Date.now(), due = now + 1_000
  const place = { anchor: 'second', side: 'before' } as const
  const pause = { kind: 'pause', resumeAt: null } as const
  try {
    repo.submit('first', draft, 'first user message', [], undefined, catalog)
    repo.submit('second', session, 'second user message', [], undefined, catalog)
    repo.submit('third', session, 'third user message', [], undefined, catalog)
    repo.addQueueControl(target, 'pause', pause, place)
    repo.addQueueControl(target, 'switch', { kind: 'model', model: 'beta' }, place)
    repo.addQueueControl(target, 'second-switch', { kind: 'model', model: 'gamma' }, { anchor: 'third', side: 'before' })
    assert.equal(repo.addQueueControl(target, 'pause', pause, place).id, 'pause')
    assert.throws(() => repo.addQueueControl(target, 'pause', { kind: 'pause', resumeAt: due }, place), /编号/)
    assert.deepEqual(repo.conversation(target).queue.map(item => item.id), ['first', 'pause', 'switch', 'second', 'second-switch', 'third'])
    assert.equal(repo.applyNextQueueControl(now), undefined)
    assert.equal(repo.claim(now)?.item.model, 'alpha')
    assert.equal(repo.applyNextQueueControl(due), undefined)
    repo.settle(target, 'first', { text: 'ok', model: 'alpha' })
    assert.equal(repo.nextAttemptAt(), undefined)
    assert.equal(repo.claim(due), undefined)
    const edit = repo.beginQueueEdit(target, 'pause', undefined, now)
    assert.deepEqual(edit.control, pause)
    assert.throws(() => repo.saveQueueControl(target, 'pause', edit.token, { kind: 'model', model: 'beta' }, undefined, now + 1), /类型/)
    assert.throws(() => repo.saveQueueControl(target, 'pause', 'wrong-token', pause, undefined, now + 1), /失效/)
    repo.saveQueueControl(target, 'pause', edit.token, { kind: 'pause', resumeAt: due }, undefined, now + 1)
    assert.equal(repo.nextAttemptAt(), due)
    assert.equal(repo.applyNextQueueControl(due - 1), undefined)
    assert.deepEqual(repo.applyNextQueueControl(due), target)
    assert.deepEqual(repo.applyNextQueueControl(due), target)
    assert.equal(repo.claim(due)?.item.model, 'beta')
    assert.equal(repo.applyNextQueueControl(due), undefined)
    repo.settle(target, 'second', { text: 'ok', model: 'beta' })
    assert.deepEqual(repo.applyNextQueueControl(due), target)
    assert.equal(repo.claim(due)?.item.model, 'gamma')
    repo.settle(target, 'third', { text: 'ok', model: 'gamma' })
    assert.equal(repo.addQueueControl(target, 'pause', pause, place).id, 'pause')
    const final = repo.conversation(target)
    assert.deepEqual(final.queue, [])
    assert.equal(final.session.model, 'gamma')
    assert.deepEqual(final.messages.filter(item => item.role === 'user').map(item => item.text),
      ['first user message', 'second user message', 'third user message'])
  } finally { repo.close() }
})

test('effort controls affect later inherited snapshots but preserve explicit overrides', () => {
  const repo = new Repository(':memory:', false, false, true)
  const choices = { ...catalog, allowedEfforts: ['low', 'medium', 'high'] }
  try {
    repo.submit('before', draft, 'before', [], undefined, { ...choices, draftEffort: 'low' })
    repo.submit('after', session, 'after', [], undefined, choices)
    repo.submit('override', session, 'override', [], undefined, { ...choices, effort: 'low' })
    repo.submit('default', session, 'one-time default', [], undefined, { ...choices, effort: null })
    repo.addQueueControl(target, 'effort-switch', { kind: 'model', effort: 'medium' }, { anchor: 'after', side: 'before' })
    const edit = repo.beginQueueEdit(target, 'effort-switch')
    assert.deepEqual(edit.control, { kind: 'model', effort: 'medium' })
    repo.saveQueueControl(target, 'effort-switch', edit.token, { kind: 'model', effort: 'high' })
    assert.equal(repo.applyNextQueueControl(), undefined)
    assert.equal(repo.claim()?.item.effort, 'low')
    repo.settle(target, 'before', { text: 'ok', model: 'alpha' })
    assert.deepEqual(repo.applyNextQueueControl(), target)
    assert.equal(repo.conversation(target).session.effort, 'high')
    assert.deepEqual(repo.conversation(target).queue.map(item => [item.model, item.effort]),
      [['alpha', 'high'], ['alpha', 'low'], ['alpha', undefined]])
    repo.addQueueControl(target, 'clear-effort', { kind: 'model', effort: null }, { anchor: 'after', side: 'before' })
    assert.deepEqual(repo.applyNextQueueControl(), target)
    assert.equal(repo.conversation(target).session.effort, undefined)
    assert.equal(repo.claim()?.item.effort, null)
  } finally { repo.close() }
})

test('queued model switches clear incompatible inherited effort but retain explicit snapshots for review', () => {
  const repo = new Repository(':memory:', false, false, true)
  const capabilities = { models: ['alpha', 'beta'], defaultModel: 'alpha', modelEfforts: { alpha: { efforts: ['high'] }, beta: { efforts: [] } } }
  const options = { ...catalog, catalog: capabilities }
  try {
    repo.submit('inherited', draft, 'inherited', [], undefined, { ...options, draftEffort: 'high' })
    repo.submit('explicit', session, 'explicit', [], undefined, { ...options, effort: 'high' })
    repo.addQueueControl(target, 'change-model', { kind: 'model', model: 'beta' }, { anchor: 'inherited', side: 'before' })
    assert.deepEqual(repo.applyNextQueueControl(Date.now(), () => capabilities), target)
    const current = repo.conversation(target)
    assert.equal(current.session.effort, undefined)
    assert.deepEqual(current.queue.map(item => [item.model, item.effort]), [['beta', undefined], ['beta', 'high']])
  } finally { repo.close() }
})

test('resetting the queued model uses the runner default and keeps an edit round trip explicit', () => {
  const repo = new Repository(':memory:', false, false, true)
  const capabilities = { models: ['alpha', 'beta'], defaultModel: 'alpha' }
  try {
    repo.submit('initial', draft, 'queued after default reset', [], undefined, { ...catalog, requested: 'beta' })
    repo.setSessionModel(target, 'beta')
    const control = { kind: 'model', model: null } as const
    repo.addQueueControl(target, 'default-model', control, { anchor: 'initial', side: 'before' })
    const edit = repo.beginQueueEdit(target, 'default-model')
    assert.deepEqual(edit.control, control)
    repo.saveQueueControl(target, 'default-model', edit.token, control)
    assert.deepEqual(repo.applyNextQueueControl(Date.now(), () => capabilities), target)
    const view = repo.conversation(target)
    assert.equal(view.session.model, undefined)
    assert.equal(view.queue[0]?.model, 'alpha')
    assert.equal(repo.claim()?.item.model, 'alpha')
  } finally { repo.close() }
})
