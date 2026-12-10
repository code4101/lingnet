import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { FolderAccess } from '../server/folder-access.ts'

test('identity preview intersects the real viewer with the previewed account', () => {
  const repo = new Repository(':memory:')
  try {
    const owner = { id: 'owner', name: 'Owner', superuser: true }
    const guest = { id: 'guest', name: 'Guest', superuser: false }
    const folder = repo.createFolder('Shared', 'codex', owner)
    const access = new FolderAccess(repo.db)
    access.install(folder.id, owner.id, { manage: [owner.id], edit: [], read: [guest.id] })
    const preview = { ...guest, actual: owner }
    assert.equal(access.role(folder.id, owner), 'manage')
    assert.equal(access.role(folder.id, guest), 'read')
    assert.equal(access.role(folder.id, preview), 'read')
    // 对方看不到的分组，预览也不能因为自己是超管而出现。
    access.install(folder.id, owner.id, { manage: [owner.id], edit: [], read: [] })
    assert.equal(access.role(folder.id, preview), undefined)
    // 真实登录者本来没有的授权，也不能借对方身份凭空出现。
    access.install(folder.id, owner.id, { manage: [owner.id], edit: [], read: [guest.id] })
    const limited = { id: 'limited', name: 'Limited', superuser: false }
    assert.equal(new FolderAccess(repo.db, true).role(folder.id, { ...guest, actual: limited }), undefined)
  } finally { repo.close() }
})

test('identity preview keeps a manageable folder read-only', () => {
  const repo = new Repository(':memory:')
  try {
    const owner = { id: 'owner', name: 'Owner', superuser: true }
    const guest = { id: 'guest', name: 'Guest', superuser: false }
    const folder = repo.createFolder('Shared', 'codex', owner)
    new FolderAccess(repo.db).install(folder.id, owner.id, { manage: [owner.id], edit: [], read: [guest.id] })
    const preview = { ...guest, actual: owner }
    const seen = repo.overview(false, preview).folders.find(item => item.id === folder.id)
    assert.equal(seen?.permission, 'read')
    assert.equal(seen?.writable, false)
    assert.equal(repo.overview(false, owner).folders.find(item => item.id === folder.id)?.writable, true)
  } finally { repo.close() }
})
