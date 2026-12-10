import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Repository } from '../server/repository.ts'
import { afterFailure, attemptPrompt } from '../server/native-recovery.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { nativeAttachmentBatches } from '../src/attachments.ts'

test('guidance records acceptance once and holds a missing receipt across workspace restart', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-steer-receipt-'))
  const path = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'guide-restart-proof' } as const
  const repo = new Repository(path)
  try {
    const folder = repo.createFolder('引导验收', target.ai)
    repo.submit('active', { draft: { ...target, folder: folder.id, parent: null } }, '原轮', [])
    assert.equal(repo.claim()?.item.id, 'active')
    repo.submit('accepted', { session: target }, '引导已确认', [])
    repo.submit('unknown', { session: target }, '引导未确认', [])
    assert.throws(() => repo.beginSteer(target, 'accepted', 'stale'), { status: 409 })
    assert.equal(repo.beginSteer(target, 'accepted', 'active').text, '引导已确认')
    assert.throws(() => repo.beginSteer(target, 'accepted', 'active'), { status: 409 })
    repo.finishSteer(target, 'accepted', 'accepted', 'active')
    repo.finishSteer(target, 'accepted', 'accepted', 'active')
    repo.beginSteer(target, 'unknown', 'active')
    repo.settle(target, 'active', { text: '原轮完成', model: 'fixture' })
  } finally { repo.close() }
  const reopened = new Repository(path)
  try {
    assert.deepEqual(reopened.conversation(target).messages.map(message => message.text), ['原轮', '引导已确认', '原轮完成'])
    assert.deepEqual(reopened.conversation(target).queue.map(item => [item.id, item.state]), [['unknown', 'uncertain']])
    assert.equal(reopened.claim(), undefined)
  } finally { reopened.close() }
})

test('a loop message can guide the running turn because it carries no runtime settings of its own', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-trigger-steer-'))
  const path = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'trigger-steer' } as const
  const repo = new Repository(path, false, false, true)
  try {
    const folder = repo.createFolder('循环引导', target.ai)
    repo.submit('active', { draft: { ...target, folder: folder.id, parent: null } }, '原轮', [])
    assert.equal(repo.claim()?.item.id, 'active')
    // 与接管环境一致：运行中的普通消息固定了原生运行设置。
    repo.db.prepare("UPDATE queue SET native_permission='danger-full-access',approval_actor='2',approval_shared=1 WHERE id='active'").run()
    repo.db.prepare("INSERT INTO queue_models (item,model,effort) VALUES ('active','fixture','high')").run()

    repo.saveSessionTrigger(target, 'loop', {
      label: '循环', message: '循环消息', event_template: '{reason}', observer: '', enabled: true,
      schedule: { kind: 'idle', seconds: 1800 },
    })
    assert.equal(repo.wakeSessionTrigger(target, 'loop', '现在执行').state, 'queued')
    const queued = repo.conversation(target).queue.find(item => item.text === '现在执行')!
    assert.equal(queued.supplier, undefined)
    assert.equal(queued.model, undefined)

    // 显式设置了不同运行强度的普通排队消息仍按原规则拒绝。
    repo.submit('different', { session: target }, '不同强度', [])
    repo.db.prepare("INSERT INTO queue_models (item,model,effort) VALUES ('different','fixture','low')").run()
    assert.throws(() => repo.beginSteer(target, 'different', 'active'),
      (error: { status?: number; message?: string }) => error.status === 409 && /同一运行设置/.test(error.message ?? ''))

    assert.equal(repo.beginSteer(target, queued.id, 'active').text, '现在执行')
    repo.finishSteer(target, queued.id, 'accepted', 'active')
    assert.equal(repo.conversation(target).queue.some(item => item.id === queued.id), false)
  } finally { repo.close() }
})

test('a live guide splits the streamed reply where it was accepted', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-steer-split-'))
  const path = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'steer-split-proof' } as const
  const repo = new Repository(path)
  try {
    const folder = repo.createFolder('引导位置', target.ai)
    repo.submit('active', { draft: { ...target, folder: folder.id, parent: null } }, '原请求', [])
    repo.claim()
    repo.submit('guide', { session: target }, '中途引导', [])
    repo.beginSteer(target, 'guide', 'active')
    repo.finishSteer(target, 'guide', 'accepted', 'active', '中断前的输出')
    // 运行器收尾：真实流式后缀先记下，最终答复只保存引导之后的部分。
    repo.saveSteerContinuation('active', '中断前的输出引导后的输出')
    repo.settle(target, 'active', { text: '中断前的输出引导后的输出', model: 'fixture' })
    assert.deepEqual(repo.conversation(target).messages.map(row => [row.role, row.text]), [
      ['user', '原请求'],
      ['assistant', '中断前的输出'],
      ['user', '中途引导'],
      ['assistant', '引导后的输出'],
    ])
  } finally { repo.close() }
})

test('a reply settled without a streamed suffix drops the prefix already shown above the guide', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-steer-prefix-'))
  const path = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'steer-prefix-proof' } as const
  const repo = new Repository(path)
  try {
    const folder = repo.createFolder('引导前缀', target.ai)
    repo.submit('active', { draft: { ...target, folder: folder.id, parent: null } }, '原请求', [])
    repo.claim()
    repo.submit('guide', { session: target }, '中途引导', [])
    repo.beginSteer(target, 'guide', 'active')
    repo.finishSteer(target, 'guide', 'accepted', 'active', '中断前的输出')
    repo.settle(target, 'active', { text: '中断前的输出引导后的输出', model: 'fixture' })
    assert.deepEqual(repo.conversation(target).messages.map(row => row.text),
      ['原请求', '中断前的输出', '中途引导', '引导后的输出'])
  } finally { repo.close() }
})

test('interrupt guidance waits for confirmed exit, survives reopening and leaves pause and controls intact', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-interrupt-guide-'))
  for (const stopped of [false, true]) {
    const path = join(scratch.path, `workspace-${stopped}.sqlite`)
    const target = { ai: 'codex', id: 'interrupt-proof' } as const
    const repo = new Repository(path, false, false, true)
    try {
      const folder = repo.createFolder('中断引导', target.ai)
      repo.submit('original', { draft: { ...target, folder: folder.id, parent: null } }, '原请求', [])
      const running = repo.claim()!
      repo.saveNativeAttempt('original', { ...running.attempt!, nativeId: 'native-interrupt-proof', accepted: true })
      repo.setQueuePaused(target, true)
      repo.addQueueControl(target, 'pause', { kind: 'pause', resumeAt: null })
      repo.submit('earlier', { session: target }, '普通排队', [])
      repo.submit('selected', { session: target }, '优先引导', [])
      repo.beginSteer(target, 'selected', 'original', undefined, true)
      assert.equal(repo.claim(), undefined)
      assert.equal(repo.conversation(target).queue.find(row => row.id === 'selected')?.deliveryEvidence, undefined)
      if (stopped) repo.finishInterruptGuide(target, 'original', undefined, '中断前进度')
    } finally { repo.close() }

    const reopened = new Repository(path, false, false, true)
    try {
      const view = reopened.conversation(target)
      assert.equal(view.queuePaused, true)
      assert.equal(reopened.applyNextQueueControl(), undefined)
      if (!stopped) {
        assert.deepEqual(view.queue.map(row => [row.id, row.state]),
          [['original', 'uncertain'], ['pause', 'pending'], ['earlier', 'pending'], ['selected', 'pending']])
        assert.equal(reopened.claim(), undefined)
        continue
      }
      assert.match(view.messages.at(-1)!.text, /中断前进度.*本轮已中断/s)
      const priority = reopened.claim(Date.now(), ['codex:interrupt-proof'])!
      assert.equal(priority.item.id, 'selected')
      assert.equal(priority.attempt?.nativeId, 'native-interrupt-proof')
      const now = Date.now(), dueAt = now + 500
      reopened.deferNativeAttempt(priority.item.id, { ...priority.attempt!, dueAt }, '等待重试')
      assert.equal(reopened.claim(now), undefined)
      assert.equal(reopened.nextAttemptAt(), dueAt)
      const retry = reopened.claim(dueAt)!
      assert.equal(retry.item.id, 'selected')
      reopened.settle(target, retry.item.id, { text: '引导完成', model: 'fixture' })
      assert.deepEqual(reopened.conversation(target).queue.map(row => row.id), ['pause', 'earlier'])
      assert.equal(reopened.claim(), undefined)
    } finally { reopened.close() }
  }
})

test('the previous guide schema upgrades without losing a queued guide or letting later guides pass a delayed retry', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-ordered-guides-'))
  const path = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'ordered-guides' } as const
  const open = () => new Repository(path, false, false, true)
  const original = open()
  try {
    const folder = original.createFolder('引导顺序', target.ai)
    original.submit('ordinary', { draft: { ...target, folder: folder.id, parent: null } }, '普通消息', [])
    original.setQueuePaused(target, true)
    original.submit('prior-guide', { session: target }, '第一条引导', [])
  } finally { original.close() }

  const previous = new DatabaseSync(path)
  try {
    previous.exec(`BEGIN IMMEDIATE;
      DROP TABLE queue_interrupt_guides;
      CREATE TABLE queue_interrupt_guides (
        session TEXT PRIMARY KEY REFERENCES sessions(key),
        item TEXT NOT NULL UNIQUE REFERENCES queue(id) ON DELETE CASCADE,
        interrupted TEXT
      );
      INSERT INTO queue_interrupt_guides (session,item) SELECT session,id FROM queue WHERE id='prior-guide';
      COMMIT;`)
  } finally { previous.close() }

  const now = Date.now(), dueAt = now + 2000
  const upgraded = open()
  try {
    upgraded.submit('later-guide', { session: target }, '第二条引导', [])
    upgraded.db.prepare('INSERT INTO queue_interrupt_guides (session,item) SELECT session,id FROM queue WHERE id=?').run('later-guide')
    assert.deepEqual(upgraded.conversation(target).queue.filter(item => item.priorityGuide).map(item => item.id),
      ['prior-guide', 'later-guide'])
    const first = upgraded.claim(now)!
    assert.equal(first.item.id, 'prior-guide')
    upgraded.deferNativeAttempt(first.item.id, { ...first.attempt!, dueAt }, '等待续接')
  } finally { upgraded.close() }

  const restarted = open()
  try {
    assert.equal(restarted.claim(dueAt - 1), undefined)
    assert.equal(restarted.nextAttemptAt([], now), dueAt)
    assert.equal(restarted.claim(dueAt)?.item.id, 'prior-guide')
    assert.equal(restarted.claim(dueAt), undefined)
    restarted.settle(target, 'prior-guide', { text: '第一条完成', model: 'fixture' })
    assert.equal(restarted.claim(dueAt)?.item.id, 'later-guide')
    restarted.settle(target, 'later-guide', { text: '第二条完成', model: 'fixture' })
    const view = restarted.conversation(target)
    assert.equal(view.queuePaused, true)
    assert.deepEqual(view.queue.map(item => item.id), ['ordinary'])
    assert.equal(restarted.claim(dueAt), undefined)
  } finally { restarted.close() }
})

test('fresh handoff retains only confirmed guidance and its attachment batches after restore', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-guide-snapshot-'))
  const source = join(scratch.path, 'source')
  const snapshot = join(scratch.path, 'snapshot')
  const candidate = join(scratch.path, 'candidate')
  const database = databaseName('native')
  const target = { ai: 'codex', id: 'guide-snapshot' } as const
  mkdirSync(source)
  const repo = new Repository(join(source, database), false, false, true)
  try {
    const folder = repo.createFolder('引导快照', target.ai)
    repo.submit('original', { draft: { ...target, folder: folder.id, parent: null } }, '原请求', [])
    const active = repo.claim()!
    const sameThread = { ...active.attempt!, nativeId: 'native-guide', accepted: true }
    repo.saveNativeAttempt('original', sameThread)
    for (const [id, letter] of [['first', 'A'], ['second', 'B'], ['unknown', 'C']]) {
      repo.submit(id, { session: target }, id, [{
        name: id + '.txt', type: 'text/plain', bytes: Buffer.alloc(80 * 1024, letter),
      }])
      repo.beginSteer(target, id, 'original')
      repo.finishSteer(target, id, id === 'unknown' ? 'unknown' : 'accepted', 'original')
    }
    assert.equal(attemptPrompt(sameThread, '原请求', 'first').attach, false)
    assert.doesNotMatch(attemptPrompt(sameThread, '原请求', 'first').prompt, /first/)
    const context = repo.handoffContext(target, 'original', '原轮部分输出')
    assert.doesNotMatch(context, /first|second|unknown/)
    repo.deferNativeAttempt('original', afterFailure({ ...sameThread, context }, 'Session not found', Date.now(), 30, 3), '等待续接')
    const saved = await backupWorkspace('native', source, snapshot)
    assert.equal(saved.counts.queue_steered_messages, 2)
    const restored = await restoreWorkspace(snapshot, candidate)
    assert.equal(restored.counts.queue_steered_messages, 2)
    repo.claim(Date.now() + 1000)
    repo.settle(target, 'original', { text: '已完成', model: 'fixture' })
    assert.deepEqual(repo.handoffGuidance(target, 'original'), [])
    assert.deepEqual(repo.conversation(target).messages.map(row => row.text), ['原请求', 'first', 'second', '已完成'])
  } finally { repo.close() }

  const restored = new Repository(join(candidate, database), false, false, true)
  try {
    const guides = restored.handoffGuidance(target, 'original')
    assert.deepEqual(guides.map(row => row.text), ['first', 'second'])
    assert.deepEqual(restored.handoffGuidance({ ...target, id: 'different-session' }, 'original'), [])
    const attachments = nativeAttachmentBatches(target.ai, [], guides.map(row => row.files))
    assert.deepEqual(attachments.map(file => [file.name, file.bytes.byteLength, file.bytes[0]]),
      [['first.txt', 80 * 1024, 65], ['second.txt', 80 * 1024, 66]])
    assert.equal(restored.conversation(target).queue.find(row => row.id === 'unknown')?.state, 'uncertain')
  } finally { restored.close() }
})
