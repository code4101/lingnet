import assert from 'node:assert/strict'
import test from 'node:test'
import { attemptPrompt } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'

const target = { ai: 'codex', id: 'delivery-review-test' } as const
const draft = { draft: { ...target, folder: 'default', parent: null } }

test('accepted work can only continue or be discarded, and stale reviews cannot apply twice', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    repo.submit('first', draft, 'payload', [])
    const job = repo.claim()!
    repo.saveNativeAttempt(job.item.id, { ...job.attempt!, nativeId: 'already-received', accepted: true })
    repo.settle(target, 'first', { error: '已停止运行', uncertain: true })
    repo.submit('second', { session: target }, 'later', [])
    const evidence = repo.conversation(target).queue[0]!.deliveryEvidence!
    assert.deepEqual(evidence, { checkpoint: 'accepted', nativeId: 'already-received', revision: 0, decisions: ['resume-delivered', 'discard'] })
    assert.equal(repo.claim(), undefined)
    assert.throws(() => repo.removeQueued(target, 'first'), /不能移除/)
    assert.throws(() => repo.reconcileDelivery(target, 'second', 'discard', 0, ''), /只可处理队首/)
    assert.throws(() => repo.reconcileDelivery(target, 'first', 'retry-undelivered', evidence.revision, ''), /投递证据不符/)
    repo.setQueuePaused(target, true)
    repo.reconcileDelivery(target, 'first', 'resume-delivered', evidence.revision, '核对同一线程已暂停')
    assert.equal(repo.claim(), undefined)
    repo.setQueuePaused(target, false)
    const resumed = repo.claim()!
    assert.equal(resumed.item.id, 'first')
    assert.equal(resumed.attempt?.nativeId, 'already-received')
    assert.equal(attemptPrompt(resumed.attempt!, resumed.item.text).attach, false)
    assert.equal(repo.conversation(target).messages.filter(message => message.id === 'first').length, 1)
    repo.settle(target, 'first', { error: '再次停止', uncertain: true })
    assert.throws(() => repo.reconcileDelivery(target, 'first', 'discard', evidence.revision, ''), /记录已更新/)
    const latest = repo.conversation(target).queue[0]!.deliveryEvidence!
    repo.reconcileDelivery(target, 'first', 'discard', latest.revision, '不再等待')
    assert.deepEqual(repo.deliveryDecisions(target).map(row => [row.decision, row.note]), [
      ['discard', '不再等待'], ['resume-delivered', '核对同一线程已暂停'],
    ])
    assert.equal(repo.claim()?.item.id, 'second')
  } finally { repo.close() }
})

test('a saved final reply is resolved without spawning a second attempt and keeps usage, attachments and continuity', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    repo.submit('final', draft, 'payload', [{ name: 'example.txt', type: 'text/plain', bytes: Buffer.from('payload') }])
    const comment = repo.saveComment(target, 'final', { remark: '已核对的评论', tag: '' })!
    const job = repo.claim()!
    repo.saveNativeAttempt(job.item.id, { ...job.attempt!, nativeId: 'saved-reply-thread', accepted: true,
      final: { text: 'final reply', model: 'fixture', nativeId: 'saved-reply-thread', usage: { output: 12 }, reportedUsage: { output: 20 } } })
    repo.settle(target, 'final', { error: '本地写入中断', uncertain: true })
    const evidence = repo.conversation(target).queue[0]!.deliveryEvidence!
    assert.deepEqual(evidence.decisions, ['save-final', 'discard'])
    assert.equal(repo.listComments(target, 'final').phase, 'queue')
    repo.reconcileDelivery(target, 'final', 'save-final', evidence.revision, '')
    assert.throws(() => repo.reconcileDelivery(target, 'final', 'save-final', evidence.revision, ''), /只可处理队首/)
    assert.equal(repo.claim(), undefined)
    assert.deepEqual(repo.nativeThread(target), { nativeId: 'saved-reply-thread', priorUsage: { output: 20 } })
    const view = repo.conversation(target)
    assert.deepEqual(view.messages.map(message => [message.text, message.usage]), [['payload', undefined], ['final reply', { output: 12 }]])
    const attachment = view.messages[0]!.attachments![0]!
    assert.equal(Buffer.from(repo.attachment(attachment.id)!.bytes).toString(), 'payload')
    assert.deepEqual(view.queue, [])
    assert.equal(repo.listComments(target, 'final').phase, 'history')
    assert.equal(repo.listComments(target, 'final').items[0]?.id, comment.id)
  } finally { repo.close() }
})
