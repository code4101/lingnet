import assert from 'node:assert/strict'
import test from 'node:test'
import { branchPrompt, hasBranchPrompt, withoutBranchPrompt } from '../src/branch.ts'
import type { RuntimeModels } from '../src/domain.ts'
import { Repository } from '../server/repository.ts'

const catalog: RuntimeModels = { defaultModel: 'test-model', models: ['test-model'], efforts: ['high'] }
const parent = { ai: 'codex', id: 'branch-parent' } as const

test('the hidden branch prefix survives quoting and line breaks in the parent name', () => {
  const prompt = branchPrompt('原名」\n第二行')
  assert.equal(hasBranchPrompt(prompt + '问题'), true)
  assert.equal(withoutBranchPrompt(prompt + '问题'), '问题')
  assert.equal(hasBranchPrompt('普通提问'), false)
  assert.equal(withoutBranchPrompt('普通提问'), '普通提问')
})

test('a message branch carries only the context before its anchor, once', () => {
  const repo = new Repository(':memory:')
  const branch = { ai: 'codex', id: 'branch-child' } as const
  try {
    repo.submit('parent-1', { draft: { ...parent, folder: 'default', parent: null } }, '第一问', [], undefined,
      { requested: 'test-model', allowed: catalog.models, catalog, defaultCwd: process.cwd(), legacyDraftPermission: 'read-only' })
    const first = repo.claim()!
    repo.settle(parent, first.item.id, { text: '第一答', model: 'test-model', nativeId: 'native-parent' })
    repo.submit('parent-2', { session: parent }, '第二问', [])
    const second = repo.claim()!
    repo.settle(parent, second.item.id, { text: '第二答', model: 'test-model' })

    repo.submit('branch-1', { draft: { ...branch, folder: 'default', parent, branchMessage: second.item.id } },
      '换一条路', [], undefined, { requested: 'test-model', allowed: catalog.models, catalog,
        defaultCwd: process.cwd(), legacyDraftPermission: 'read-only' })
    const opened = repo.claim()!
    assert.deepEqual({ ...opened.target }, branch)
    assert.match(opened.item.text, /^【分支】接续「[^」]+」/)
    assert.match(opened.item.text, /换一条路$/)
    const branchFile = repo.queuedFiles(opened.item).find(file => file.name === '分支上下文.md')
    assert.ok(branchFile)
    const context = Buffer.from(branchFile.bytes).toString()
    assert.match(context, /第一问/)
    assert.match(context, /第一答/)
    assert.doesNotMatch(context, /第二问/)
    assert.doesNotMatch(context, /第二答/)
    const openedSession = repo.overview().sessions.find(session => session.id === branch.id)!
    assert.deepEqual(openedSession.parent, { ...parent })
    assert.equal(openedSession.branchMessage, second.item.id)

    repo.settle(branch, opened.item.id, { text: '分支答复', model: 'test-model', nativeId: 'native-branch' })
    repo.submit('branch-2', { session: branch }, '继续', [])
    const followUp = repo.claim()!
    assert.equal(repo.queuedFiles(followUp.item).some(file => file.name === '分支上下文.md'), false)
    assert.equal(followUp.item.text, '继续')
  } finally {
    repo.close()
  }
})
