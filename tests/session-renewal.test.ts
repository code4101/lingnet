import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { nativeAttachments } from '../src/attachments.ts'
import type { RuntimeModels, SessionRef } from '../src/domain.ts'
import { Repository } from '../server/repository.ts'
import { handoffAttachmentParts, sessionHandoff } from '../server/session-handoff.ts'

const catalog: RuntimeModels = { defaultModel: 'test-model', models: ['test-model'], efforts: ['high'] }
const target = (id: string) => ({ ai: 'codex', id } as const)

function seed(repo: Repository, session: SessionRef, parent: SessionRef | null = null) {
  repo.submit('open-' + session.id, { draft: { ...session, folder: 'default', parent } }, '首条问题 ' + session.id, [],
    undefined, { requested: 'test-model', allowed: catalog.models, draftEffort: 'high', catalog,
      defaultCwd: process.cwd(), legacyDraftPermission: 'read-only' })
  const work = repo.claim()!
  assert.deepEqual({ ...work.target }, session)
  repo.settle(session, work.item.id, { text: '原答复 ' + session.id, model: 'test-model', nativeId: 'native-' + session.id })
}

test('renewal survives a restart and takes the original position only when a different native thread accepts it', () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-renewal-'))
  const database = join(scratch.path, 'workspace.sqlite')
  let repo = new Repository(database, false, false, true)
  const parent = target('parent')
  const source = target('source')
  const child = target('child')
  const sibling = target('sibling')
  try {
    seed(repo, parent)
    seed(repo, source, parent)
    seed(repo, sibling, parent)
    seed(repo, child, source)
    repo.rename(source, '原会话标题')
    repo.setSessionOptions(source, { supplier: 'original-supplier', model: 'test-model', effort: 'high' }, undefined, catalog)
    repo.placeSession(source, { sourceFolder: 'default', folder: 'default', parent, relative: sibling, after: true })
    const before = repo.overview(false).sessions.map(session => session.id)
    repo.setQueuePaused(source, true)
    repo.setSessionPinned(source, true)
    repo.saveMemo(source, '换新时带走的备忘')
    repo.saveSessionTrigger(source, 'loop-rule', { label: '循环', message: '继续推进',
      schedule: { kind: 'interval', seconds: 3600, anchor: 1 }, enabled: true })
    repo.submit('later', { session: source }, '待发正文', [{ name: '待发.txt', type: 'text/plain', bytes: Buffer.from('待发附件') }])
    repo.saveComment(source, 'later', { remark: '随队列移动', tag: '' })

    const pending = repo.startSessionRenewal(source, catalog, undefined)
    assert.equal(pending.state, 'pending')
    assert.deepEqual(repo.startSessionRenewal(source, catalog, undefined), pending)
    assert.deepEqual(repo.overview(false).sessions.map(session => session.id), before)
    assert.equal(repo.conversation(source).session.renewing, true)
    assert.throws(() => repo.archive(source), /正在换新/)
    assert.throws(() => repo.submit('during', { session: source }, '换新进行中', []), /正在换新/)
    const started = repo.claim()!
    assert.notDeepEqual(started.target, source)
    assert.equal(started.item.id, pending.id)
    assert.equal(started.attempt?.nativeId, undefined)
    const [handoff] = repo.queuedFiles(started.item)
    const text = Buffer.from(handoff!.bytes).toString()
    assert.match(text, /首条问题 source/)
    assert.match(text, /原答复 source/)
    assert.match(text, /#sessions\/codex\/source/)
    assert.equal(repo.isProvisionalRenewal(started.target), true)
    assert.deepEqual(repo.activityLineage(started.target), [started.target])
    assert.throws(() => repo.checkpointNativeAttempt(started.item.id, {
      ...started.attempt!, nativeId: 'native-source', accepted: true,
    }), /不同的原生线程编号/)
    assert.equal(repo.sessionRenewal(source)?.state, 'pending')
    repo.close()

    repo = new Repository(database, false, false, true)
    const resumed = repo.claim()!
    assert.deepEqual(resumed.target, started.target)
    assert.equal(resumed.item.id, started.item.id)
    assert.equal(resumed.attempt?.accepted, false)
    assert.equal(repo.conversation(source).session.archived, false)
    repo.checkpointNativeAttempt(resumed.item.id, { ...resumed.attempt!, nativeId: 'native-successor', accepted: true })
    const successor = resumed.target
    assert.deepEqual(repo.sessionRenewal(source), { id: pending.id, state: 'completed', session: { ...successor } })
    assert.deepEqual(repo.activityLineage(successor).map(session => ({ ...session })), [{ ...successor }, source])
    assert.equal(repo.conversation(source).session.archived, true)
    assert.equal(repo.conversation(source).messages.at(-1)?.text, '原答复 source')
    assert.deepEqual(repo.conversation(source).queue, [])
    const renewed = repo.conversation(successor)
    assert.equal(renewed.session.name, '原会话标题')
    assert.equal(renewed.session.model, 'test-model')
    assert.equal(renewed.session.effort, 'high')
    assert.equal(renewed.session.supplier, 'original-supplier')
    assert.equal(renewed.session.legacyPermissionMode, 'read-only')
    assert.equal(renewed.session.cwd, process.cwd())
    assert.deepEqual(renewed.session.parent, parent)
    assert.deepEqual(repo.conversation(child).session.parent, { ...successor })
    assert.deepEqual(repo.overview(false).sessions.map(session => session.id), before.map(id => id === source.id ? successor.id : id))
    assert.equal(renewed.queuePaused, true)
    assert.equal(renewed.session.pinned, true)
    assert.deepEqual(renewed.memos.map(memo => memo.text), ['换新时带走的备忘'])
    assert.equal(repo.sessionTriggers(successor).length, 1)
    assert.equal(repo.sessionTriggers(successor)[0]?.session_id, successor.id)
    assert.deepEqual(repo.sessionTriggers(source), [])
    assert.equal(renewed.queue.find(item => item.id === 'later')?.text, '待发正文')
    assert.equal(repo.listComments(successor, 'later', 0).items[0]?.remark, '随队列移动')
    assert.equal(repo.claim(), undefined)
    repo.settle(successor, resumed.item.id, { text: '接上任务', model: 'test-model', nativeId: 'native-successor' })
    assert.equal(repo.nativeThread(successor)?.nativeId, 'native-successor')
    assert.equal(repo.claim(), undefined)
    repo.setQueuePaused(successor, false)
    const waiting = repo.claim()!
    assert.equal(waiting.item.id, 'later')
    assert.deepEqual(waiting.target, successor)
    assert.equal(Buffer.from(repo.queuedFiles(waiting.item)[0]!.bytes).toString(), '待发附件')
  } finally {
    repo.close()
    scratch.remove()
  }
})

test('renewal rechecks the source folder edit grant for admission and for status', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const owner = { id: 'owner', name: '组主', superuser: false }
    const editor = { id: 'editor', name: '编辑者', superuser: false }
    const reader = { id: 'reader', name: '只读者', superuser: false }
    const folder = repo.createFolder('共享组', 'codex', owner)
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [editor.id], read: [reader.id] }, owner)
    const source = target('hosted-source')
    repo.submit('hosted-first', { draft: { ...source, folder: folder.id, parent: null } }, '可供共享组读取的历史', [], owner)
    const work = repo.claim()!
    repo.settle(source, work.item.id, { text: '原会话答复', model: 'test-model' })
    assert.throws(() => repo.startSessionRenewal(source, catalog, undefined, reader), { status: 403 })
    const accepted = repo.startSessionRenewal(source, catalog, undefined, editor)
    assert.equal(repo.sessionRenewal(source, owner, accepted.id)?.state, 'pending')
    assert.throws(() => repo.sessionRenewal(source, reader, accepted.id), { status: 403 })
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [], read: [editor.id, reader.id] }, owner)
    assert.throws(() => repo.sessionRenewal(source, editor, accepted.id), { status: 403 })
  } finally { repo.close() }
})

test('an unaccepted launch leaves the original visible and permits a later explicit attempt', () => {
  const repo = new Repository(':memory:')
  try {
    const source = target('failed-renewal')
    seed(repo, source)
    const pending = repo.startSessionRenewal(source, catalog, undefined)
    const launched = repo.claim()!
    repo.settle(launched.target, launched.item.id, { error: '运行器没有启动', uncertain: false })
    assert.deepEqual(repo.sessionRenewal(source), { id: pending.id, state: 'failed', error: '运行器没有启动' })
    assert.equal(repo.conversation(source).session.archived, false)
    assert.deepEqual(repo.overview().sessions.map(item => item.id), [source.id])
    assert.equal(repo.isProvisionalRenewal(launched.target), true)
    const retried = repo.startSessionRenewal(source, catalog, undefined)
    assert.equal(retried.state, 'pending')
    assert.notEqual(retried.id, pending.id)
  } finally { repo.close() }
})

test('large multilingual handoffs are split into valid transport parts and retain the whole stored file', () => {
  const source = target('long')
  const recent = Array.from({ length: 60 }, (_, index) => ({ role: 'assistant' as const, text: '节点 ' + index + ' 边界🙂'.repeat(700) }))
  const { file } = sessionHandoff({ ...source, name: '项目' }, { role: 'user', text: '首条' }, recent, true)
  const parts = handoffAttachmentParts(file)
  assert.ok(parts.length > 1)
  for (const [part] of parts) assert.equal(nativeAttachments('codex', [part!])[0]?.kind, 'text')
  assert.deepEqual(Buffer.concat(parts.map(([part]) => part!.bytes)), file.bytes)
  assert.match(file.bytes.toString(), /## …（中间省略）/)
  assert.match(file.bytes.toString(), /节点 59/)
})
