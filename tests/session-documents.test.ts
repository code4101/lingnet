import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { keyOf } from '../src/domain.ts'
import { Repository } from '../server/repository.ts'
import { LocalDocuments, SessionDocuments } from '../server/session-documents.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { listening } from './peer-fixture.ts'

test('local file roots hide private paths, linked targets and anything outside the configured share', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-local-docs-'))
  try {
    const root = realpathSync(scratch.path)
    const share = join(root, 'share')
    const data = join(share, 'node-store')
    const auth = join(share, 'runner-profile')
    const ssh = join(share, '.ssh')
    const docs = join(share, 'docs')
    const filename = join(docs, '核验.txt')
    const secret = join(root, 'outside.txt')
    const hardlink = join(share, 'hardlinked.txt')
    const linkedDir = join(share, 'linked-dir')
    const secrets = [join(share, '.env.local'), join(share, 'bundle.P12'), join(data, 'preview.sqlite'), join(auth, 'settings.json')]
    for (const folder of [share, data, auth, ssh, docs]) mkdirSync(folder)
    for (const item of [secret, ...secrets]) writeFileSync(item, 'isolated nonsecret fixture')
    writeFileSync(filename, '中文内容')
    symlinkSync(auth, linkedDir, 'junction')
    linkSync(secret, hardlink)
    const local = new LocalDocuments([share], [data, auth])
    const page = await local.browse(share, '')
    assert.deepEqual(page.files, [])
    assert.deepEqual(page.directories, [{ path: docs, name: 'docs' }])
    assert.deepEqual((await local.browse(docs, '')).files, [{ path: filename, name: '核验.txt' }])
    assert.equal(page.parent, null)
    assert.deepEqual((await local.browse(share, 'missing')).files, [])
    for (const path of [secret, hardlink, ...secrets]) {
      await assert.rejects(local.document(path, 'file'), { status: 404 })
      await assert.rejects(local.open(path), { status: 404 })
    }
    for (const path of [data, auth, ssh, linkedDir]) await assert.rejects(local.browse(path, ''), { status: 404 })
    await assert.rejects(local.open('relative.txt'), { status: 400 })
    await assert.rejects(local.document(filename, 'directory'), { status: 404 })
    const opened = await local.open(filename)
    try { assert.equal(await opened.handle.readFile('utf8'), '中文内容') } finally { await opened.handle.close() }
    unlinkSync(filename)
    rmdirSync(docs)
    writeFileSync(join(root, '核验.txt'), 'outside fixture')
    symlinkSync(root, docs, 'junction')
    await assert.rejects(local.open(filename), { status: 404 })
  } finally { scratch.remove() }
})

test('session document references are private and round-trip through a workspace snapshot', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-document-snapshot-'))
  const path = join(scratch.path, databaseName('demo'))
  const repo = new Repository(path)
  try {
    const target = { ai: 'codex', id: 'document-session' } as const
    const key = keyOf(target)
    repo.submit('doc-first', { draft: { ...target, folder: 'default', parent: null } }, 'hello', [])
    const records = new SessionDocuments(repo.db)
    const item = { path: join(scratch.path, 'unavailable.txt'), name: 'unavailable.txt', kind: 'file' } as const
    records.save(key, 'admin-a', item)
    records.save(key, 'admin-a', item)
    records.remove(key, 'admin-b', item.path)
    assert.deepEqual(records.list(key, 'admin-a'), [item])
    assert.deepEqual(records.list(key, 'admin-b'), [])
    assert.equal(records.hasFile(key, 'admin-b', item.path), false)
    const snapshot = join(scratch.path, 'snapshot')
    const candidate = join(scratch.path, 'restored')
    const saved = await backupWorkspace('demo', scratch.path, snapshot)
    assert.equal(saved.counts.session_documents, 1)
    await restoreWorkspace(snapshot, candidate)
    const restored = new Repository(join(candidate, databaseName('demo')))
    try { assert.deepEqual(new SessionDocuments(restored.db).list(key, 'admin-a'), [item]) }
    finally { restored.close() }
  } finally { repo.close(); scratch.remove() }
})

const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT
const legacyPython = process.env.LINGNET_TEST_LEGACY_PYTHON

test('session document records and selection agree with the public legacy API inside a document root', {
  skip: !legacyRoot || !legacyPython, timeout: 20_000,
}, async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-documents-'))
  const root = realpathSync(scratch.path)
  const file = join(root, '旧会话文档.txt')
  const folder = join(root, '文档目录')
  const token = 'lna_document-contract-fixture'
  const child = spawn(legacyPython!, ['tests/peer-legacy-fixture.py', 'serve-history'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1', LINGNET_FIXTURE_ADMIN_TOKEN: token },
  })
  const exited = once(child, 'close')
  try {
    mkdirSync(folder)
    writeFileSync(file, 'fixture only')
    writeFileSync(join(root, '.env.local'), 'dummy')
    const origin = await listening(child) + '/api/lingnet/admin'
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const endpoint = origin + '/chat/codex/sessions/11111111-2222-3333-4444-555555555555/documents'
    const local = new LocalDocuments([root], [])
    const selection = await fetch(origin + '/directories?' + new URLSearchParams({ path: root, include_files: 'true' }), { headers })
    assert.equal(selection.status, 200)
    const oldPage = await selection.json()
    const current = await local.browse(root, '')
    assert.deepEqual({ files: oldPage.files, directories: oldPage.directories }, { files: current.files, directories: current.directories })
    const wanted = [await local.document(folder, 'directory'), await local.document(file, 'file')]
    for (const item of wanted) {
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(item) })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), item)
    }
    const listed = await fetch(endpoint, { headers })
    assert.equal(listed.status, 200)
    assert.deepEqual(await listed.json(), wanted)
  } finally {
    child.stdin.end()
    await exited
    scratch.remove()
  }
})
