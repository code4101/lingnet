import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readLegacyTerminalStream, stageLegacyTerminalOutbox } from '../server/legacy-terminal-source.ts'
import { Repository } from '../server/repository.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'

test('a stopped legacy edit retains protection when first bound and when upgrading an older binding', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-old-terminal-edit-'))
  const path = join(scratch.path, 'terminal.sqlite')
  const target = { ai: 'claude-code', id: 'local-iterm-edit-test' } as const
  const session = 'native-thread'
  const id = 'protected-edit'
  const node = 'fixture-terminal'
  const copyId = '1'.repeat(32)
  const row = { id, ai: target.ai, session_id: session, channel: 'terminal', kind: 'message', text: '一代正在编辑',
    request_id: 'old-request', state: 'pending', steer: false, editing: true, sent_at: 0, record_offset: 0,
    control: {}, attachments: [], options: {} }
  const lines = [{ type: 'header', format: 'lingnet-terminal-outbox-v1', node, copyId },
    { type: 'item', row, paused: false, receipt: { ...row, editing: false }, images: [], comments: [], delivery: null },
    { type: 'end', items: 1 }]
  new Repository(path).close()
  const stream = new Response(lines.map(record => JSON.stringify(record) + '\n').join('')).body!
  stageLegacyTerminalOutbox(path, await readLegacyTerminalStream(stream, node, copyId))
  using db = new DatabaseSync(path)
  const writes: string[] = []
  const live = {
    async checkpoint() { return { thread: session, offset: 0, idle: true } },
    async acknowledged() { return false },
    async write(_target: typeof target, parts: string[]) { writes.push(parts.join('')); return true },
  }
  const open = () => new TerminalOutbox(db, new TerminalDelivery(db), live)
  const outbox = open()
  await outbox.adoptLegacy(async () => new Map([[session, target]]), () => true)
  assert.equal(outbox.list(target)[0]?.state, 'pending')
  assert.ok(outbox.list(target)[0]?.editToken)
  await outbox.tick()
  assert.deepEqual(writes, [])

  db.prepare('UPDATE terminal_legacy_bindings SET controls_version=3 WHERE source=?').run(session)
  db.prepare("UPDATE terminal_queue SET state='uncertain',edit_token=NULL WHERE id=?").run(id)
  db.prepare('UPDATE terminal_legacy_imports SET retryable=0 WHERE item=?').run(id)
  const upgraded = open()
  await upgraded.adoptLegacy(async () => { assert.fail('a bound queue should not be resolved again') }, () => true)
  const restored = upgraded.list(target)[0]!
  assert.equal(restored.state, 'pending')
  assert.ok(restored.editToken)
  await upgraded.tick()
  assert.deepEqual(writes, [])
  upgraded.editMessage(target, id, restored.editToken, 'cancel')
  await upgraded.tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!, /一代正在编辑/)
})

test('a pending message becomes a guide once and retains its submission identity', async () => {
  using db = new DatabaseSync(':memory:')
  const target = { ai: 'claude-code', id: 'local-iterm-guide-test' } as const
  const progress = new EventEmitter()
  const writes: { text: string; guide: boolean }[] = []
  let waitForPromotion = true
  const live = {
    async checkpoint() {
      if (waitForPromotion) {
        const promoted = once(progress, 'promoted')
        progress.emit('checked')
        await promoted
        return { thread: 'native-thread', offset: 0, idle: true }
      }
      return { thread: 'native-thread', offset: 0, idle: false, guideReady: true }
    },
    async acknowledged() { return false },
    async write(_target: typeof target, input: string[], _submit: unknown, _current: unknown, _checkpoint: unknown, guide = false) {
      writes.push({ text: input.join(''), guide })
      return true
    },
  }
  const outbox = new TerminalOutbox(db, new TerminalDelivery(db), live)
  outbox.enqueue(target, 'pending-guide', '当前急需处理')
  outbox.enqueue(target, 'ordinary-next', '常规下一条')
  const checked = once(progress, 'checked')
  const stale = outbox.tick()
  await checked
  try {
    outbox.editMessage(target, 'pending-guide', 'temporary-editor', 'start')
    assert.throws(() => outbox.guideMessage(target, 'pending-guide'), { status: 409 })
    outbox.editMessage(target, 'pending-guide', 'temporary-editor', 'cancel')
    outbox.guideMessage(target, 'pending-guide')
    outbox.guideMessage(target, 'pending-guide')
  } finally {
    waitForPromotion = false
    progress.emit('promoted')
  }
  await stale
  assert.equal(writes.length, 0)
  outbox.pause(target, true)
  outbox.enqueue(target, 'pending-guide', '当前急需处理')
  assert.throws(() => outbox.enqueue(target, 'pending-guide', '当前急需处理', [], undefined, true), { status: 409 })
  await outbox.tick()
  assert.equal(writes.length, 1)
  assert.match(writes[0]!.text, /当前急需处理/)
  assert.equal(writes[0]!.guide, true)
  outbox.guideMessage(target, 'pending-guide')
  await outbox.tick()
  assert.equal(writes.length, 1)
  assert.equal(outbox.list(target).find(item => item.id === 'ordinary-next')?.state, 'pending')
})
