import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseQueuePlan, QueuePlanner, type QueuePlanRow } from '../server/queue-planner.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace, verifyWorkspace } from '../server/storage-snapshot.ts'
import { keyOf } from '../src/domain.ts'

const target = { ai: 'codex', id: 'batch-plan' } as const
const ids = Array.from({ length: 6 }, (_, index) => `queued-${index + 1}`)

function seed(repo: Repository, files: Parameters<Repository['submit']>[3] = []) {
  const owner = { id: 'owner', name: 'Owner', superuser: false }
  const reader = { id: 'reader', name: 'Reader', superuser: false }
  const folder = repo.createFolder('Batch plan', target.ai, owner)
  repo.replaceFolderPermissions(folder.id, { read: [reader.id], manage: [owner.id], edit: [] }, owner)
  ids.forEach((id, index) => repo.submit(id, { draft: index ? undefined : { ...target, folder: folder.id, parent: null },
    session: index ? target : undefined }, `任务 ${index + 1}`, index ? [] : files, owner))
  repo.addQueueControl(target, 'barrier', { kind: 'pause', resumeAt: null }, { anchor: ids[2]!, side: 'after' }, owner)
  return { owner, reader, folder }
}

test('planning explains its queue minimum in user terms for both manual and automatic modes', async () => {
  const repo = new Repository(':memory:', false, false, false, true)
  const planner = new QueuePlanner({ run: () => new Promise(() => {}) }, () => {})
  try {
    const { owner } = seed(repo)
    const { rows } = repo.captureQueuePlan(target, owner)
    assert.throws(() => planner.start(target, rows.slice(0, 4), {}),
      /AI 排程至少需要 5 条可编辑的排队消息，当前 4 条/)
    assert.throws(() => planner.start(target, rows.slice(0, 1), {}, { mode: 'automatic', settle: () => 0 }),
      /自动调度至少需要 2 条可编辑的排队消息，当前 1 条/)
  } finally { await planner.close(); repo.close() }
})

test('menu counts only the rows the planner will actually accept', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const { owner } = seed(repo)
    const view = repo.conversation(target, owner)
    const { rows } = repo.captureQueuePlan(target, owner)
    assert.equal(rows.length, ids.length)
    assert.equal(view.queue.filter(item => item.planEligible).length, rows.length)
    assert.equal(view.queue.find(item => item.id === 'barrier')?.planEligible, undefined)
  } finally { repo.close() }
})

test('planning reads a bounded recent exchange from its own session and requires edit access', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const { owner, reader, folder } = seed(repo)
    repo.removeQueued(target, 'barrier')
    const other = { ...target, id: 'other-session' }
    repo.submit('other-turn', { draft: { ...other, folder: folder.id, parent: null } }, '另一会话内容', [], owner)
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!
      assert.equal(repo.claim()?.item.id, id)
      repo.settle(target, id, { text: `回复 ${index + 1} ${'文'.repeat(800)}`, model: 'fixture' })
    }
    assert.equal(repo.claim()?.target.id, other.id)
    repo.settle(other, 'other-turn', { text: '另一会话回复', model: 'fixture' })
    assert.throws(() => repo.queuePlanHistory(target, reader))
    const recent = repo.queuePlanHistory(target, owner)
    assert.equal(recent.length, 8)
    assert.deepEqual(recent.filter(row => row.role === 'user').map(row => row.text), ['任务 3', '任务 4', '任务 5', '任务 6'])
    assert.ok(recent.filter(row => row.role === 'assistant').every(row => row.text.length === 700 && row.text.startsWith('回复')))
  } finally { repo.close() }
})

test('a merged branch retains source messages, comments, attachments and replay receipts within the source ACL', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const files = [{ name: 'note.txt', type: 'text/plain', bytes: Buffer.from('分支附件') }]
    const { owner, reader, folder } = seed(repo, files)
    const before = repo.conversation(target, owner)
    const attachment = before.queue[0]?.attachments?.[0]
    assert.ok(attachment)
    const comment = repo.saveComment(target, ids[0]!, { remark: '一起迁移', tag: '' }, undefined, owner)
    const companion = repo.saveComment(target, ids[1]!, { remark: '合并评论', tag: '' }, undefined, owner)
    repo.setQueuePaused(target, true, owner)
    const { rows } = repo.captureQueuePlan(target, owner)
    const result = parseQueuePlan(JSON.stringify({ order: ids.slice(2).reverse(), parallel: [{ ids: [ids[1], ids[0]], task: '独立分支' }] }), rows)
    assert.throws(() => parseQueuePlan(JSON.stringify({ order: ids.slice(0, 5), parallel: [{ ids: [ids[5]], task: '越过暂停器' }] }), rows))
    assert.throws(() => parseQueuePlan(JSON.stringify({ order: ids, parallel: [{ ids: [ids[0]], task: '重复' }] }), rows))
    const applied = repo.applyQueueBatch(target, rows, result.order, result.parallel, owner)
    const branch = applied.branches[0]
    assert.ok(branch)
    const child = repo.conversation(branch.session, reader)
    assert.deepEqual(child.session.parent, target)
    assert.equal(child.session.folder, folder.id)
    assert.equal(child.queuePaused, true)
    assert.deepEqual(child.queue.map(item => [item.id, item.text]), [[ids[0], '独立分支']])
    assert.deepEqual(child.queue[0]?.planSources, [
      { id: ids[0], text: '任务 1', files: ['note.txt'] },
      { id: ids[1], text: '任务 2' },
    ])
    assert.deepEqual(child.queue[0]?.attachments, [attachment])
    assert.deepEqual(new Set(repo.listComments(branch.session, ids[0]!, 0, owner).items.map(item => item.id)),
      new Set([comment!.id, companion!.id]))
    assert.deepEqual(Buffer.from(repo.attachment(attachment.id, reader)!.bytes), files[0]!.bytes)
    assert.equal(repo.submit(ids[0]!, { draft: { ...target, folder: folder.id, parent: null }, session: undefined }, '任务 1', files, owner).id, child.session.id)
    assert.equal(repo.submit(ids[1]!, { session: target }, '任务 2', [], owner).id, child.session.id)
    assert.equal(repo.applyQueueBatch(target, rows, result.order, result.parallel, owner).branches.length, 0)
    assert.equal(repo.claim(), undefined)
    repo.setQueuePaused(branch.session, false, owner)
    const job = repo.claim()
    assert.equal(job?.target.id, child.session.id)
    assert.equal(job?.item.text, '独立分支')
    repo.settle(branch.session, ids[0]!, { text: '单轮完成', model: 'fixture' })
    const completed = repo.conversation(branch.session, reader)
    assert.deepEqual(completed.messages.map(item => item.text), ['独立分支', '单轮完成'])
    assert.deepEqual(completed.messages[0]?.planSources, child.queue[0]?.planSources)
    assert.equal(repo.claim(), undefined)
  } finally { repo.close() }
})

test('workspace recovery preserves both transfers when a planned branch is split again', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-plan-transfer-'))
  const file = join(scratch.path, databaseName('demo'))
  const repo = new Repository(file, false, false, false, true)
  const attachment = { name: 'same.txt', type: 'text/plain', bytes: Buffer.from('first') }
  let childId: string, destinationId: string
  try {
    const { owner } = seed(repo, [attachment])
    const first = repo.captureQueuePlan(target, owner)
    const split = () => repo.applyQueueBatch(target, first.rows, ids.slice(2),
      [{ ids: ids.slice(0, 2), task: '第一层派生' }], owner).branches
    repo.db.exec(`CREATE TRIGGER fail_plan_move BEFORE UPDATE OF session ON queue
      WHEN OLD.session<>NEW.session BEGIN SELECT RAISE(ABORT,'fixture transfer failure'); END`)
    assert.throws(split, /fixture transfer failure/)
    assert.equal(repo.db.prepare('SELECT COUNT(*) AS count FROM queue_plan_transfers').get()?.count, 0)
    assert.equal(repo.conversation(target, owner).queue[0]?.id, ids[0])
    repo.db.exec('DROP TRIGGER fail_plan_move')
    const [branch] = split()
    assert.ok(branch)
    childId = keyOf(branch.session)
    const extra = 'queue-transfer-extra'
    repo.submit(extra, { session: branch.session }, '后续任务',
      [{ ...attachment, bytes: Buffer.from('second') }], owner)
    const second = repo.captureQueuePlan(branch.session, owner)
    const [nested] = repo.applyQueueBatch(branch.session, second.rows, [],
      [{ ids: [ids[0]!, extra], task: '第二层派生' }], owner).branches
    assert.ok(nested)
    destinationId = keyOf(nested.session)
  } finally { repo.close() }
  const backup = join(scratch.path, 'backup')
  const restored = join(scratch.path, 'restored')
  assert.equal((await backupWorkspace('demo', scratch.path, backup)).counts.queue_plan_transfers, 2)
  assert.equal((await verifyWorkspace(backup)).counts.queue_plan_transfers, 2)
  await restoreWorkspace(backup, restored)
  const restoredFile = join(restored, databaseName('demo'))
  const db = new DatabaseSync(restoredFile)
  let originalFingerprint: string, originalAttachment: string
  try {
    const branches = db.prepare('SELECT destination,source,task,inputs FROM queue_plan_transfers ORDER BY rowid').all()
    assert.deepEqual(branches.map(row => [row.destination, row.source, row.task]), [
      [childId, keyOf(target), '第一层派生'], [destinationId, childId, '第二层派生'],
    ])
    const previous = JSON.parse(String(branches[0]!.inputs))
    const current = JSON.parse(String(branches[1]!.inputs))
    assert.deepEqual(previous.map((row: { text: string }) => row.text), ['任务 1', '任务 2'])
    assert.deepEqual(current.map((row: { text: string }) => row.text), ['第一层派生', '后续任务'])
    assert.equal(current[0].prior, childId)
    assert.equal(current[0].fingerprint, previous[0].fingerprint)
    assert.notEqual(current[0].attachments[0].id, current[1].attachments[0].id)
    assert.equal(current[0].attachments[0].sha256, previous[0].attachments[0].sha256)
    assert.notEqual(current[0].attachments[0].sha256, current[1].attachments[0].sha256)
    originalFingerprint = current[0].fingerprint
    originalAttachment = current[0].attachments[0].id
    db.prepare("UPDATE queue_plan_transfers SET inputs=json_set(inputs,'$[0].fingerprint','wrong') WHERE destination=?").run(destinationId)
  } finally { db.close() }
  await assert.rejects(backupWorkspace('demo', restored, join(scratch.path, 'wrong')), /排程分支原始回执或来源链不一致/)
  const corruptedFile = new DatabaseSync(restoredFile)
  try {
    corruptedFile.prepare("UPDATE queue_plan_transfers SET inputs=json_set(inputs,'$[0].fingerprint',?) WHERE destination=?")
      .run(originalFingerprint, destinationId)
    corruptedFile.prepare('UPDATE attachments SET bytes=? WHERE id=?').run(Buffer.from('wrong'), originalAttachment)
  } finally { corruptedFile.close() }
  await assert.rejects(backupWorkspace('demo', restored, join(scratch.path, 'wrong-file')), /排程分支原始附件摘要不一致/)
})

test('an editing lease or newly inserted control prevents moving the entire group', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const { owner } = seed(repo)
    const { rows } = repo.captureQueuePlan(target, owner)
    repo.beginQueueEdit(target, ids[1]!, owner)
    const group = [ { ids: ids.slice(0, 2), task: '独立分支' } ]
    assert.equal(repo.applyQueueBatch(target, rows, ids.slice(2), group, owner).branches.length, 0)
    assert.deepEqual(repo.conversation(target, owner).queue.map(item => item.id), [...ids.slice(0, 3), 'barrier', ...ids.slice(3)])
    const control = repo.captureQueuePlan(target, owner)
    repo.addQueueControl(target, 'front-barrier', { kind: 'pause', resumeAt: null }, { anchor: ids[0]!, side: 'before' }, owner)
    assert.equal(repo.applyQueueBatch(target, control.rows, ids.slice(1), [{ ids: ids.slice(0, 1), task: '旧建议' }], owner).branches.length, 0)
  } finally { repo.close() }
})

test('a proposed merge keeps originals queued when message settings or attachment totals conflict', () => {
  const repo = new Repository(':memory:')
  try {
    const first = ids[0]!, second = ids[1]!, third = ids[2]!
    const files = Array.from({ length: 6 }, (_, index) => ({
      name: `file-${index}.txt`, type: 'text/plain', bytes: Buffer.from('原附件'),
    }))
    const opts = { requested: 'model-a', allowed: ['model-a', 'model-b'] }
    repo.submit(first, { draft: { ...target, folder: 'default', parent: null } }, '任务一', files, undefined, opts)
    repo.submit(second, { session: target }, '任务二', [], undefined, { ...opts, requested: 'model-b' })
    repo.submit(third, { session: target }, '任务三', files, undefined, opts)
    const { rows } = repo.captureQueuePlan(target)
    const combine = (ids: string[], order: string[]) =>
      repo.applyQueueBatch(target, rows, order, [{ ids, task: '尝试合并' }])
    assert.deepEqual(combine([first, second], [third]).branches, [])
    assert.deepEqual(combine([first, third], [second]).branches, [])
    assert.deepEqual(repo.conversation(target).queue.map(row => [row.id, row.attachments?.length]),
      [[first, 6], [second, 0], [third, 6]])
  } finally { repo.close() }
})

test('plan only reorders unchanged eligible slots and cannot cross a pause, edit or new item', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const { owner, reader } = seed(repo)
    assert.throws(() => repo.captureQueuePlan(target, reader))
    const { rows } = repo.captureQueuePlan(target, owner)
    assert.equal(rows.length, 6)
    const originalOrder = [...ids].reverse()
    const plan = parseQueuePlan(JSON.stringify({ order: originalOrder, summary: '先做依赖', reasons: { 'queued-3': '第三条是前置' } }), rows)
    assert.deepEqual(plan.order, ['queued-3', 'queued-2', 'queued-1', 'queued-6', 'queued-5', 'queued-4'])
    assert.throws(() => parseQueuePlan(JSON.stringify({ order: ['foreign', ...originalOrder.slice(1)] }), rows))
    const edit = repo.beginQueueEdit(target, 'queued-2', owner)
    repo.saveQueueEdit(target, 'queued-2', edit.token, { text: '已编辑', retain: [], files: [] }, owner)
    repo.submit('later', { session: target }, '新入队', [], owner)
    assert.throws(() => repo.applyQueuePlan(target, rows, plan.order, reader))
    assert.equal(repo.applyQueuePlan(target, rows, plan.order, owner), 2)
    assert.deepEqual(repo.conversation(target, owner).queue.map(item => item.id),
      ['queued-1', 'queued-2', 'queued-3', 'barrier', 'queued-6', 'queued-5', 'queued-4', 'later'])
    assert.equal(repo.applyQueuePlan(target, rows, plan.order, owner), 0)
  } finally { repo.close() }
})

test('planner rejects stale, invalid and canceled work without applying a proposal', async () => {
  const repo = new Repository(':memory:', false, false, false, true)
  let complete!: (result: { text: string; model: string }) => void
  const planner = new QueuePlanner({ run: () => new Promise(resolve => { complete = resolve }) }, () => {})
  try {
    const { owner } = seed(repo)
    const { rows } = repo.captureQueuePlan(target, owner)
    const first = planner.start(target, rows, {})
    assert.throws(() => planner.start(target, rows, {}))
    await Promise.resolve()
    planner.dismiss(target, first.id)
    complete({ text: JSON.stringify({ order: ids }), model: 'fixture' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(planner.view(target), undefined)
    const second = planner.start(target, rows, {})
    await Promise.resolve()
    complete({ text: JSON.stringify({ order: [...ids.slice(1), ids.at(-1)] }), model: 'fixture' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(planner.view(target)?.state, 'failed')
    assert.throws(() => planner.apply(target, first.id, () => assert.fail('applied stale plan')))
    assert.throws(() => planner.apply(target, second.id, () => assert.fail('applied invalid plan')))
    assert.deepEqual(repo.captureQueuePlan(target, owner).rows.map(item => item.id), ids)
  } finally { await planner.close(); repo.close() }
})

test('immediate planning only commits valid results and checks the initiating user again', async () => {
  const repo = new Repository(':memory:', false, false, false, true)
  let complete!: (result: { text: string; model: string }) => void
  const planner = new QueuePlanner({ run: () => new Promise(resolve => { complete = resolve }) }, () => {})
  try {
    const { owner, reader: editor, folder } = seed(repo)
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [editor.id], read: [] }, owner)
    const { rows } = repo.captureQueuePlan(target, editor)
    const execution = { mode: 'immediate' as const, apply: (captured: readonly QueuePlanRow[], order: readonly string[]) =>
      repo.applyQueuePlan(target, captured, order, editor) }
    planner.start(target, rows, {}, execution)
    await Promise.resolve()
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [], read: [editor.id] }, owner)
    const result = { text: JSON.stringify({ order: [...ids].reverse() }), model: 'fixture' }
    complete(result)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(planner.view(target)?.state, 'failed')
    assert.deepEqual(repo.captureQueuePlan(target, owner).rows.map(item => item.id), ids)

    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [editor.id], read: [] }, owner)
    const started = planner.start(target, rows, {}, execution)
    await Promise.resolve()
    repo.beginQueueEdit(target, ids[1]!, editor)
    complete(result)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual({ state: planner.view(target)?.state, moved: planner.view(target)?.moved }, { state: 'applied', moved: 2 })
    assert.deepEqual(repo.conversation(target, owner).queue.map(item => item.id),
      ['queued-1', 'queued-2', 'queued-3', 'barrier', 'queued-6', 'queued-5', 'queued-4'])
    assert.equal(planner.apply(target, started.id, () => assert.fail('applied twice')).moved, 2)
  } finally { await planner.close(); repo.close() }
})

test('automatic scheduling is durable, fences changed batches and records a failed attempt without holding delivery', () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-auto-plan-'))
  const path = join(scratch.path, 'store.sqlite')
  let repo = new Repository(path, false, false, false, true)
  try {
    const { owner, reader } = seed(repo)
    assert.throws(() => repo.setAutoQueuePlan(target, true, reader))
    repo.setAutoQueuePlan(target, true, owner)
    const [first] = repo.autoQueuePlans()
    assert.ok(first)
    assert.deepEqual(first.rows.map(item => item.id), ids.slice(0, 3))
    const held = ['codex/batch-plan']
    assert.equal(repo.claim(Date.now(), held), undefined)
    assert.equal(repo.nextAttemptAt(held), undefined)

    const edit = repo.beginQueueEdit(target, 'queued-2', owner)
    repo.saveQueueEdit(target, 'queued-2', edit.token, { text: '已改动', retain: [], files: [] }, owner)
    assert.equal(repo.settleAutoQueuePlan(target, first.generation, first.signature, first.head, [...ids.slice(0, 3)].reverse()), undefined)
    const [changed] = repo.autoQueuePlans()
    assert.ok(changed)
    assert.notEqual(changed.signature, first.signature)
    assert.equal(repo.settleAutoQueuePlan(target, changed.generation, changed.signature, changed.head), 0)
    assert.deepEqual(repo.autoQueuePlans(), [])
    repo.close()
    const previous = new DatabaseSync(path)
    try { previous.exec('ALTER TABLE queue_autoplan DROP COLUMN settings') } finally { previous.close() }
    repo = new Repository(path, false, false, false, true)
    assert.equal(repo.conversation(target, owner).queueAutoPlan, true)
    assert.deepEqual(repo.autoQueuePlans(), [])
    const claimed = repo.claim()
    assert.equal(claimed?.item.id, 'queued-1')
    const [next] = repo.autoQueuePlans()
    assert.ok(next)
    assert.equal(repo.settleAutoQueuePlan(target, next.generation, next.signature, next.head, ['queued-3', 'queued-2']), 2)
    assert.deepEqual(repo.autoQueuePlans(), [])
    assert.deepEqual(repo.conversation(target, owner).queue.map(item => item.id),
      ['queued-1', 'queued-3', 'queued-2', 'barrier', 'queued-4', 'queued-5', 'queued-6'])
  } finally { repo.close(); scratch.remove() }
})

test('automatic splitting settles the source snapshot and leaves a new independent lane', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const { owner } = seed(repo)
    repo.setAutoQueuePlan(target, true, owner)
    const [next] = repo.autoQueuePlans()
    assert.ok(next)
    const result = repo.settleAutoQueueBatch(target, next.generation, next.signature, next.head,
      ['queued-3'], [{ ids: ['queued-1', 'queued-2'], task: '合并后的独立任务' }])
    const branch = result?.branches[0]
    assert.ok(branch)
    assert.deepEqual(repo.autoQueuePlans(), [])
    const job = repo.claim()
    assert.equal(job?.target.id, branch.session.id)
    assert.equal(job?.item.text, '合并后的独立任务')
    assert.equal(repo.claim()?.item.id, 'queued-3')
    assert.deepEqual(repo.conversation(branch.session, owner).messages[0]?.planSources?.map(item => item.id), ['queued-1', 'queued-2'])
  } finally { repo.close() }
})
