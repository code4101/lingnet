import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FolderSourceStore, folderSourcesSchema } from '../server/folder-source-store.ts'

function database() {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE folders (id TEXT PRIMARY KEY)')
  db.exec(folderSourcesSchema)
  return db
}

test('source markers are absent until written and remain single-valued', () => {
  const db = database()
  const sources = new FolderSourceStore(db, true)
  assert.equal(sources.source('terminal/one'), undefined)

  db.prepare('INSERT INTO folders VALUES (?)').run('terminal/one')
  sources.save('terminal/one', 'terminal')
  assert.equal(sources.source('terminal/one'), 'terminal')
  assert.throws(() => sources.save('terminal/one', 'archive'))
})

test('a read-only snapshot without the source table treats every folder as a normal group', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE folders (id TEXT PRIMARY KEY)')
  const sources = new FolderSourceStore(db, false)
  db.exec(folderSourcesSchema)
  db.prepare('INSERT INTO folders VALUES (?)').run('automatic/one')
  db.prepare('INSERT INTO folder_sources VALUES (?,?)').run('automatic/one', 'automatic')
  assert.equal(sources.source('automatic/one'), undefined)
})
