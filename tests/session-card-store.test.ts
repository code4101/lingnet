import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SessionCardStore } from '../server/session-card-store.ts'

function store() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE memos (session TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(session,id));
    CREATE TABLE excerpts (session TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(session,id));
    CREATE TABLE messages (session TEXT NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(session,id));
    CREATE TABLE personal_cards (owner TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
      text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(owner,session,kind,id));`)
  return { db, cards: new SessionCardStore(db) }
}

test('anonymous memos are created, updated in place, counted and removed', () => {
  const { cards } = store()
  const created = cards.saveMemo('codex/one', '第一版')
  assert.equal(cards.memoCount('codex/one'), 1)
  assert.deepEqual(cards.memos('codex/one').map(row => [row.id, row.text]), [[created.id, '第一版']])

  const updated = cards.saveMemo('codex/one', '第二版', created.id)
  assert.equal(updated.id, created.id)
  assert.deepEqual(cards.memos('codex/one').map(row => row.text), ['第二版'])

  cards.remove('memo', 'codex/one', created.id)
  assert.equal(cards.memoCount('codex/one'), 0)
  assert.deepEqual(cards.memos('codex/one'), [])
})

test('a viewer keeps private memo copies and cannot rewrite a missing card', () => {
  const { cards } = store()
  const viewer = { id: 'reader', name: '读者', superuser: false }
  const mine = cards.saveMemo('codex/one', '私人备忘', undefined, viewer)
  assert.equal(cards.memoCount('codex/one', viewer), 1)
  assert.equal(cards.memoCount('codex/one'), 0)
  assert.deepEqual(cards.memos('codex/one'), [])

  cards.saveMemo('codex/one', '改过的私人备忘', mine.id, viewer)
  assert.deepEqual(cards.memos('codex/one', viewer).map(row => row.text), ['改过的私人备忘'])
  assert.throws(() => cards.saveMemo('codex/one', '越权修改', 'missing', viewer), { status: 404 })
})

test('excerpts keep their source metadata and survive a removed original only for their owner', () => {
  const { db, cards } = store()
  db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run('codex/one', 'message-1', 'assistant', 42)
  const saved = cards.saveExcerpt('codex/one', 'message-1', '自己的摘录')
  assert.deepEqual(saved, { messageId: 'message-1', text: '自己的摘录', updatedAt: saved.updatedAt,
    source: { role: 'assistant', createdAt: 42 } })
  assert.deepEqual(cards.excerpts('codex/one').map(row => [row.id, row.text, row.role, row.created]), [['message-1', '自己的摘录', 'assistant', 42]])

  const viewer = { id: 'reader', name: '读者', superuser: false }
  cards.saveExcerpt('codex/one', 'message-1', '读者副本', viewer)
  db.prepare('DELETE FROM messages WHERE id=?').run('message-1')
  assert.equal(cards.saveExcerpt('codex/one', 'message-1', '读者副本改名', viewer).sourceMissing, true)
  assert.throws(() => cards.saveExcerpt('codex/one', 'message-1', '无源修改'), { status: 404 })

  cards.remove('excerpt', 'codex/one', 'message-1', viewer)
  assert.deepEqual(cards.excerpts('codex/one', viewer), [])
  assert.deepEqual(cards.excerpts('codex/one').map(row => [row.id, row.text]), [['message-1', '自己的摘录']])
})
