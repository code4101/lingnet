import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository, ServiceError } from '../server/repository.ts'

const first = { ai: 'codex', id: 'comment-first' } as const
const second = { ai: 'codex', id: 'comment-second' } as const
const draft = (target: typeof first | typeof second, folder = 'default') => ({ draft: { ...target, folder, parent: null } })
const feedback = { remark: '只贴到预定消息上', tag: ' 调研、进度，调研,, ' }
const status = (expected: number) => (error: unknown) => error instanceof ServiceError && error.status === expected

test('queued comments follow an exact message across failure and delivery, never matching by prompt text', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    repo.submit('prompt-first', draft(first), 'continue', [])
    repo.submit('prompt-second', { session: first }, 'continue', [])
    repo.submit('another-session', draft(second), 'continue', [])
    const comment = repo.saveComment(first, 'prompt-second', feedback)!
    const extra = repo.saveComment(first, 'prompt-second', { remark: '第二条评论', tag: '' })!
    assert.equal(comment.tag, '调研,进度')
    assert.equal(repo.listComments(first, 'prompt-second').phase, 'queue')
    assert.throws(() => repo.removeComment(first, 'prompt-first', comment.id), status(404))
    assert.throws(() => repo.saveComment(second, 'another-session', feedback, comment.id), status(404))
    assert.equal(repo.claim()?.item.text, 'continue')
    repo.settle(first, 'prompt-first', { text: 'first reply', model: 'demo' })
    assert.deepEqual(repo.listComments(first, 'prompt-first').items, [])
    assert.equal(repo.claim()?.item.id, 'prompt-second')
    repo.settle(first, 'prompt-second', { error: 'delivery failed', uncertain: false })
    assert.equal(repo.listComments(first, 'prompt-second').phase, 'queue')
    repo.retry(first, 'prompt-second')
    const replay = repo.claim()!
    assert.equal(replay.item.text, 'continue')
    assert.equal(replay.item.id, 'prompt-second')
    repo.settle(first, 'prompt-second', { text: 'second reply', model: 'demo' })
    const final = repo.listComments(first, 'prompt-second')
    assert.equal(final.phase, 'history')
    assert.equal(final.items.length, 2)
    assert.equal(final.items.find(item => item.id === comment.id)?.remark, feedback.remark)
    assert.equal(final.items.find(item => item.id === extra.id)?.tag, '评论')
    assert.equal(repo.feedbackSnapshot(first, 'prompt-second', comment.id).answer, 'second reply')
    assert.equal(repo.conversation(first).messages.filter(item => item.role === 'user').length, 2)
    assert.deepEqual(repo.listComments(second, 'another-session').items, [])
    repo.saveComment(first, 'prompt-second', { remark: ' ', tag: '' }, extra.id)
    assert.equal(repo.listComments(first, 'prompt-second').items.length, 1)
    repo.saveComment(second, 'another-session', feedback)
    repo.removeQueued(second, 'another-session')
    assert.throws(() => repo.listComments(second, 'another-session'), status(404))
  } finally { repo.close() }
})

test('comment authorization follows the session and queued controls are not commentable', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  const manager = { id: 'manager', name: '组长', superuser: false }
  const writer = { id: 'writer', name: '编辑', superuser: false }
  const reader = { id: 'reader', name: '读者', superuser: false }
  const stranger = { id: 'outside', name: '其他用户', superuser: false }
  try {
    const folder = repo.createFolder('共享', 'codex', manager)
    repo.replaceFolderPermissions(folder.id, { manage: [manager.id], edit: [writer.id], read: [reader.id] }, manager)
    repo.submit('commentable', draft(first, folder.id), 'ready', [], writer)
    repo.addQueueControl(first, 'no-comment', { kind: 'pause', resumeAt: null }, undefined, writer)
    assert.throws(() => repo.saveComment(first, 'no-comment', feedback, undefined, writer), status(404))
    const item = repo.saveComment(first, 'commentable', feedback, undefined, writer)!
    assert.equal(repo.listComments(first, 'commentable', 0, reader).items[0]?.author, writer.name)
    assert.throws(() => repo.listComments(first, 'commentable', 0, stranger), status(404))
    assert.throws(() => repo.removeComment(first, 'commentable', item.id, reader), status(403))
    repo.saveComment(first, 'commentable', { remark: '共享编辑可更新', tag: '' }, item.id, manager)
    repo.archive(first, manager)
    assert.equal(repo.listComments(first, 'commentable', 0, reader).items[0]?.remark, '共享编辑可更新')
    assert.throws(() => repo.removeComment(first, 'commentable', item.id, reader), status(403))
    repo.removeComment(first, 'commentable', item.id, manager)
    assert.equal(repo.listComments(first, 'commentable', 0, reader).items.length, 0)
  } finally { repo.close() }
})

test('structured feedback enforces the message role, deduplicates quick marks and stays searchable', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  const owner = { id: 'owner', name: '管理者', superuser: false }
  const reader = { id: 'reader', name: '读者', superuser: false }
  const outside = { id: 'outside', name: '其他用户', superuser: false }
  const details = { rating: '', kind: 'issue', scope: '', categories: ['wrong-result'],
    comment: '有一处输出偏差', expected: '测试真实输出', derived: [] }
  const mark = { remark: '', tag: '', feedback: details }
  try {
    const folder = repo.createFolder('测试分组', 'codex', owner)
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], edit: [], read: [reader.id] }, owner)
    repo.submit('prompt', draft(first, folder.id), 'test', [], owner)
    assert.throws(() => repo.saveComment(first, 'prompt', mark, undefined, owner), status(409))
    assert.equal(repo.claim()?.item.id, 'prompt')
    repo.settle(first, 'prompt', { text: 'reply', model: 'demo' })
    const answer = repo.conversation(first, owner).messages.at(-1)!.id
    assert.throws(() => repo.saveComment(first, answer, mark, undefined, owner), status(400))
    assert.throws(() => repo.saveComment(first, 'prompt', mark, undefined, reader), status(403))
    const issue = repo.saveComment(first, 'prompt', mark, undefined, owner)!
    assert.equal(issue.tag, '问题线索')
    assert.equal(issue.feedback?.scope, 'general')
    assert.equal(repo.saveComment(first, 'prompt', mark, undefined, owner)?.id, issue.id)
    const captured = repo.feedbackSnapshot(first, 'prompt', issue.id, reader)
    assert.equal(captured.text, 'test')
    assert.equal(captured.answer, 'reply')
    assert.throws(() => repo.feedbackSnapshot(first, 'prompt', issue.id, outside), status(404))
    const down = repo.saveComment(first, answer, { ...mark, feedback: { ...details, kind: 'dislike' } }, undefined, owner)!
    assert.equal(down.feedback?.rating, 'down')
    repo.saveComment(first, 'prompt', { ...mark, feedback: { ...details, scope: 'personal' } }, issue.id, owner)
    repo.submit('later-prompt', { session: first }, 'later context', [], owner)
    repo.claim()
    repo.settle(first, 'later-prompt', { model: 'demo', text: 'later reply' })
    assert.deepEqual(repo.feedbackSnapshot(first, 'prompt', issue.id, reader), captured)
    assert.equal(repo.listComments(first, 'prompt', 0, reader).items[0]?.feedback?.scope, 'personal')
    const filtered = repo.listCollection({ category: 'wrong-result', role: 'user', q: '真实输出' }, 0, reader)
    assert.deepEqual(filtered.items.map(item => item.id), [issue.id])
    assert.deepEqual(repo.listCollection({ category: 'wrong-result' }, 0, outside).items, [])
    const exportQuery = { category: 'wrong-result', role: 'user' } as const
    assert.deepEqual([...repo.exportFeedback(exportQuery, outside)], [])
    assert.deepEqual([...repo.exportFeedback({ kind: 'favorite' }, reader)], [])
    const rows = [...repo.exportFeedback(exportQuery, reader)].map(line => JSON.parse(line.toString('utf8')))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].message_id, 'prompt')
    assert.deepEqual(rows[0].snapshot, captured)
    assert.equal(rows[0].feedback_scope, 'personal')
    assert.deepEqual(rows[0].category_labels, ['结果错误'])
    repo.removeComment(first, 'prompt', issue.id, owner)
    assert.deepEqual(repo.listComments(first, 'prompt', 0, reader).items, [])
  } finally { repo.close() }
})
