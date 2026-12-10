import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listPeerTrash, restorePeerPath, trashPeerPath } from '../server/peer-client.ts'
import { PeerTrash } from '../server/peer-trash.ts'
import { fixtureInboxHeaders, fixtureToken, startPeerFixture } from './peer-fixture.ts'

test('paired trash moves and restores scoped files and directories across restart', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-trash-'))
  const data = join(scratch.path, 'data')
  const share = join(scratch.path, 'share')
  const outside = join(scratch.path, 'outside')
  const folder = join(share, '内容')
  const doc = join(folder, 'proof.txt')
  const git = join(share, 'project')
  mkdirSync(join(git, '.git'), { recursive: true })
  mkdirSync(folder)
  mkdirSync(outside)
  writeFileSync(doc, '隔离回收站')
  writeFileSync(join(outside, 'private.txt'), '不可移动')
  symlinkSync(outside, join(share, 'escape'), 'junction')
  let node = await startPeerFixture('trash-fixture', false, '', false, share, { data, trash: share })
  const token = { Authorization: 'Bearer ' + fixtureToken, 'Content-Type': 'application/json' }
  const call = (route: string, path: string, auth: HeadersInit = token) => fetch(node.origin + route,
    { method: 'POST', headers: auth, body: JSON.stringify({ path }) })
  try {
    for (const protectedItem of [share, outside, git, join(share, 'escape', 'private.txt')]) {
      assert.equal((await call('/api/lingnet/files/delete', protectedItem)).status, 403)
    }
    assert.equal((await call('/api/lingnet/files/delete', folder, fixtureInboxHeaders)).status, 401)
    await assert.rejects(trashPeerPath(node.origin + '/api/lingnet', fixtureToken, 'wrong-node', folder), /身份/)
    assert.ok(existsSync(doc))
    const first = await trashPeerPath(node.origin + '/api/lingnet', fixtureToken, 'trash-fixture', folder)
    assert.equal(first.dir, true)
    assert.equal(first.size, Buffer.byteLength('隔离回收站'))
    assert.ok(!existsSync(folder))
    const privatePath = new URLSearchParams({ path: first.stored })
    assert.equal((await fetch(node.origin + '/api/lingnet/files/stat?' + privatePath, { headers: token })).status, 403)
    assert.equal((await call('/api/lingnet/files/delete', first.stored)).status, 403)
    const packed = await call('/api/lingnet/files/pack', share)
    assert.equal(packed.status, 200)
    const archive = await packed.json()
    const archiveQuery = new URLSearchParams({ path: archive.path, offset: '0', length: String(archive.size) })
    const bytes = await fetch(node.origin + '/api/lingnet/files/read?' + archiveQuery, { headers: token })
    assert.equal(bytes.status, 200)
    assert.equal(Buffer.from(await bytes.arrayBuffer()).includes(Buffer.from('.lingnet-trash')), false)
    await node.stop()
    node = await startPeerFixture('trash-fixture', false, '', false, share, { data, trash: share })
    const legacyPrefix = node.origin + '/api/device-agent'
    assert.deepEqual((await listPeerTrash(legacyPrefix, fixtureToken, 'trash-fixture')).map(record => record.id), [first.id])
    mkdirSync(folder)
    writeFileSync(doc, '同名项')
    await assert.rejects(restorePeerPath(legacyPrefix, fixtureToken, 'trash-fixture', first.id), /409/)
    assert.equal(readFileSync(doc, 'utf8'), '同名项')
    const second = await trashPeerPath(legacyPrefix, fixtureToken, 'trash-fixture', doc)
    assert.equal(second.dir, false)
    await restorePeerPath(legacyPrefix, fixtureToken, 'trash-fixture', second.id)
    assert.equal(readFileSync(doc, 'utf8'), '同名项')
    unlinkSync(doc)
    rmdirSync(folder)
    await restorePeerPath(legacyPrefix, fixtureToken, 'trash-fixture', first.id)
    assert.equal(readFileSync(doc, 'utf8'), '隔离回收站')
    assert.deepEqual(await listPeerTrash(legacyPrefix, fixtureToken, 'trash-fixture'), [])
  } finally { await node.stop() }
})

test('file sharing alone does not enable remote trash', async () => {
  using share = mkdtempDisposableSync(join(tmpdir(), 'lingnet-no-trash-'))
  const doc = join(share.path, 'proof.txt')
  writeFileSync(doc, 'kept')
  const node = await startPeerFixture('without-trash', false, '', false, share.path)
  try {
    await assert.rejects(trashPeerPath(node.origin + '/api/lingnet', fixtureToken, 'without-trash', doc), /404/)
    assert.equal(readFileSync(doc, 'utf8'), 'kept')
  } finally { await node.stop() }
})

test('legacy trash audit flags invalid entries and keeps legacy storage out of shared files', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-invalid-trash-'))
  const roots = join(scratch.path, 'allowed')
  const legacy = join(scratch.path, 'old-state', 'trash')
  const outside = join(scratch.path, 'untouched.txt')
  mkdirSync(roots)
  mkdirSync(join(scratch.path, 'old-state'))
  writeFileSync(outside, 'never moved')
  const trash = new PeerTrash([roots], [], legacy)
  assert.deepEqual(trash.auditLegacy(), { available: 0, unresolved: [] })
  assert.equal(existsSync(legacy), false)
  mkdirSync(legacy)
  const id = '20261126010000-1234abcd'
  const journal = join(legacy, id + '.json')
  const target = join(roots, 'untouched.txt')
  writeFileSync(journal, JSON.stringify({ id, path: target, name: 'untouched.txt', dir: false,
    stored: outside, size: 11, deleted_at: 1795620000 }))
  const expected = { available: 0, unresolved: [{ id, reason: '旧回收站副本路径与记录不符' }] }
  assert.deepEqual(trash.auditLegacy(), expected)
  const audit = spawnSync(process.execPath, ['server/recovery-cli.ts', 'verify-legacy-trash'], {
    windowsHide: true, encoding: 'utf8', timeout: 8000,
    env: { ...process.env, LINGNET_PEER_LEGACY_TRASH_DIR: legacy, LINGNET_PEER_TRASH_PATHS: JSON.stringify([roots]) },
  })
  assert.equal(audit.status, 1)
  assert.deepEqual(JSON.parse(audit.stdout), expected)
  assert.throws(() => trash.restore(id), /副本路径/)
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(outside, 'utf8'), 'never moved')
  const node = await startPeerFixture('foreign-trash', false, '', false, scratch.path, { trash: roots, legacyTrash: legacy })
  const base = node.origin + '/api/lingnet'
  const headers = { 'X-Device-Token': fixtureToken }
  try {
    assert.deepEqual(await listPeerTrash(base, fixtureToken, 'foreign-trash'), [])
    const info = await fetch(base + '/files/stat?' + new URLSearchParams({ path: journal }), { headers })
    assert.equal(info.status, 403)
    const list = await fetch(base + '/files/list?' + new URLSearchParams({ path: join(scratch.path, 'old-state') }), { headers })
    assert.deepEqual((await list.json()).entries, [])
    const pack = await fetch(base + '/files/pack', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: scratch.path }) })
    assert.equal(pack.status, 200)
    const archive = await pack.json()
    const query = new URLSearchParams({ path: archive.path, offset: '0', length: String(archive.size) })
    const bytes = await fetch(base + '/files/read?' + query, { headers })
    assert.equal(bytes.status, 200)
    assert.equal(Buffer.from(await bytes.arrayBuffer()).includes(Buffer.from(id)), false)
  } finally { await node.stop() }
})
