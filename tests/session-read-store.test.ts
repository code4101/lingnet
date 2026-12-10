import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { SessionReadStore } from '../server/session-read-store.ts'

function store(available = true) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE sessions (key TEXT PRIMARY KEY);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      session TEXT NOT NULL REFERENCES sessions(key), role TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE session_replies (session TEXT PRIMARY KEY REFERENCES sessions(key), reply TEXT NOT NULL REFERENCES messages(id));
    CREATE TABLE session_reads (owner TEXT NOT NULL, session TEXT NOT NULL REFERENCES sessions(key),
      reply TEXT NOT NULL REFERENCES messages(id), PRIMARY KEY(owner,session));`)
  db.prepare('INSERT INTO sessions VALUES (?)').run('codex/one')
  const add = (id: string, role: string) => db.prepare('INSERT INTO messages (id,session,role,text,created) VALUES (?,?,?,?,?)')
    .run(id, 'codex/one', role, id, 1)
  add('question', 'user')
  add('answer-1', 'assistant')
  add('answer-2', 'assistant')
  db.prepare('INSERT INTO session_replies VALUES (?,?)').run('codex/one', 'answer-2')
  return { db, reads: new SessionReadStore({ db, available, atomic: operation => operation() }) }
}

test('only the latest reply is unread until its acknowledgement arrives', () => {
  const { reads } = store()
  assert.equal(reads.unreadReply('codex/one', 'reader', false), 'answer-2')
  assert.equal(reads.unreadReply('codex/one', 'reader', true), undefined)

  assert.equal(reads.mark('codex/one', 'answer-2', 'reader'), true)
  assert.equal(reads.unreadReply('codex/one', 'reader', false), undefined)
  assert.equal(reads.unreadReply('codex/one', 'other', false), 'answer-2')
})

test('a delayed acknowledgement never moves the read position backwards', () => {
  const { reads } = store()
  assert.equal(reads.mark('codex/one', 'answer-2', 'reader'), true)
  assert.equal(reads.mark('codex/one', 'answer-1', 'reader'), false)
  assert.equal(reads.mark('codex/one', 'question', 'reader'), false)
  assert.equal(reads.mark('codex/one', 'missing', 'reader'), false)
})

test('a read-only snapshot without read receipts shows no unread reply', () => {
  const { reads } = store(false)
  assert.equal(reads.unreadReply('codex/one', 'reader', false), undefined)
})
