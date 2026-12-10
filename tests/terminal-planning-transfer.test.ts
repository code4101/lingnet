import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { TerminalImageFiles, terminalImages } from '../server/terminal-images.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { TerminalQueuePlans } from '../server/terminal-queue-plans.ts'

const target = { ai: 'claude-code', id: 'local-iterm-plan-transfer' } as const
const thread = 'terminal-plan-thread'
const admin = { id: 'administrator', name: '管理员', superuser: true }
const other = { id: 'guest', name: '普通成员', superuser: false }

function fixture() {
  const repo = new Repository(':memory:')
  const history = new TerminalHistory(repo.db)
  history.remember({ ...target, name: '源终端', folder: 'local-claude-terminals', parent: null, status: 'idle',
    liveTerminal: 'iterm2', updatedAt: 1, archived: false, memoCount: 0, queueCount: 0 }, thread)
  const writes: string[] = []
  const outbox = new TerminalOutbox(repo.db, new TerminalDelivery(repo.db), {
    async checkpoint() { return { thread, offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target, parts) { writes.push(parts.join('')); return true },
  }, undefined, new TerminalImageFiles(join(tmpdir(), 'codeyun', 'lingnet', 'terminal-branch-test')))
  const plans = new TerminalQueuePlans(repo.db, true)
  const cwd = process.cwd()
  const options = { cwd, model: 'test-model', supplier: 'test-supplier', effort: 'high',
    catalog: { defaultModel: 'test-model', models: ['test-model'], efforts: ['high'] } }
  const admit: Parameters<TerminalQueuePlans['apply']>[5] = (task, sources) => repo.createTerminalPlanBranch(task, sources, options)
  return { repo, plans, outbox, writes, admit, cwd }
}

test('a terminal transfer owns the originals, images and notes in a private automatic session', async t => {
  const { repo, plans, outbox, writes, admit, cwd } = fixture()
  t.after(() => repo.close())
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrzsAAAAASUVORK5CYII=', 'base64')
  const files = terminalImages([{ name: '图.png', bytes }])
  outbox.enqueue(target, 'source-a', '原始任务 [Image #1]', files)
  outbox.enqueue(target, 'source-b', '另一个原始任务')
  outbox.enqueue(target, 'remaining', '继续留在终端')
  outbox.changeComment(target, 'source-a', 'source-note', 'create', { remark: '保留这条批注', tag: '提醒' }, admin.name)
  const originals = plans.capture(target)
  const groups = [{ ids: ['source-a', 'source-b'], task: '独立并行任务' }]
  const result = plans.apply(target, thread, originals, ['remaining'], groups, admit)
  assert.equal(typeof result, 'object')
  if (typeof result !== 'object') assert.fail('应建立并行会话')
  const child = result.branches[0]!.session
  assert.equal(result.branches.length, 1)
  assert.deepEqual(outbox.list(target).map(row => row.id), ['remaining'])
  outbox.enqueue(target, 'source-a', '原始任务 [Image #1]', files)
  assert.deepEqual(outbox.list(target).map(row => row.id), ['remaining'])
  assert.deepEqual(plans.apply(target, thread, originals, ['remaining'], groups, admit), { moved: 0, branches: [] })
  await outbox.tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /继续留在终端/)

  const conversation = repo.conversation(child, admin)
  const queued = conversation.queue[0]!
  assert.equal(conversation.session.cwd, cwd)
  assert.equal(conversation.session.model, 'test-model')
  assert.equal(conversation.session.supplier, 'test-supplier')
  assert.equal(conversation.session.effort, 'high')
  assert.equal(repo.folderSource(conversation.session.folder), 'automatic')
  assert.equal(repo.canReadSession(child, other), false)
  assert.throws(() => repo.conversation(child, other), { status: 404 })
  assert.equal(repo.overview(false, other).sessions.length, 0)
  assert.deepEqual(queued.planSources, [
    { id: 'source-a', text: '原始任务 [Image #1]', files: ['图.png'] },
    { id: 'source-b', text: '另一个原始任务' },
  ])
  assert.deepEqual(Buffer.from(repo.attachment(queued.attachments![0]!.id, admin)!.bytes), bytes)
  assert.equal(repo.attachment(queued.attachments![0]!.id, other), undefined)
  assert.equal(repo.listComments(child, queued.id, 0, admin).items[0]?.remark, '保留这条批注')
  const admitted = repo.claim()!
  assert.deepEqual({ ...admitted.target }, child)
  assert.equal(admitted.item.text, '独立并行任务')
  assert.equal(admitted.item.effort, 'high')
  repo.settle(child, admitted.item.id, { model: 'test-model', nativeId: 'branch-native-id', text: '已完成' })
  assert.equal(repo.conversation(child, admin).session.archived, true)
  assert.equal(repo.archivePage(0, {}, admin).sessions[0]?.id, child.id)
  assert.equal(repo.archivePage(0, {}, other).sessions.length, 0)
  assert.equal(repo.listComments(child, queued.id, 0, admin).items[0]?.remark, '保留这条批注')
})

test('stale or ineligible terminal groups do not consume the source and write errors roll back admission', t => {
  const { repo, plans, outbox, admit } = fixture()
  t.after(() => repo.close())
  outbox.enqueue(target, 'first-task', '第一条')
  outbox.enqueue(target, 'second-task', '第二条')
  outbox.setPauseControl(target, 'pause', null, false)
  outbox.enqueue(target, 'last-task', '暂停之后')
  const originals = plans.capture(target)
  assert.deepEqual(plans.apply(target, thread, originals, [], [{ ids: ['first-task', 'last-task'], task: '跨暂停器' }], admit),
    { moved: 0, branches: [] })
  outbox.editMessage(target, 'second-task', 'branch-editor', 'start')
  outbox.editMessage(target, 'second-task', 'branch-editor', 'save', { text: '修改后的第二条', retain: [], files: [] })
  const groups = [{ ids: ['first-task', 'second-task'], task: '建立新任务' }]
  assert.deepEqual(plans.apply(target, thread, originals, ['last-task'], groups, admit), { moved: 0, branches: [] })
  plans.set(thread, { model: '', resource: '', effort: '' })
  const batch = plans.candidate(target, thread)!
  assert.throws(() => plans.settle(target, thread, batch.generation, batch.signature, ['last-task'], groups, (task, sources) => {
    admit!(task, sources)
    throw new Error('模拟分流中断')
  }), /模拟分流中断/)
  assert.equal(repo.overview().sessions.length, 0)
  assert.deepEqual(outbox.list(target).map(row => row.id), ['first-task', 'second-task', 'pause', 'last-task'])
  const settled = plans.settle(target, thread, batch.generation, batch.signature, ['last-task'], groups, admit)
  assert.equal(typeof settled === 'object' && settled.branches.length, 1)
  assert.equal(repo.overview().sessions.length, 1)
  assert.deepEqual(outbox.list(target).map(row => row.id), ['pause', 'last-task'])
  assert.equal(plans.settle(target, thread, batch.generation, batch.signature, ['last-task'], groups, admit), undefined)
})

test('a combined terminal branch above the attachment limit keeps both messages in the outbox', t => {
  const { repo, plans, outbox } = fixture()
  t.after(() => repo.close())
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const files = terminalImages(Array.from({ length: 6 }, (_, index) => ({ name: `file-${index}.gif`, bytes })))
  outbox.enqueue(target, 'images-first', '第一组图片', files)
  outbox.enqueue(target, 'images-second', '第二组图片', files)
  const result = plans.apply(target, thread, plans.capture(target), [], [{ ids: ['images-first', 'images-second'], task: '合并图片' }],
    () => assert.fail('超出附件上限的分组不能进入新会话'))
  assert.deepEqual(result, { moved: 0, branches: [] })
  assert.deepEqual(outbox.list(target).map(row => [row.id, row.images?.length]), [['images-first', 6], ['images-second', 6]])
})
