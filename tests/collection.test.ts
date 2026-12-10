import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository, ServiceError } from '../server/repository.ts'

test('shared collection honors session ACL before filtering and pagination', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  const owner = { id: 'owner', name: '管理者', superuser: false }
  const guest = { id: 'guest', name: '访客', superuser: false }
  const one = { ai: 'codex', id: 'public-thread' } as const
  const two = { ai: 'codex', id: 'hidden-thread' } as const
  const status = (expected: number) => (error: unknown) => error instanceof ServiceError && error.status === expected
  try {
    for (const [ref, mid] of [[one, 'visible'], [two, 'hidden']] as const) {
      const folder = repo.createFolder(ref.id, ref.ai, owner)
      if (ref === one) repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [], read: [guest.id] }, owner)
      repo.submit(mid, { draft: { ...ref, folder: folder.id, parent: null } }, 'shared prompt', [], owner)
      repo.saveComment(ref, mid, { remark: '队列批注', tag: '核验' }, undefined, owner)
      assert.throws(() => repo.setFavorite(ref, mid, true, owner), status(404))
      assert.equal(repo.listCollection({}, 0, owner).items.some(item => item.message === mid), false)
      assert.equal(repo.claim()?.item.id, mid)
      repo.settle(ref, mid, { text: 'reply', model: 'demo' })
      repo.setFavorite(ref, mid, true, owner)
      repo.setFavorite(ref, mid, true, owner)
    }
    assert.equal(repo.listCollection({}, 0, owner).items.length, 4)
    assert.deepEqual(repo.listCollection({}, 0, guest).items.map(item => item.kind).sort(), ['comment', 'favorite'])
    assert.deepEqual(repo.listCollection({ kind: 'favorite', role: 'assistant' }, 0, guest).items, [])
    assert.deepEqual(repo.listCollection({ q: 'SHARED', tag: '核验' }, 0, guest).items.map(item => item.message), ['visible'])
    assert.deepEqual(repo.listCollection({ tag: '核' }, 0, guest).items, [])
    assert.throws(() => repo.setFavorite(one, 'visible', false, guest), status(403))
    assert.throws(() => repo.setFavorite(one, 'hidden', true, owner), status(404))
    assert.equal(repo.conversation(one, guest).messages[0]?.favorite, true)
    for (let index = 0; index < 52; index++) repo.saveComment(one, 'visible', { remark: '第 ' + index + ' 条', tag: '批量' }, undefined, owner)
    const first = repo.listCollection({ tag: '批量' }, 0, guest)
    const second = repo.listCollection({ tag: '批量' }, first.nextOffset!, guest)
    assert.equal(first.items.length, 50)
    assert.equal(second.nextOffset, null)
    assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 52)
    repo.archive(one, owner)
    assert.equal(repo.listCollection({ kind: 'favorite' }, 0, guest).items[0]?.message, 'visible')
    repo.setFavorite(one, 'visible', false, owner)
    assert.deepEqual(repo.listCollection({ kind: 'favorite' }, 0, guest).items, [])
  } finally { repo.close() }
})

test('category identity survives rename and archival, and tag merging is scoped to editable folders', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  const admin = { id: 'admin', name: '管理员', superuser: true }
  const editor = { id: 'editor', name: '编辑者', superuser: false }
  const reader = { id: 'reader', name: '读者', superuser: false }
  const outside = { id: 'outside', name: '陌生人', superuser: false }
  const failed = (code: number) => (error: unknown) => error instanceof ServiceError && error.status === code
  try {
    assert.throws(() => repo.saveFeedbackCategory(undefined, { label: '验收' }, editor), failed(403))
    const first = repo.saveFeedbackCategory(undefined, { label: '验收', description: '待复核' }, admin)
    const data = { remark: '测试类别', tag: '原标签,合并目标', feedback:
      { kind: '', scope: '', rating: 'up', categories: [first.key], comment: '', expected: '', derived: [] } }
    for (const [id, writable] of [['one', true], ['two', false]] as const) {
      const session = { id, ai: 'codex' } as const
      const folder = repo.createFolder(id, 'codex', admin)
      repo.replaceFolderPermissions(folder.id, { manage: [admin.id], edit: writable ? [editor.id] : [],
        read: writable ? [reader.id] : [] }, admin)
      repo.submit(id, { draft: { ...session, folder: folder.id, parent: null } }, id, [], admin)
      repo.claim()
      repo.settle(session, id, { model: 'demo', text: 'reply' })
      repo.saveComment(session, id, data, undefined, admin)
    }
    assert.equal(repo.feedbackTaxonomy(editor).tags.find(row => row.tag === '原标签')?.count, 1)
    assert.equal(repo.feedbackTaxonomy(outside).tags.find(row => row.tag === '原标签'), undefined)
    assert.throws(() => repo.renameFeedbackTag('原标签', '合并目标', reader), failed(403))
    assert.equal(repo.renameFeedbackTag('原标签', '合并目标、新标签', editor).changed, 1)
    assert.equal(repo.listCollection({ tag: '原标签' }, 0, admin).items[0]?.message, 'two')
    assert.equal(repo.listCollection({ tag: '新标签' }, 0, editor).items[0]?.tag, '合并目标,新标签')
    assert.equal(repo.renameFeedbackTag('原标签', '合并目标', editor).changed, 0)
    repo.saveFeedbackCategory(first.key, { label: '验收新版', archived: true }, admin)
    assert.equal(repo.listCollection({ category: first.key }, 0, admin).items.length, 2)
    const exported = JSON.parse([...repo.exportFeedback({ category: first.key }, editor)][0]!.toString('utf8'))
    assert.deepEqual(exported.category_labels, ['验收新版'])
    assert.equal(repo.saveFeedbackCategory(undefined, { label: '验收新版' }, admin).key, first.key)
    assert.equal(repo.feedbackTaxonomy().categories.find(row => row.key === first.key)?.archived, false)
  } finally { repo.close() }
})
