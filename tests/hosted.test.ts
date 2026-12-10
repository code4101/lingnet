import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { HostIdentityVerifier } from '../server/host-identity.ts'
import { hostMount, mountedPath } from '../server/host-mount.ts'
import { HostSessions } from '../server/host-session.ts'
import { FolderAccess } from '../server/folder-access.ts'
import { admitPeerTask, peerTaskFolder } from '../server/peer-task-intake.ts'

test('hosted reception stays private and cannot attach to an unrelated workspace session', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const member = { id: 'member', name: 'Member', superuser: false }
    const admin = { id: 'admin', name: 'Admin', superuser: true }
    repo.ensurePeerTaskFolder('codex', true)
    const folder = peerTaskFolder('codex')
    assert.equal(repo.overview(true, member).folders.some(row => row.id === folder), false)
    assert.equal(repo.overview(true, admin).folders.some(row => row.id === folder), true)
    const requestId = 'existing-logical-id'
    const id = 'peer-session-' + createHash('sha256').update(JSON.stringify(requestId)).digest('hex')
    const ordinary = repo.createFolder('Ordinary', 'codex', member)
    const target = { ai: 'codex', id } as const
    repo.submit('local-message', { draft: { ...target, folder: ordinary.id, parent: null } }, 'local text', [], member)
    const runtimes = { defaultRuntime: 'codex' as const, catalog: () => ({ models: [] }) }
    assert.throws(() => admitPeerTask(repo, 'node', runtimes, { instruction: 'peer text', context: { request_id: requestId } }), { status: 409 })
    assert.equal(repo.conversation(target, member).queue[0]?.text, 'local text')
    const peer = admitPeerTask(repo, 'node', runtimes, { instruction: 'accepted peer text' })
    assert.throws(() => repo.conversation(peer.session, member), { status: 404 })
    assert.equal(repo.conversation(peer.session, admin).queue[0]?.text, 'accepted peer text')
  } finally { repo.close() }
})

test('ACL rehearsal never falls back to public manage on an unbound folder', () => {
  const repo = new Repository(':memory:')
  try {
    const viewer = { id: 'guest', name: 'Guest', superuser: false }
    const access = new FolderAccess(repo.db, true)
    assert.equal(access.role('default', viewer), undefined)
    access.install('default', '', { manage: [], edit: [], read: ['guest'] })
    assert.equal(access.role('default', viewer), 'read')
  } finally { repo.close() }
})

test('changing a verified default folder to an empty ACL revokes direct and archive access', () => {
  const repo = new Repository(':memory:', false, false, false, true)
  try {
    const admin = { id: 'admin', name: 'Admin', superuser: true }
    const viewer = { id: 'member', name: 'Member', superuser: false }
    const folder = repo.createFolder('Imported default', 'codex', admin)
    const empty = { manage: [], edit: [], read: [] }
    new FolderAccess(repo.db).install(folder.id, admin.id, empty, true)
    const target = { ai: 'codex', id: 'old' } as const
    repo.submit('test-input', { draft: { ...target, folder: folder.id, parent: null } }, 'old input', [], viewer)
    repo.archive(target, viewer)
    assert.equal(repo.archivePage(0, {}, viewer).sessions[0]?.id, target.id)
    assert.deepEqual(repo.archiveCounts(viewer), { codex: 1 })
    assert.equal(repo.canReadSession(target, viewer), true)
    repo.replaceFolderPermissions(folder.id, empty, admin)
    assert.equal(repo.archivePage(0, {}, viewer).sessions.length, 0)
    assert.deepEqual(repo.archiveCounts(viewer), {})
    assert.deepEqual(repo.archiveCounts(admin), { codex: 1 })
    assert.equal(repo.canReadSession(target, viewer), false)
    assert.equal(repo.archivePage(0, {}, admin).sessions[0]?.id, target.id)
  } finally { repo.close() }
})

test('hosted storage cannot reopen as anonymous preview or reuse an existing preview accidentally', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-hosted-'))
  const file = join(root, 'hosted.sqlite')
  const oldFile = join(root, 'old.sqlite')
  try {
    const repo = new Repository(file, false, false, false, true)
    const user = { id: 'managed', name: 'Managed', superuser: false }
    const folder = repo.createFolder('Private', 'codex', user)
    const next = repo.replaceFolderPermissions(folder.id, { manage: [user.id, user.id], edit: [user.id, 'write'], read: ['write', 'view'] }, user)
    assert.deepEqual(next.permissions, { manage: [user.id], edit: ['write'], read: ['view'] })
    repo.close()
    assert.throws(() => new Repository(file), /要求启用宿主账号核验/)
    assert.throws(() => new Repository(file, false, true), /不能以匿名恢复预览打开/)
    const restart = new Repository(file, false, false, false, true)
    try { assert.deepEqual(restart.folderPermissions(folder.id, user), next) } finally { restart.close() }
    const old = new Repository(oldFile, true)
    old.close()
    assert.throws(() => new Repository(oldFile, false, false, false, true), /要求新工作区/)
  } finally {
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})

test('host identity accepts only fixed loopback HTTP endpoints and never trusts client identity headers', async () => {
  assert.throws(() => new HostIdentityVerifier('http://example.com/identity'), /本机 HTTP/)
  assert.throws(() => new HostIdentityVerifier('http://test@127.0.0.1/identity'), /本机 HTTP/)
  const verifier = new HostIdentityVerifier('http://127.0.0.1:1/identity')
  assert.deepEqual(await verifier.check({ 'x-user-id': 'manager' }), { status: 'denied' })
})

test('host mounting matches whole segments and rejects noncanonical or external prefixes', () => {
  assert.equal(hostMount('/'), '')
  assert.equal(hostMount('/cluster/lingnet-preview'), '/cluster/lingnet-preview')
  for (const value of ['//other', '/preview/', 'https://other/path', '/p/..', '/p/%2f', '/p?a=1', '/p#x']) {
    assert.throws(() => hostMount(value), /同源路径/)
  }
  assert.equal(mountedPath('/preview/api/events', '/preview'), '/api/events')
  assert.equal(mountedPath('/previewx/api/events', '/preview'), undefined)
  assert.equal(mountedPath('/preview%2fapi', '/preview'), undefined)
})

test('host session bridge stores only opaque cookies in the browser and revokes them on switch, logout or expiry', () => {
  const sessions = new HostSessions('/cluster/preview', 'https://host.example')
  const first = sessions.start({}, 'Bearer original', 1000)!
  assert.match(first, /Path=\/cluster\/preview\/; Max-Age=600; HttpOnly; SameSite=Strict; Secure$/)
  assert.ok(!first.includes('original'))
  const firstCookie = { cookie: first.split(';')[0] }
  assert.deepEqual(sessions.credentials(firstCookie, 1001), { authorization: 'Bearer original' })
  let closed = 0
  sessions.observe(firstCookie, () => closed++)
  const next = sessions.start(firstCookie, 'Bearer replacement', 2000)!
  assert.equal(closed, 1)
  const nextCookie = { cookie: next.split(';')[0] }
  assert.deepEqual(sessions.credentials(firstCookie, 2001), {})
  assert.deepEqual(sessions.credentials(nextCookie, 2001), { authorization: 'Bearer replacement' })
  assert.deepEqual(sessions.credentials(nextCookie, 602_000), {})
  const again = { cookie: sessions.start({}, 'Bearer temporary', 1000)!.split(';')[0] }
  assert.match(sessions.end(again), /Max-Age=0/)
  assert.deepEqual(sessions.credentials(again, 2000), {})
})
