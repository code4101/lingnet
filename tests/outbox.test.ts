import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Repository, queueEditLeaseMs } from '../server/repository.ts'

const target = { ai: 'codex', id: 'outbox-clock' } as const
const draft = { draft: { ...target, folder: 'default', parent: null } }
const session = { session: target }

test('outbox pause and timed editing survive restart and preserve order and attachments', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-outbox-'))
  const file = join(root, 'queue.sqlite')
  const now = Date.now()
  const due = now + 12_000
  let repo = new Repository(file)
  try {
    repo.submit('first', draft, 'first', [{ name: 'drop.txt', type: 'text/plain', bytes: Buffer.from('drop') }])
    repo.setQueuePaused(target, true)
    repo.submit('second', session, 'second', [])
    const edit = repo.beginQueueEdit(target, 'first', undefined, now)
    const dropped = edit.attachments[0]!.id
    assert.throws(() => repo.beginQueueEdit(target, 'first', undefined, now + 1), /其他窗口/)
    assert.throws(() => repo.orderQueued(target, ['second', 'first'], undefined, now + 1), /正在编辑/)
    repo.close()
    repo = new Repository(file)
    assert.equal(repo.conversation(target).queuePaused, true)
    assert.equal(repo.nextAttemptAt(), undefined)
    assert.throws(() => repo.saveQueueEdit(target, 'first', 'wrong', { text: 'bad', files: [], retain: [] }, undefined, undefined, now + 1), /失效/)
    repo.saveQueueEdit(target, 'first', edit.token, { text: 'edited', retain: [], notBefore: due,
      files: [{ name: 'keep.txt', type: 'text/plain', bytes: Buffer.from('keep') }] }, undefined, undefined, now + 2)
    assert.equal(repo.attachment(dropped), undefined)
    repo.orderQueued(target, ['second', 'first'])
    assert.deepEqual(repo.conversation(target).queue.map(item => [item.id, item.text]), [['second', 'second'], ['first', 'edited']])
    assert.equal(repo.claim(due + 1), undefined)
    repo.setQueuePaused(target, false)
    assert.equal(repo.claim(now + 3)?.item.id, 'second')
    repo.settle(target, 'second', { text: 'ack second', model: 'demo' })
    assert.equal(repo.nextAttemptAt(), due)
    assert.equal(repo.claim(due - 1), undefined)
    const job = repo.claim(due)
    assert.equal(job?.item.id, 'first')
    assert.equal(repo.queuedFiles(job!.item)[0]?.name, 'keep.txt')
    assert.throws(() => repo.beginQueueEdit(target, 'first'), /已开始投递/)
    assert.deepEqual(repo.conversation(target).messages.filter(item => item.role === 'user').map(item => item.text), ['second', 'edited'])
  } finally {
    repo.close()
    for (const entry of readdirSync(root)) unlinkSync(join(root, entry))
    rmdirSync(root)
  }
})

test('a future ordinary message waits without blocking ready messages in its session', () => {
  const repo = new Repository(':memory:')
  const now = Date.now()
  const due = now + 60_000
  try {
    repo.submit('scheduled-first', draft, 'scheduled', [], undefined, { allowed: [], notBefore: due })
    assert.equal(repo.nextAttemptAt([], now), due)
    repo.submit('send-now', session, 'immediate', [])
    assert.equal(repo.nextAttemptAt([], now), 0)
    assert.equal(repo.claim(now)?.item.id, 'send-now')
    repo.settle(target, 'send-now', { text: 'sent', model: 'demo' })
    assert.equal(repo.nextAttemptAt([], now), due)
    assert.equal(repo.claim(due - 1), undefined)
    repo.submit('next-at-deadline', session, 'next', [])
    assert.equal(repo.claim(due)?.item.id, 'scheduled-first')
    repo.settle(target, 'scheduled-first', { text: 'sent on schedule', model: 'demo' })
    assert.equal(repo.claim(due)?.item.id, 'next-at-deadline')
  } finally { repo.close() }
})

test('queue weights run larger weights first and keep the original order between equal weights', () => {
  const repo = new Repository(':memory:')
  const now = Date.now()
  try {
    repo.submit('head', draft, 'head', [])
    repo.submit('middle', session, 'middle', [])
    repo.submit('tail', session, 'tail', [])
    assert.throws(() => repo.setQueuedWeight(target, 'head', 1.5), /整数/)
    // 先抬 tail 再抬 middle：两者同为 2 时仍按原先后，middle 在 tail 前面。
    repo.setQueuedWeight(target, 'tail', 2)
    repo.setQueuedWeight(target, 'middle', 2)
    assert.deepEqual(repo.conversation(target).queue.map(item => [item.id, item.weight ?? 0]),
      [['middle', 2], ['tail', 2], ['head', 0]])
    assert.equal(repo.claim(now)?.item.id, 'middle')
    repo.settle(target, 'middle', { text: 'ack middle', model: 'demo' })
    assert.equal(repo.claim(now)?.item.id, 'tail')
    repo.settle(target, 'tail', { text: 'ack tail', model: 'demo' })
    assert.equal(repo.claim(now)?.item.id, 'head')
    repo.settle(target, 'head', { text: 'ack head', model: 'demo' })
    // 默认权重 0 的新消息追加在末尾，不会因为排序被打乱。
    repo.submit('next-head', draft, 'next head', [])
    repo.submit('next-tail', session, 'next tail', [])
    repo.setQueuedWeight(target, 'next-head', 1)
    assert.deepEqual(repo.conversation(target).queue.map(item => item.id), ['next-head', 'next-tail'])
  } finally { repo.close() }
})

test('watched queue items stay marked after delivery and can be un-watched', () => {
  const repo = new Repository(':memory:')
  try {
    repo.submit('watched-item', draft, 'follow up later', [])
    assert.deepEqual(repo.setWatched(target, 'watched-item', true), { watched: true })
    assert.equal(repo.conversation(target).queue[0]?.watched, true)
    const job = repo.claim(Date.now())
    assert.equal(job?.item.id, 'watched-item')
    repo.settle(target, 'watched-item', { text: 'reply', model: 'demo' })
    assert.equal(repo.conversation(target).messages.find(item => item.id === 'watched-item')?.watched, true)
    repo.setWatched(target, 'watched-item', false)
    assert.equal(repo.conversation(target).messages.find(item => item.id === 'watched-item')?.watched, undefined)
    assert.throws(() => repo.setWatched(target, 'missing-item', true), /消息不存在/)
  } finally { repo.close() }
})

test('editing blocks the session head, expires without editing it, and defers to an unfinished retry', () => {
  const repo = new Repository(':memory:', false, false, true)
  const now = Date.now()
  try {
    repo.submit('head', draft, 'head', [])
    repo.submit('tail', session, 'tail', [])
    const held = repo.beginQueueEdit(target, 'head', undefined, now)
    const lease = repo.renewQueueEdit(target, 'head', held.token, undefined, now + 100)
    const expiry = now + queueEditLeaseMs + 100
    assert.equal(lease.expiresAt, expiry)
    assert.equal(repo.nextAttemptAt(), expiry)
    assert.equal(repo.claim(expiry - 1), undefined)
    assert.throws(() => repo.saveQueueEdit(target, 'head', held.token, { text: 'late', files: [], retain: [] }, undefined, undefined, expiry), /失效/)
    const first = repo.claim(expiry)!
    assert.equal(first.item.text, 'head')
    repo.deferNativeAttempt('head', { ...first.attempt!, dueAt: expiry + 2000 }, '等待续接')
    assert.throws(() => repo.orderQueued(target, ['tail', 'head']), /已开始投递/)
    repo.setQueuePaused(target, true)
    repo.setQueuePaused(target, false)
    assert.equal(repo.claim(expiry + 1999), undefined)
    assert.equal(repo.claim(expiry + 2000)?.item.id, 'head')
  } finally { repo.close() }
})

test('a recorded edit retries after expiration and settlement, without replacing newer changes or duplicating files', () => {
  const repo = new Repository(':memory:')
  const now = Date.now()
  try {
    repo.submit('recorded-edit', draft, 'before', [])
    repo.setQueuePaused(target, true)
    const lease = repo.beginQueueEdit(target, 'recorded-edit', undefined, now)
    const recovered = { text: 'after', retain: [], revision: lease.revision, notBefore: null,
      files: [{ name: 'kept.txt', type: 'text/plain', bytes: Buffer.from('attachment') }] }
    const expired = now + queueEditLeaseMs
    assert.throws(() => repo.saveQueueEdit(target, 'recorded-edit', lease.token,
      { ...recovered, revision: '0'.repeat(64) }, undefined, undefined, expired), /原排队消息已变化/)
    repo.saveQueueEdit(target, 'recorded-edit', lease.token, recovered, undefined, undefined, expired)
    const saved = repo.conversation(target).queue[0]!
    repo.saveQueueEdit(target, 'recorded-edit', lease.token, recovered)
    assert.deepEqual(repo.conversation(target).queue[0], saved)
    assert.throws(() => repo.saveQueueEdit(target, 'recorded-edit', lease.token, { ...recovered, text: 'different' }), /另一份改动/)

    const editor = repo.beginQueueEdit(target, 'recorded-edit')
    const resumed = repo.beginQueueEdit(target, 'recorded-edit', undefined, Date.now(), editor.token)
    assert.notEqual(resumed.token, editor.token)
    assert.throws(() => repo.saveQueueEdit(target, 'recorded-edit', editor.token, { ...recovered, revision: editor.revision }), /失效/)
    repo.cancelQueueEdit(target, 'recorded-edit', resumed.token)
    repo.setQueuePaused(target, false)
    const claimed = repo.claim()!
    assert.equal(claimed.item.id, 'recorded-edit')
    repo.settle(target, claimed.item.id, { text: 'done', model: 'demo' })
    repo.saveQueueEdit(target, 'recorded-edit', lease.token, recovered)
    const messages = repo.conversation(target).messages
    assert.equal(messages[0]?.text, 'after')
    assert.deepEqual(messages[0]?.attachments, saved.attachments)
    assert.equal(messages.length, 2)
  } finally { repo.close() }
})
