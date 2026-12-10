import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { LegacyTerminalHandoff } from '../server/legacy-terminal-handoff.ts'
import { readLegacyTerminalStream, stageLegacyTerminalOutbox } from '../server/legacy-terminal-source.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, restoreWorkspace } from '../server/storage-snapshot.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalImageFiles, terminalImages } from '../server/terminal-images.ts'
import { projectTerminalModelSettings } from '../server/terminal-model-control.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { TerminalQueuePlans } from '../server/terminal-queue-plans.ts'
import { TerminalHistory } from '../server/terminal-history.ts'

const target = { ai: 'claude-code', id: 'local-iterm-12345678-1234-1234-1234-123456789abc' } as const

test('terminal plans respect controls, edits and native thread changes', async () => {
  using db = new DatabaseSync(':memory:')
  const thread = 'plan-native-thread'
  const writes: string[] = []
  const live = {
    async checkpoint() { return { thread, offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const history = new TerminalHistory(db)
  const remember = (native: string) => history.remember({ ...target, name: '排程终端', folder: 'local-claude-terminals', parent: null,
    status: 'idle', liveTerminal: 'iterm2', updatedAt: Date.now(), archived: false, memoCount: 0, queueCount: 0 }, native)
  remember(thread)
  const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
  const plans = new TerminalQueuePlans(db)
  outbox.enqueue(target, 'plan-a', '任务一')
  outbox.enqueue(target, 'plan-b', '任务二')
  outbox.setPauseControl(target, 'plan-pause', null, false)
  outbox.enqueue(target, 'plan-c', '暂停后的任务')
  outbox.enqueue(target, 'plan-guide', '不中断的引导', [], undefined, true)
  plans.set(thread, { model: 'existing-model', resource: 'existing-supplier', effort: 'high' })
  const batch = plans.candidate(target, thread)!
  assert.deepEqual(batch.rows.map(row => [row.id, row.segment]), [['plan-a', 0], ['plan-b', 0], ['plan-c', 1]])
  await outbox.tick(undefined, new Set(), planTarget => plans.waiting(planTarget))
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /不中断的引导/)
  outbox.editMessage(target, 'plan-b', 'plan-editor', 'start')
  assert.equal(plans.settle(target, thread, batch.generation, batch.signature, ['plan-b', 'plan-a']), undefined)
  outbox.editMessage(target, 'plan-b', 'plan-editor', 'save', { text: '修订过的任务', retain: [], files: [] })
  const fresh = plans.candidate(target, thread)!
  assert.deepEqual(plans.settle(target, thread, fresh.generation, fresh.signature, ['plan-c', 'plan-b', 'plan-a']), 2)
  assert.deepEqual(outbox.list(target).map(row => row.id), ['plan-b', 'plan-a', 'plan-pause', 'plan-c', 'plan-guide'])
  assert.equal(new TerminalQueuePlans(db).candidate(target, thread), undefined)
  const manual = plans.capture(target)
  assert.equal(plans.apply(target, thread, manual, ['plan-c', 'plan-b', 'plan-a']), 0)
  remember('successor-thread')
  assert.throws(() => plans.apply(target, thread, manual, ['plan-a', 'plan-b', 'plan-c']), { status: 409 })
  assert.equal(plans.settings('successor-thread').settings, null)
})

test('terminal autoplan holds an input when the queue grows during a dispatch checkpoint', async () => {
  using db = new DatabaseSync(':memory:')
  const thread = 'plan-overlap-thread'
  new TerminalHistory(db).remember({ ...target, name: '排程竞争验证', folder: 'local-claude-terminals', parent: null,
    status: 'idle', liveTerminal: 'iterm2', updatedAt: 1, archived: false, memoCount: 0, queueCount: 0 }, thread)
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const checkpoint = new Promise<void>(resolve => { release = resolve })
  const writes: string[] = []
  const outbox = new TerminalOutbox(db, new TerminalDelivery(db), {
    async checkpoint() { entered(); await checkpoint; return { thread, offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  })
  const plans = new TerminalQueuePlans(db)
  plans.set(thread, { model: '', resource: '', effort: '' })
  outbox.enqueue(target, 'only-first', '原本只有这条')
  const tick = () => outbox.tick(undefined, new Set(), session => plans.waiting(session))
  const old = tick()
  await reading
  try { outbox.enqueue(target, 'new-second', '需要先处理的第二条') } finally { release() }
  await old
  assert.equal(writes.length, 0)
  const latest = plans.candidate(target, thread)!
  assert.equal(plans.settle(target, thread, latest.generation, latest.signature, ['new-second', 'only-first']), 2)
  await tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /需要先处理的第二条/)
})

test('terminal edit protects the pending send and keeps the original submission identity', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-edit-'))
  using db = new DatabaseSync(join(scratch.path, 'terminal.sqlite'))
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const original = terminalImages([{ name: '删掉.gif', bytes }, { name: '保留.gif', bytes }])
  const added = terminalImages([{ name: '新附件.gif', bytes }])
  const text = '旧正文 [Image #1] [Image #2]'
  let checkpointReached!: () => void
  let finishCheckpoint!: () => void
  const reached = new Promise<void>(resolve => { checkpointReached = resolve })
  const hold = new Promise<void>(resolve => { finishCheckpoint = resolve })
  const writes: string[] = []
  const live = {
    async checkpoint() { checkpointReached(); await hold; return { thread: 'native-thread', offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db), live, Date.now, new TerminalImageFiles(scratch.path))
  const outbox = open()
  outbox.enqueue(target, 'editing-item', text, original)
  const staleTick = outbox.tick()
  await reached
  try { outbox.editMessage(target, 'editing-item', 'editor-token', 'start') }
  finally { finishCheckpoint() }
  await staleTick
  assert.deepEqual(writes, [])
  const reopened = open()
  await reopened.tick()
  assert.deepEqual(writes, [])
  assert.equal(reopened.list(target)[0]?.editToken, 'editor-token')
  assert.throws(() => reopened.editMessage(target, 'editing-item', 'different-token', 'start'), { status: 409 })
  assert.throws(() => reopened.editMessage(target, 'editing-item', 'editor-token', 'save', { text: '', retain: [], files: [] }),
    { status: 422 })
  assert.equal(reopened.list(target)[0]?.editToken, 'editor-token')
  reopened.editMessage(target, 'editing-item', 'editor-token', 'cancel')
  assert.equal(reopened.list(target)[0]?.text, text)
  reopened.editMessage(target, 'editing-item', 'fresh-editor', 'start')
  assert.throws(() => reopened.editMessage(target, 'editing-item', 'editor-token', 'cancel'), { status: 409 })
  reopened.editMessage(target, 'editing-item', 'fresh-editor', 'save', { text: '新正文 [Image #2]', retain: [1], files: added })
  reopened.enqueue(target, 'editing-item', text, original)
  assert.throws(() => reopened.enqueue(target, 'editing-item', '其他消息'), { status: 409 })
  assert.partialDeepStrictEqual(reopened.list(target), [{ id: 'editing-item', text: '新正文 [Image #1]', images: ['保留.gif', '新附件.gif'] }])
  await reopened.tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /新正文/)
  assert.equal(db.prepare("SELECT state FROM terminal_deliveries WHERE id='terminal-queue:editing-item:1'").get()?.state, 'delivered')
})

test('terminal order persists and a displaced head cannot dispatch from a stale checkpoint', async () => {
  using db = new DatabaseSync(':memory:')
  let reached!: () => void
  let release!: () => void
  const checkpointReached = new Promise<void>(resolve => { reached = resolve })
  const continueCheckpoint = new Promise<void>(resolve => { release = resolve })
  let hold = true
  const writes: string[] = []
  const live = {
    async checkpoint() {
      if (hold) { reached(); await continueCheckpoint }
      return { thread: 'native-thread', offset: 0, idle: true }
    },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db), live)
  const outbox = open()
  outbox.enqueue(target, 'first-input', '原队首')
  outbox.enqueue(target, 'second-input', '新队首')
  const ticking = outbox.tick()
  await checkpointReached
  try { outbox.move(target, 'second-input', { anchor: 'first-input', side: 'before' }) }
  finally { hold = false; release() }
  await ticking
  assert.deepEqual(writes, [])
  const reopened = open()
  assert.throws(() => reopened.setPauseControl(target, 'stale-control', null, false,
    { anchor: 'missing', side: 'before' }), { status: 409 })
  reopened.setPauseControl(target, 'inserted-pause', null, false, { anchor: 'first-input', side: 'before' })
  reopened.setModelControl(target, 'inserted-model', { model: 'opus' }, false, { anchor: 'inserted-pause', side: 'after' })
  assert.deepEqual(reopened.list(target).map(item => item.id), ['second-input', 'inserted-pause', 'inserted-model', 'first-input'])
  await reopened.tick()
  assert.match(writes[0]!, /新队首/)
  assert.throws(() => reopened.move(target, 'inserted-model', { anchor: 'second-input', side: 'before' }), { status: 409 })
  assert.throws(() => reopened.move({ ...target, id: 'local-iterm-other' }, 'first-input',
    { anchor: 'inserted-pause', side: 'before' }), { status: 409 })
})

test('an edited guide waits while another ready terminal item can dispatch', async () => {
  using db = new DatabaseSync(':memory:')
  const writes: string[] = []
  const live = {
    async checkpoint() { return { thread: 'native-thread', offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
  outbox.enqueue(target, 'held-guide', '编辑中的引导', [], undefined, true)
  outbox.editMessage(target, 'held-guide', 'guide-editor', 'start')
  outbox.enqueue(target, 'ready-ordinary', '独立待发消息')
  await outbox.tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /独立待发消息/)
  assert.equal(outbox.list(target).find(item => item.id === 'held-guide')?.editToken, 'guide-editor')
})

test('the stopped server terminal queue binds once, retains FIFO and never auto-replays a prior input', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-server-terminal-'))
  const path = join(scratch.path, 'native.sqlite')
  const source = 'original-native-thread'
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const file = { path: 'uploads/旧图.gif', name: '旧图.gif', size: bytes.length, media_type: 'image/gif', tag: '[Image #3]' }
  const image = { status: 'captured', base64: bytes.toString('base64'), size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') }
  const item = (id: string, text: string, rest: object = {}, frames: object = {}) => {
    const row = { id, ai: 'claude-code', session_id: source, channel: 'terminal', kind: 'message',
      text, request_id: id + '-request', state: 'pending', steer: false, editing: false, sent_at: 0, record_offset: 0,
      control: {}, attachments: [], options: {}, ...rest }
    return { type: 'item', row, paused: true, receipt: { ...row, session_id: 'before-clear' },
      images: [], comments: [], delivery: null, ...frames }
  }
  const items = [
    item('first-item', '旧问题 [Image #3]', { attachments: [file] }, { images: [image] }),
    item('accepted-item', '已经提交的消息', { state: 'sent', sent_at: 800, record_offset: 12 },
      { delivery: { status: 'done', fingerprint: 'a'.repeat(64) } }),
    item('attempted-item', '有原偏移但缺输入回执', { record_offset: 42 }),
    item('model-item', '', { kind: 'model', control: { model: 'original-model' } }),
    item('last-item', '下一条普通消息'),
  ]
  const node = 'fixture-terminal', copyId = '1'.repeat(32)
  const stream = new Response([{ type: 'header', format: 'lingnet-terminal-outbox-v1', node, copyId },
    ...items, { type: 'end', items: items.length }].map(row => JSON.stringify(row) + '\n').join('')).body!
  new Repository(path).close()
  stageLegacyTerminalOutbox(path, await readLegacyTerminalStream(stream, node, copyId))
  let db = new DatabaseSync(path)
  let now = 1_000_000
  let acknowledged = false
  const writes: string[] = []
  const live = {
    async checkpoint() { return { thread: source, idle: true, offset: 42 } },
    async acknowledged() { return acknowledged },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db, () => now), live, () => now, new TerminalImageFiles(scratch.path))
  const resolve = async (sources: ReadonlySet<string>) => {
    assert.deepEqual([...sources], [source])
    return new Map([[source, target]])
  }
  try {
    let outbox = open()
    assert.deepEqual(await outbox.adoptLegacy(async () => new Map(), () => true), new Set())
    assert.deepEqual(outbox.list(target), [])
    let leaseOpen = true
    await outbox.adoptLegacy(async sources => {
      leaseOpen = false
      return resolve(sources)
    }, () => leaseOpen)
    assert.equal(outbox.waitingLegacySources().size, 1)
    outbox.enqueue(target, 'native-conflict', '先处理同一标签的原生队列冲突')
    const held = await outbox.adoptLegacy(resolve, () => true)
    assert.deepEqual([...held], [target.id])
    await outbox.tick(undefined, held)
    assert.deepEqual(writes, [])
    outbox.remove(target, 'native-conflict')
    assert.deepEqual(await outbox.adoptLegacy(resolve, () => true), new Set())
    db.exec(`UPDATE terminal_legacy_bindings SET controls_version=2;
      DELETE FROM terminal_queue_models WHERE item='model-item';
      UPDATE terminal_queue SET state='uncertain' WHERE id='model-item';
      UPDATE terminal_legacy_imports SET retryable=0,review='旧终端项需核对原始内容或操作' WHERE item='model-item';`)
    outbox = open()
    await outbox.adoptLegacy(async () => { assert.fail('upgrade must reuse the bound tab') }, () => true)
    assert.deepEqual(outbox.list(target).map(row => [row.id, row.state]), [
      ['first-item', 'pending'], ['accepted-item', 'uncertain'], ['attempted-item', 'uncertain'],
      ['model-item', 'pending'], ['last-item', 'pending'],
    ])
    assert.deepEqual(outbox.list(target)[0]?.images, [file.name])
    assert.equal(outbox.paused(target), true)
    assert.equal(outbox.legacyRecoveryBlocked(target), true)

    // The original browser address and id were recorded before /clear.
    const handoff = new LegacyTerminalHandoff(new URL('http://127.0.0.1:9'), async () => {
      assert.fail('a durable receipt must not need the terminal or the former server')
    }, outbox)
    const view = { id: '17', name: 'operator', superuser: true }
    const raw = { owner: view.id, text: '旧问题 [Image #3]', steer: false, replay: true, attachments: [file] }
    assert.deepEqual(await handoff.submit('before-clear', 'first-item', raw, view, {}, () => true), { state: 'queued' })
    await assert.rejects(handoff.submit(source, 'first-item', raw, view, {}, () => true), { status: 409 })
    await assert.rejects(handoff.submit('before-clear', 'first-item', { ...raw, text: '不同正文' }, view, {}, () => true), { status: 409 })

    outbox.pause(target, false)
    await outbox.tick()
    assert.deepEqual(writes, [], 'later old transport evidence prevents earlier new dispatch')
    outbox.review(target, 'accepted-item', true)
    now += 15_001
    await outbox.tick()
    assert.deepEqual(writes, [], 'a legacy write checkpoint without a receipt remains pending review')
    outbox.review(target, 'attempted-item', true)
    now += 15_001
    await outbox.tick()
    assert.equal(writes.length, 1)
    assert.match(writes[0]!, /旧问题/)
    assert.match(writes[0]!, /旧图\.gif/)
    assert.deepEqual(Buffer.from(db.prepare('SELECT bytes FROM terminal_queue_images WHERE item=?').get('first-item')?.bytes as Uint8Array), bytes)
    db.close()
    db = new DatabaseSync(path)
    outbox = open()
    await outbox.adoptLegacy(async () => { assert.fail('a bound source must not be resolved again') }, () => true)
    assert.equal(outbox.paused(target), false)
    assert.deepEqual(outbox.list(target).find(row => row.id === 'model-item')?.modelControl, { model: 'original-model' })
    await outbox.tick()
    assert.equal(writes.length, 1)
    acknowledged = true
    await outbox.tick()
    await outbox.tick()
    assert.equal(writes.length, 1)
    assert.equal(outbox.modelSettings(source), undefined)
    now += 15_001
    await outbox.tick()
    assert.deepEqual(outbox.modelSettings(source), { model: 'original-model' })
    assert.equal(writes.length, 1)
    await outbox.tick()
    assert.equal(writes.length, 2)
    assert.match(writes[1]!, /下一条普通消息/)

    const backup = join(scratch.path, 'backup'), restored = join(scratch.path, 'restored')
    const manifest = await backupWorkspace('native', scratch.path, backup)
    assert.equal(manifest.counts.terminal_legacy_bindings, 1)
    assert.equal(manifest.counts.terminal_legacy_imports, 5)
    await restoreWorkspace(backup, restored)
    db.close()
    db = new DatabaseSync(join(restored, 'native.sqlite'))
    outbox = open()
    await outbox.adoptLegacy(async () => { assert.fail('the backup already contains the tab binding') }, () => true)
    assert.deepEqual(outbox.list(target).map(row => [row.id, row.state]), [['last-item', 'uncertain']])
    assert.deepEqual(outbox.modelSettings(source), { model: 'original-model' })
    await outbox.tick()
    assert.equal(writes.length, 2)
  } finally { db.close() }
})

test('terminal model controls wait for idle, can be edited, and belong to the current native thread', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    let thread = 'native-one'
    let idle = false
    const live = { async checkpoint() { return { thread, idle, offset: 0 } }, async acknowledged() { return false },
      async write() { assert.fail('a model control must not type in the running Claude process') } }
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
    outbox.setModelControl(target, 'model-1', { model: 'sonnet', effort: 'high' }, false)
    outbox.setModelControl(target, 'model-1', { effort: 'high', model: 'sonnet' }, false)
    assert.throws(() => outbox.setModelControl(target, 'model-1', { model: 'opus' }, false), /编号已用于/)
    await outbox.tick()
    assert.equal(outbox.modelSettings(thread), undefined)
    idle = true
    outbox.pause(target, true)
    outbox.setModelControl(target, 'model-1', { model: 'opus', resource: 'primary' }, true)
    await outbox.tick()
    assert.equal(outbox.modelSettings(thread), undefined)
    outbox.pause(target, false)
    await outbox.tick()
    assert.deepEqual(outbox.modelSettings(thread), { model: 'opus', resource: 'primary' })
    assert.throws(() => outbox.setModelControl(target, 'model-1', { model: 'sonnet' }, true), /已执行或不存在/)
    outbox.setModelControl(target, 'model-2', { model: '' }, false)
    await outbox.tick()
    assert.deepEqual(outbox.modelSettings(thread), { model: '', resource: 'primary' })
    thread = 'native-two'
    assert.equal(outbox.modelSettings(thread), undefined)
    const otherTab = { ...target, id: 'local-iterm-other' }
    outbox.setModelControl(target, 'first-enqueued', { model: 'applied-last' }, false)
    outbox.pause(target, true)
    outbox.setModelControl(otherTab, 'second-enqueued', { model: 'applied-first' }, false)
    await outbox.tick()
    assert.deepEqual(outbox.modelSettings(thread), { model: 'applied-first' })
    outbox.pause(target, false)
    await outbox.tick()
    assert.deepEqual(projectTerminalModelSettings(db).find(row => row.session === thread)?.settings, { model: 'applied-last' })
  } finally { db.close() }
})

test('adopted and new guides bypass normal pauses, and a timed barrier expires without a terminal write', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-priority-'))
  const file = join(scratch.path, 'native.sqlite')
  const source = 'old-terminal'
  const node = 'terminal-fixture', copyId = 'c'.repeat(32)
  let now = 2_000_000
  const item = (id: string, values: object, comments: object[] = []) => {
    const row = { id, ai: 'claude-code', session_id: source, channel: 'terminal', kind: 'message',
      request_id: id + '-request', text: '', state: 'pending', steer: false, editing: false, sent_at: 0,
      record_offset: 0, control: {}, attachments: [], options: {}, ...values }
    return { type: 'item', row, receipt: row, paused: true, images: [], comments, delivery: null }
  }
  const barrier = 'pause-item'
  const guide = 'original-guide'
  const items = [
    item(barrier, { kind: 'pause', control: { resume_at: (now + 60_000) / 1000 } }),
    item('normal-item', { text: '普通跟进' }, [{ id: 'note-1', outbox_id: 'normal-item',
      remark: '原排队批注', tag: '核对', author: '原作者', created_at: 1000.125 }]),
    item(guide, { text: '忙碌时引导', steer: true }),
  ]
  const stream = new Response([{ type: 'header', format: 'lingnet-terminal-outbox-v1', node, copyId },
    ...items, { type: 'end', items: items.length }].map(row => JSON.stringify(row) + '\n').join('')).body!
  new Repository(file).close()
  stageLegacyTerminalOutbox(file, await readLegacyTerminalStream(stream, node, copyId))
  let db = new DatabaseSync(file)
  let state: 'waiting' | 'busy' | 'idle' = 'waiting'
  const writes: { text: string; guide?: boolean }[] = []
  const live = {
    async checkpoint() { return { thread: source, idle: state === 'idle', guideReady: state !== 'waiting', offset: writes.length } },
    async acknowledged() { return true },
    async write(_target: typeof target, parts: string[], submit: boolean, current: () => boolean, _checkpoint?: unknown, guide?: boolean) {
      assert.ok(submit && current())
      writes.push({ text: parts.join(''), guide })
      return true
    },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db, () => now), live, () => now)
  try {
    let outbox = open()
    await outbox.adoptLegacy(async () => new Map([[source, target]]), () => true)
    // Recreate an older candidate which bound the source while those policies were unsupported.
    db.exec(`DELETE FROM terminal_queue_policies;
      DELETE FROM terminal_queue_comments;
      UPDATE terminal_queue SET state='uncertain' WHERE id IN ('pause-item','original-guide');
      UPDATE terminal_legacy_imports SET retryable=0 WHERE item IN ('pause-item','original-guide');
      ALTER TABLE terminal_legacy_bindings DROP COLUMN controls_version;`)
    db.close()
    db = new DatabaseSync(file)
    outbox = open()
    await outbox.adoptLegacy(async () => { assert.fail('already bound') }, () => false)
    assert.equal(outbox.list(target)[0]?.state, 'uncertain')
    await outbox.adoptLegacy(async () => { assert.fail('already bound') }, () => true)
    assert.deepEqual(outbox.list(target).map(({ id, state }) => [id, state]),
      [[barrier, 'pending'], ['normal-item', 'pending'], [guide, 'pending']])
    assert.deepEqual(outbox.list(target)[1]?.comments,
      [{ id: 'note-1', remark: '原排队批注', tag: '核对', author: '原作者', createdAt: 1000125 }])
    assert.equal(outbox.list(target)[0]?.pause?.resumeAt, now + 60_000)
    await outbox.tick()
    assert.equal(writes.length, 0)
    state = 'busy'
    await outbox.tick()
    assert.equal(writes[0]?.guide, true)
    assert.match(writes[0]!.text, /忙碌时引导/)
    db.close()
    db = new DatabaseSync(file)
    outbox = open()
    assert.equal(outbox.paused(target), true)
    await outbox.tick()
    assert.equal(writes.length, 1)
    outbox.enqueue(target, 'new-guide', '再引导一次', [], undefined, true)
    assert.throws(() => outbox.enqueue(target, 'new-guide', '再引导一次'), /编号/)
    await outbox.tick()
    assert.equal(writes[1]?.guide, true)
    await outbox.tick()
    outbox.pause(target, false)
    state = 'idle'
    now += 20_000
    await outbox.tick()
    assert.equal(writes.length, 2)
    outbox.setPauseControl(target, barrier, now + 1000, true)
    await outbox.tick()
    assert.equal(outbox.list(target)[0]?.pause?.resumeAt, now + 1000)
    now += 1000
    await outbox.tick()
    assert.equal(writes.length, 2)
    assert.deepEqual(outbox.list(target).map(row => row.id), ['normal-item'])
    await outbox.tick()
    assert.equal(writes[2]?.guide, false)
    assert.match(writes[2]!.text, /普通跟进/)
    outbox.setPauseControl(target, 'manual-control', null, false)
    outbox.setPauseControl(target, 'manual-control', null, false)
    assert.equal(outbox.list(target).at(-1)?.pause?.resumeAt, null)
    const backup = join(scratch.path, 'backup'), restored = join(scratch.path, 'restored')
    await backupWorkspace('native', scratch.path, backup)
    await restoreWorkspace(backup, restored)
    db.close()
    db = new DatabaseSync(join(restored, 'native.sqlite'))
    outbox = open()
    assert.deepEqual(outbox.list(target).map(item => [item.id, item.state]),
      [['normal-item', 'uncertain'], ['manual-control', 'pending']])
    outbox.remove(target, 'manual-control')
  } finally { db.close() }
})

test('legacy browser terminal input keeps pause, attachments and a scoped receipt across restart', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-terminal-'))
  const path = join(scratch.path, 'state.sqlite')
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const file = { path: 'uploads/插图.gif', name: '插图.gif', size: bytes.length, media_type: 'image/gif', tag: '[Image #3]' }
  const raw = { owner: '17', text: '继续看 [Image #3]', steer: false, replay: true, attachments: [file] }
  const viewer = { id: '17', name: 'owner', superuser: true }
  const credentials = { authorization: 'Bearer terminal-owner-fixture' }
  const source = 'original-native-thread'
  const requests: { url: URL; auth?: string }[] = []
  const receipts = new Map<string, number>()
  const host = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1')
    requests.push({ url, auth: req.headers.authorization })
    if (url.pathname === '/api/lingnet/admin/chat/uploads/file') return res.end(bytes)
    const id = url.pathname.split('/').at(-1)!
    const attempt = (receipts.get(id) ?? 0) + 1
    receipts.set(id, attempt)
    if (id === 'opened-source' && attempt === 2) return res.writeHead(503).end()
    if (id !== 'missing-fence') {
      res.setHeader('X-LingNet-Terminal-Fence', (id === 'changed-fence' && attempt === 2 ? 'b' : 'a').repeat(64))
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ state: id === 'retired-item' ? 'retired' : id === 'held-item' ? 'held' : 'ready', paused: true }))
  }).listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  const origin = new URL(`http://127.0.0.1:${address.port}/api/lingnet-host/production-identity`)
  const live = {
    async checkpoint() { return { thread: source, idle: true, offset: 0 } },
    async acknowledged() { return false },
    async write() { assert.fail('paused terminal must not receive anything') },
  }
  let db = new DatabaseSync(path)
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db), live, Date.now, new TerminalImageFiles(scratch.path))
  try {
    let outbox = open()
    let resolutions = 0
    const noTab = new LegacyTerminalHandoff(origin, async () => undefined)
    assert.deepEqual(await noTab.submit(source, 'retired-item', { ...raw, replay: false, steer: true }, viewer, credentials, () => true),
      { state: 'retired' })
    const bridge = new LegacyTerminalHandoff(origin, async thread => {
      assert.equal(thread, source)
      resolutions++
      return target
    }, outbox)
    const submit = (id: string, input = raw, current = () => true) => bridge.submit(source, id, input, viewer, credentials, current)
    await assert.rejects(submit('held-item'), { status: 409 })
    await assert.rejects(submit('guide-item', { ...raw, steer: true, replay: false }), { status: 409 })
    await assert.rejects(submit('wrong-owner', { ...raw, owner: '23' }), { status: 401 })
    assert.equal(resolutions, 0)
    await assert.rejects(submit('fenced-item', raw, () => false), { status: 503 })
    await assert.rejects(submit('missing-fence'), { status: 503 })
    await assert.rejects(submit('opened-source'), { status: 503 })
    await assert.rejects(submit('changed-fence'), { status: 503 })
    assert.deepEqual(outbox.list(target), [])
    assert.deepEqual(await submit('fresh-item'), { state: 'queued' })
    const expected = createHash('sha256').update(JSON.stringify([raw.text, false,
      [[file.path, file.name, file.size, file.media_type, file.tag]]])).digest('hex')
    const lastRequests = requests.slice(-3)
    assert.equal(lastRequests[0]?.url.pathname, `/api/lingnet/admin/outbox/claude-code/${source}/terminal-handoff/fresh-item`)
    assert.equal(lastRequests[0]?.url.searchParams.get('digest'), expected)
    assert.equal(lastRequests[1]?.url.searchParams.get('path'), file.path)
    assert.equal(lastRequests[2]?.url.href, lastRequests[0]?.url.href)
    assert.ok(requests.every(request => request.auth === credentials.authorization))
    assert.equal(outbox.paused(target), true)
    assert.deepEqual(outbox.list(target).map(({ id, text, images }) => ({ id, text, images })), [
      { id: 'fresh-item', text: '继续看 [Image #1]', images: [file.name] },
    ])
    assert.deepEqual(Buffer.from(db.prepare('SELECT bytes FROM terminal_queue_images WHERE item=?').get('fresh-item')?.bytes as Uint8Array), bytes)
    await outbox.tick()
    db.close()
    db = new DatabaseSync(path)
    outbox = open()
    const reopened = new LegacyTerminalHandoff(origin, async () => target, outbox)
    const restartRequests = requests.length
    assert.deepEqual(await reopened.submit(source, 'fresh-item', raw, viewer, credentials, () => true), { state: 'queued' })
    await assert.rejects(reopened.submit(source, 'fresh-item', { ...raw, text: '改变内容' }, viewer, credentials, () => true), { status: 409 })
    assert.equal(requests.length, restartRequests)
    outbox.pause(target, false)
    assert.deepEqual(await reopened.submit(source, 'later-item', raw, viewer, credentials, () => true), { state: 'queued' })
    assert.equal(outbox.paused(target), false)
    assert.deepEqual(outbox.list(target).map(item => item.id), ['fresh-item', 'later-item'])
    assert.deepEqual(await reopened.submit(source, 'ready-guide', { ...raw, steer: true }, viewer, credentials, () => true),
      { state: 'queued' })
    assert.equal(outbox.list(target).at(-1)?.guide, true)
  } finally {
    db.close()
    await new Promise<void>(resolve => host.close(() => resolve()))
  }
})

test('terminal outbox retries definite misses, follows the visible tab and preserves FIFO across restart', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-outbox-'))
  const path = join(scratch.path, 'state.sqlite')
  let db = new DatabaseSync(path)
  let now = 1_000_000
  let idle = false
  let thread = 'native-first'
  let written = false
  let acknowledged = false
  const checks: string[] = []
  const writes: string[] = []
  const live = {
    async checkpoint() { return { thread, idle, offset: 42 } },
    async acknowledged(thread: string, offset: number, text: string) {
      checks.push(thread + ':' + offset + ':' + text)
      return acknowledged
    },
    async write(_target: typeof target, parts: string[], submit: boolean, current: () => boolean) {
      assert.ok(current())
      assert.equal(submit, true)
      writes.push(parts.join(''))
      return written
    },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db, () => now), live, () => now)
  try {
    let outbox = open()
    outbox.enqueue(target, 'first', '第一条')
    outbox.enqueue(target, 'first', '第一条')
    assert.throws(() => outbox.enqueue(target, 'first', '不同输入'), /编号/)
    outbox.enqueue(target, 'second', '第二条')
    await outbox.tick()
    assert.equal(writes.length, 0)
    idle = true
    await outbox.tick(AbortSignal.abort())
    assert.equal(writes.length, 0)
    for (let index = 0; index < 5; index++) {
      await outbox.tick()
      await outbox.tick()
      assert.equal(outbox.list(target)[0]?.state, 'pending')
      await outbox.tick()
      assert.equal(writes.length, index + 1)
      now += 3001
    }
    written = true
    thread = 'native-successor'
    await outbox.tick()
    db.close()
    db = new DatabaseSync(path)
    outbox = open()
    await outbox.tick()
    assert.equal(outbox.list(target)[0]?.state, 'confirming')
    assert.equal(writes.length, 6)
    assert.equal(checks.at(-1), 'native-successor:42:第一条')
    acknowledged = true
    await outbox.tick()
    await outbox.tick()
    assert.equal(writes.length, 6)
    outbox.pause(target, true)
    outbox = open()
    assert.equal(outbox.paused(target), true)
    now += 15_001
    await outbox.tick()
    assert.equal(writes.length, 6)
    outbox.enqueue(target, 'discarded', '待删除')
    outbox.remove(target, 'discarded')
    outbox.enqueue(target, 'discarded', '待删除')
    assert.deepEqual(outbox.list(target).map(item => item.id), ['second'])
    outbox.pause(target, false)
    await outbox.tick()
    assert.equal(writes.length, 7)
    assert.match(writes.at(-1)!, /第二条/)
  } finally { db.close(); scratch.remove() }
})

test('unconfirmed terminal delivery blocks later sends until explicit reconciliation', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 100_000
  let writes = 0
  const live = {
    async checkpoint() { return { thread: 'native-only', idle: true, offset: 0 } },
    async acknowledged() { return false },
    async write() { writes++; return true },
  }
  try {
    const outbox = new TerminalOutbox(db, new TerminalDelivery(db, () => now), live, () => now)
    outbox.enqueue(target, 'first', '第一条')
    outbox.enqueue(target, 'next', '接在后面')
    await outbox.tick()
    now += 60_001
    await outbox.tick()
    await outbox.tick()
    assert.equal(outbox.list(target)[0]?.state, 'uncertain')
    assert.equal(writes, 1)
    outbox.review(target, 'first', false)
    await outbox.tick()
    assert.equal(writes, 2)
    assert.equal(outbox.list(target)[0]?.state, 'sending')
  } finally { db.close() }
})
