import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FolderSidebarStore } from '../server/folder-sidebar-store.ts'

function sidebar(available = true) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE folders (id TEXT PRIMARY KEY);
    CREATE TABLE folder_sidebar (folder TEXT PRIMARY KEY REFERENCES folders(id), harness TEXT,
      display_limit INTEGER CHECK(display_limit BETWEEN 0 AND 1000));`)
  db.prepare('INSERT INTO folders VALUES (?)').run('group/one')
  return { db, settings: new FolderSidebarStore(db, available) }
}

test('partial saves merge without clearing the other field', () => {
  const { db, settings } = sidebar()
  assert.equal(settings.settings('group/one'), undefined)

  settings.save('group/one', { preferredHarness: 'claude-code' })
  settings.save('group/one', { displayLimit: 12 })
  assert.deepEqual(settings.settings('group/one'), { preferredHarness: 'claude-code', displayLimit: 12 })
  assert.deepEqual(settings.all().get('group/one'), { preferredHarness: 'claude-code', displayLimit: 12 })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM folder_sidebar').get()!.n, 1)
})

test('saving no fields leaves no row, and a missing snapshot table reads as no overrides', () => {
  const { db, settings } = sidebar()
  settings.save('group/one', {})
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM folder_sidebar').get()!.n, 0)

  db.prepare('INSERT INTO folder_sidebar VALUES (?,?,?)').run('group/one', 'codex', 5)
  const snapshot = new FolderSidebarStore(db, false)
  assert.equal(snapshot.all().size, 0)
})
