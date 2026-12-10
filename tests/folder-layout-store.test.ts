import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FolderLayoutStore } from '../server/folder-layout-store.ts'

function layout() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE folders (id TEXT PRIMARY KEY);
    CREATE TABLE folder_layout (folder TEXT PRIMARY KEY REFERENCES folders(id), rank INTEGER,
      sort TEXT NOT NULL DEFAULT 'created-asc', removed INTEGER NOT NULL DEFAULT 0);`)
  for (const id of ['a', 'b', 'c']) db.prepare('INSERT INTO folders VALUES (?)').run(id)
  return { db, folders: new FolderLayoutStore(db) }
}

test('ranked folders lead while unranked folders keep creation order', () => {
  const { folders } = layout()
  assert.deepEqual(folders.order(), ['a', 'b', 'c'])

  folders.create('c', 0, 'updated-desc')
  assert.deepEqual(folders.order(), ['c', 'a', 'b'])
  folders.rank(['b', 'a', 'c'])
  assert.deepEqual(folders.order(), ['b', 'a', 'c'])
})

test('sort and removal only touch their own columns', () => {
  const { db, folders } = layout()
  folders.create('a', 0, 'created-asc')
  folders.sort('a', 'updated-desc')
  assert.equal(db.prepare('SELECT sort,removed FROM folder_layout WHERE folder=?').get('a')!.sort, 'updated-desc')
  assert.equal(db.prepare('SELECT removed FROM folder_layout WHERE folder=?').get('a')!.removed, 0)

  folders.hide('a')
  assert.deepEqual(folders.order(), ['b', 'c'])
  assert.equal(db.prepare('SELECT sort,removed FROM folder_layout WHERE folder=?').get('a')!.sort, 'updated-desc')
})
