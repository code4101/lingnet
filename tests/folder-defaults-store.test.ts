import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FolderDefaultsStore } from '../server/folder-defaults-store.ts'

function defaults(available = { runtime: true, supplier: true, permission: true }) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE folders (id TEXT PRIMARY KEY, model TEXT, effort TEXT);
    CREATE TABLE folder_runtime_defaults (folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL,
      model TEXT, effort TEXT, PRIMARY KEY(folder,harness));
    CREATE TABLE folder_supplier_defaults (folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL,
      supplier TEXT, legacy_resource TEXT, CHECK(supplier IS NULL OR legacy_resource IS NULL), PRIMARY KEY(folder,harness));
    CREATE TABLE folder_permission_defaults (folder TEXT NOT NULL REFERENCES folders(id), harness TEXT NOT NULL,
      mode TEXT NOT NULL, PRIMARY KEY(folder,harness));`)
  db.prepare('INSERT INTO folders VALUES (?,?,?)').run('group/one', 'base-model', 'high')
  const host = {
    db,
    available,
    baseRuntime: (folder: string) => {
      const row = db.prepare('SELECT model,effort FROM folders WHERE id=?').get(folder)!
      return { model: (row.model ?? undefined) as string | undefined, effort: (row.effort ?? undefined) as string | undefined }
    },
    // The repository normally validates the pair; here it only records the merge decision.
    checkedEffort: (options: { model?: string | null; effort?: string | null }, model?: string | null) =>
      options.effort === undefined ? undefined : options.effort === null ? null : `${model ?? ''}:${options.effort}`,
  }
  return { db, host, store: new FolderDefaultsStore(host) }
}

test('permission stores an explicit reset as an empty mode, read back as unset', () => {
  const { db, store } = defaults()
  assert.equal(store.permission('group/one', 'codex'), undefined)
  store.savePermission('group/one', 'codex', 'ask')
  assert.equal(store.permission('group/one', 'codex'), 'ask')
  store.savePermission('group/one', 'codex', null)
  assert.equal(store.permission('group/one', 'codex'), undefined)
  assert.equal(db.prepare('SELECT mode FROM folder_permission_defaults').get()!.mode, '')
})

test('supplier prefers a legacy resource and keeps an explicit empty supplier', () => {
  const { store } = defaults()
  assert.equal(store.supplier('group/one', 'codex'), undefined)
  store.saveSupplier('group/one', 'codex', { supplier: 'vendor-a' })
  assert.deepEqual(store.supplier('group/one', 'codex'), { supplier: 'vendor-a' })
  store.saveSupplier('group/one', 'codex', { legacyResource: 'legacy-b' })
  assert.deepEqual(store.supplier('group/one', 'codex'), { legacyResource: 'legacy-b' })
  store.saveSupplier('group/one', 'codex', { supplier: null })
  assert.deepEqual(store.supplier('group/one', 'codex'), { supplier: null })
})

test('runtime inherits the folder for its own harness and merges overrides for others', () => {
  const { store } = defaults()
  assert.deepEqual(store.runtime('group/one', 'claude-code', 'claude-code'), { model: 'base-model', effort: 'high' })
  assert.deepEqual(store.runtime('group/one', 'codex', 'claude-code'), {})
  assert.equal(store.hasRuntime('group/one', 'codex'), false)

  store.saveRuntime('group/one', 'codex', { model: 'other-model' })
  assert.deepEqual(store.runtime('group/one', 'codex', 'claude-code'), { model: 'other-model', effort: undefined })
  assert.equal(store.hasRuntime('group/one', 'codex'), true)

  store.saveRuntime('group/one', 'codex', { effort: 'low' })
  assert.deepEqual(store.runtime('group/one', 'codex', 'claude-code'), { model: 'other-model', effort: 'other-model:low' })
})

test('overview skips empty rows and a missing snapshot table reads as no defaults', () => {
  const { db, host, store } = defaults()
  store.savePermission('group/one', 'codex', 'ask')
  store.saveSupplier('group/one', 'claude-code', { supplier: 'vendor-a' })
  store.saveRuntime('group/one', 'codex', { model: 'm' })
  db.prepare('INSERT INTO folder_runtime_defaults VALUES (?,?,?,?)').run('group/one', 'claude-code', null, null)
  db.prepare('INSERT INTO folder_permission_defaults VALUES (?,?,?)').run('group/one', 'claude-code', '')

  const all = store.all()
  assert.deepEqual(Object.keys(all.permission.get('group/one')!), ['codex'])
  assert.deepEqual(Object.keys(all.supplier.get('group/one')!), ['claude-code'])
  assert.deepEqual(all.runtime.get('group/one'), { codex: { model: 'm', effort: undefined } })

  const snapshot = new FolderDefaultsStore({ ...host,
    available: { runtime: false, supplier: false, permission: false } })
  assert.deepEqual(snapshot.all(), { runtime: new Map(), supplier: new Map(), permission: new Map() })
  assert.equal(snapshot.permission('group/one', 'codex'), undefined)
  assert.equal(snapshot.supplier('group/one', 'claude-code'), undefined)
  assert.deepEqual(snapshot.runtime('group/one', 'codex', 'claude-code'), {})
})
