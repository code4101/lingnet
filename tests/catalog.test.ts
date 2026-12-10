import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository, ServiceError } from '../server/repository.ts'

const target = (id: string) => ({ ai: 'codex', id } as const)

test('catalog keeps failed and uncertain queue rows discoverable even without pending messages', () => {
  for (const uncertain of [false, true]) {
    const repo = new Repository(':memory:')
    const session = target('only-message')
    try {
      repo.submit('original', { draft: { ...session, folder: 'default', parent: null } }, 'hello', [])
      const [pending] = repo.overview(false).sessions
      assert.deepEqual([pending.queueDepth, pending.queueCount], [1, 1])
      repo.claim()
      repo.settle(session, 'original', { error: 'supplier disconnected', uncertain })
      const [blocked] = repo.overview(false).sessions
      assert.deepEqual([blocked.status, blocked.queueDepth, blocked.queueCount], ['idle', 1, 0])
      repo.archive(session)
      assert.equal(repo.archivePage(0).sessions[0]?.queueDepth, 1)
      if (!uncertain) {
        repo.retry(session, 'original')
        assert.equal(repo.claim()?.item.id, 'original')
        repo.settle(session, 'original', { text: 'delivered', model: 'test' })
        assert.equal(repo.archivePage(0).sessions[0]?.queueDepth, 0)
      }
    } finally { repo.close() }
  }
})

test('reply acknowledgements are per reader and cover only the displayed reply', () => {
  const repo = new Repository(':memory:')
  const owner = { id: 'owner', name: 'Owner', superuser: false }
  const reader = { id: 'reader', name: 'Reader', superuser: false }
  const outsider = { id: 'outsider', name: 'Outsider', superuser: false }
  const session = target('unseen')
  try {
    const folder = repo.createFolder('共享分组', 'codex', owner)
    repo.replaceFolderPermissions(folder.id, { manage: [owner.id], read: [reader.id], edit: [] }, owner)
    repo.submit('first', { draft: { ...session, folder: folder.id, parent: null } }, '第一问', [], owner)
    repo.claim()
    assert.equal(repo.conversation(session, reader).session.unreadReplyId, undefined)
    repo.settle(session, 'first', { text: '第一条答复', model: 'Codex' }, 'reply-one')
    assert.equal(repo.conversation(session, reader).session.unreadReplyId, 'reply-one')
    assert.equal(repo.overview(true, reader).sessions.find(row => row.id === session.id)?.sidebarState?.unseen, true)
    assert.throws(() => repo.markSessionRead(session, 'reply-one', outsider), (error: unknown) => error instanceof ServiceError && error.status === 404)
    assert.equal(repo.markSessionRead(session, 'first', reader), false)
    assert.equal(repo.markSessionRead(session, 'reply-one', reader), true)
    assert.equal(repo.conversation(session, reader).session.unreadReplyId, undefined)
    assert.equal(repo.conversation(session, owner).session.unreadReplyId, 'reply-one')

    repo.submit('second', { session }, '第二问', [], owner)
    repo.claim()
    repo.settle(session, 'second', { text: '第二条答复', model: 'Codex' }, 'reply-two')
    assert.equal(repo.markSessionRead(session, 'reply-one', owner), true)
    assert.equal(repo.conversation(session, owner).session.unreadReplyId, 'reply-two')
    assert.equal(repo.markSessionRead(session, 'reply-two', owner), true)
    assert.equal(repo.markSessionRead(session, 'reply-one', owner), false)
    assert.equal(repo.conversation(session, owner).session.unreadReplyId, undefined)
    assert.equal(repo.conversation(session, reader).session.unreadReplyId, 'reply-two')
  } finally { repo.close() }
})

test('a confirmed Claude API interruption marks an idle session until the next success', () => {
  const repo = new Repository(':memory:')
  const session = { ai: 'claude-code', id: 'claude-api-failure' } as const
  try {
    const folder = repo.createFolder('Claude 验收', 'claude-code')
    repo.submit('request', { draft: { ...session, folder: folder.id, parent: null } }, '测试问题', [])
    repo.claim()
    repo.settle(session, 'request', { error: '已停止运行', uncertain: false })
    assert.equal(repo.conversation(session).session.sidebarState?.failed, undefined)
    repo.retry(session, 'request')
    repo.claim()
    repo.settle(session, 'request', { error: 'API Error', uncertain: false, claudeApiError: true })
    assert.equal(repo.conversation(session).session.sidebarState?.failed, true)
    repo.retry(session, 'request')
    repo.claim()
    assert.equal(repo.conversation(session).session.sidebarState?.failed, undefined)
    repo.settle(session, 'request', { text: '完成', model: 'Claude' })
    assert.equal(repo.conversation(session).session.sidebarState?.failed, undefined)
    assert.equal(repo.conversation(session).session.sidebarState?.unseen, true)
  } finally { repo.close() }
})

test('draft titles follow revisions of the opening receipt without replaying messages or overriding a session rename', () => {
  const repo = new Repository(':memory:')
  const ref = target('custom-draft')
  const selection = { draft: { ...ref, folder: 'default', parent: null } }
  const send = (id: string, name: string, revision: number, text = '原问题正文') =>
    repo.submit(id, selection, text, [], undefined, { allowed: [], draftTitle: { name, revision } })
  try {
    assert.equal(send('opening', '初始自定义名称', 101).name, '初始自定义名称')
    assert.equal(send('opening', '发出前最后改的名称', 103).name, '发出前最后改的名称')
    assert.equal(send('opening', '较旧的草稿名', 102).name, '发出前最后改的名称')
    assert.throws(() => send('opening', '另一名称', 104, '不同正文'), /消息编号已用于另一条提交/)
    assert.equal(repo.conversation(ref).queue.length, 1)
    assert.equal(send('later', '第二条不能自己改会话名', 105).name, '发出前最后改的名称')
    assert.equal(send('later', '仍然是后续消息', 106).name, '发出前最后改的名称')
    repo.rename(ref, '另一位编辑者的新名称')
    repo.rename(ref, '发出前最后改的名称')
    assert.equal(send('opening', '迟到的草稿名称', 107).name, '发出前最后改的名称')
    assert.deepEqual(repo.conversation(ref).queue.map(item => item.id), ['opening', 'later'])
  } finally { repo.close() }
})

test('placing a conversation moves its entire branch without changing identity, and rejects stale or cyclic requests', () => {
  const repo = new Repository(':memory:')
  const destination = repo.createFolder('目标', 'claude-code')
  const root = target('move-root')
  const child = target('move-child')
  const grandchild = target('move-grandchild')
  const sibling = repo.submit('dest', { draft: { ai: 'claude-code', id: 'dest', folder: destination.id, parent: null } }, '目标会话', [])
  try {
    for (const [session, parent] of [[root, null], [child, root], [grandchild, child]] as const) {
      repo.submit(session.id, { draft: { ...session, folder: 'default', parent } }, session.id, [])
    }
    const nest = { folder: 'default', sourceFolder: 'default', parent: grandchild, relative: null, after: false }
    assert.throws(() => repo.placeSession(root, nest), /不能把会话挂到/)
    const move = { folder: destination.id, sourceFolder: 'default', parent: null, relative: sibling, after: false }
    assert.equal(repo.placeSession(root, move).folder, destination.id)
    assert.deepEqual(repo.overview().sessions.map(item => [item.id, item.folder, item.parent?.id]), [
      [root.id, destination.id, undefined], [sibling.id, destination.id, undefined],
      [child.id, destination.id, root.id], [grandchild.id, destination.id, child.id],
    ])
    assert.throws(() => repo.placeSession(root, move), (error: unknown) => error instanceof ServiceError && error.status === 409)
    assert.equal(repo.conversation(grandchild).queue[0]?.id, grandchild.id)
    repo.sortFolder(destination.id, 'created-desc')
    repo.placeSession(root, { ...move, sourceFolder: destination.id, after: true })
    assert.deepEqual(repo.overview().sessions.filter(item => !item.parent).map(item => item.id), [sibling.id, root.id])
  } finally { repo.close() }
})

test('group changes preserve folder order and archive without replaying its queue', () => {
  const repo = new Repository(':memory:')
  try {
    const folder = repo.createFolder('初始', 'codex')
    repo.updateFolder(folder.id, '改名', 'updated-desc')
    repo.orderFolders([folder.id])
    assert.deepEqual(repo.overview().folders.map(item => item.name), ['改名', '分组'])
    const active = target('active')
    repo.submit('active-1', { draft: { ...active, folder: folder.id, parent: null } }, '在执行', [])
    repo.claim()
    repo.submit('active-2', { session: active }, '等待', [])
    repo.removeFolder(folder.id)
    repo.settle(active, 'active-1', { text: '已完成', model: '测试' })
    assert.equal(repo.claim(), undefined)
    assert.equal(repo.conversation(active).session.archived, true)
    assert.equal(repo.conversation(active).messages.at(-1)?.text, '已完成')
    assert.equal(repo.overview().folders[0]?.archived, true)
    assert.throws(() => repo.submit('blocked', { draft: { ...target('blocked'), folder: folder.id, parent: null } }, '不应发送', []), /分组配置已变化/)
  } finally { repo.close() }
})

test('archive search applies literal, case-insensitive criteria before pagination and excludes active sessions', () => {
  const repo = new Repository(':memory:')
  try {
    const secondary = repo.createFolder('Claude', 'claude-code')
    for (let number = 0; number < 62; number++) {
      const session = target(`archive-proof-${number.toString().padStart(2, '0')}`)
      repo.submit(session.id, { draft: { ...session, folder: 'default', parent: null } }, '同名会话', [])
      repo.pinWorkingDirectory(session, 'C:/Älpha/项目%_记录')
      repo.archive(session)
    }
    const claude = { ai: 'claude-code', id: 'archive-claude' } as const
    repo.submit(claude.id, { draft: { ...claude, folder: secondary.id, parent: null } }, '另一个名称', [])
    repo.archive(claude)
    const active = target('archive-active')
    repo.submit(active.id, { draft: { ...active, folder: 'default', parent: null } }, '同名会话', [])

    const condition = { q: ' äLPHA/项目%_ ', ais: ['codex'] as const }
    const first = repo.archivePage(0, { ...condition, ais: [...condition.ais] })
    const second = repo.archivePage(first.nextOffset!, { ...condition, ais: [...condition.ais] })
    const matches = [...first.sessions, ...second.sessions]
    assert.equal(first.nextOffset, 60)
    assert.equal(second.nextOffset, null)
    assert.equal(new Set(matches.map(session => session.id)).size, 62)
    assert.ok(matches.every(session => session.cwd?.endsWith('项目%_记录')))
    assert.deepEqual(repo.archiveCounts(), { codex: 62, 'claude-code': 1 })
    assert.deepEqual(repo.archivePage(0, { q: 'ARCHIVE-CLAUDE' }).sessions.map(session => session.id), [claude.id])
    assert.deepEqual(repo.archivePage(0, { q: '同名会话', ais: ['claude-code'] }).sessions, [])
    assert.deepEqual(repo.overview(false).sessions.map(session => session.id), [active.id])
  } finally { repo.close() }
})

test('archive while running keeps queue order, independent operator pause and original conversation', () => {
  const repo = new Repository(':memory:')
  const session = { ai: 'claude-code', id: 'archive-running' } as const
  try {
    repo.submit('first', { draft: { ...session, folder: 'default', parent: null } }, '第一条', [])
    assert.equal(repo.claim()?.item.id, 'first')
    repo.submit('second', { session }, '第二条', [])
    assert.equal(repo.archive(session).status, 'busy')
    assert.ok(!repo.overview(false).sessions.some(item => item.id === session.id))
    assert.equal(repo.archivePage(0).sessions[0]?.id, session.id)
    repo.settle(session, 'first', { text: '第一条已完成', model: '测试' })
    assert.equal(repo.claim()?.item.id, 'second')
    repo.settle(session, 'second', { text: '第二条已完成', model: '测试' })
    repo.setQueuePaused(session, true)
    repo.submit('third', { session }, '归档后续问', [])
    assert.equal(repo.claim(), undefined)
    repo.setQueuePaused(session, false)
    assert.equal(repo.claim()?.item.id, 'third')
    repo.settle(session, 'third', { text: '归档回复', model: '测试' })
    const view = repo.conversation(session)
    assert.equal(view.session.archived, true)
    assert.equal(view.session.folder, 'default')
    assert.deepEqual(view.messages.filter(item => item.role === 'user').map(item => item.text),
      ['第一条', '第二条', '归档后续问'])
  } finally { repo.close() }
})

test('pinned sessions keep a manual order separate from their group position', () => {
  const repo = new Repository(':memory:')
  const ids = ['pin-order-a', 'pin-order-b', 'pin-order-c']
  try {
    const folder = repo.createFolder('置顶排序', 'codex')
    for (const id of ids) repo.submit(id, { draft: { ...target(id), folder: folder.id, parent: null } }, id, [])
    const pinned = () => repo.overview().sessions.filter(item => item.pinned)
      .sort((left, right) => left.pinnedRank! - right.pinnedRank!).map(item => item.id)
    for (const id of ids) repo.setSessionPinned(target(id), true)
    // 新置顶的排到最前，和最近更新时间无关。
    assert.deepEqual(pinned(), ['pin-order-c', 'pin-order-b', 'pin-order-a'])

    repo.orderPinned(target('pin-order-a'), target('pin-order-b'), false)
    assert.deepEqual(pinned(), ['pin-order-c', 'pin-order-a', 'pin-order-b'])
    repo.orderPinned(target('pin-order-c'), target('pin-order-a'), true)
    assert.deepEqual(pinned(), ['pin-order-a', 'pin-order-c', 'pin-order-b'])

    // 调整置顶顺序不改动组内的会话位置。
    assert.deepEqual(repo.overview().sessions.map(item => item.id), ids)

    repo.setSessionPinned(target('pin-order-b'), false)
    assert.deepEqual(pinned(), ['pin-order-a', 'pin-order-c'])
    assert.throws(() => repo.orderPinned(target('pin-order-b'), null, false),
      (error: unknown) => error instanceof ServiceError && error.status === 409)
  } finally { repo.close() }
})

test('pinning only collects sessions in the separated view without changing group placement', () => {
  const repo = new Repository(':memory:')
  const parent = target('pin-parent')
  const child = target('pin-child')
  try {
    const folder = repo.createFolder('置顶验收', 'codex')
    repo.submit('parent-first', { draft: { ...parent, folder: folder.id, parent: null } }, '父会话', [])
    repo.submit('child-first', { draft: { ...child, folder: folder.id, parent } }, '子会话', [])
    const before = repo.overview().sessions.map(item => item.id)
    assert.equal(repo.overview().sessions.find(item => item.id === parent.id)?.pinned, false)

    assert.equal(repo.setSessionPinned(parent, true).pinned, true)
    // 置顶父会话不会把子会话自动带进置顶，也不会改变组内顺序和父子关系。
    assert.equal(repo.overview().sessions.find(item => item.id === child.id)?.pinned, false)
    assert.deepEqual(repo.overview().sessions.map(item => item.id), before)
    const view = repo.conversation(child)
    assert.equal(view.session.parent?.id, parent.id)
    assert.equal(view.session.folder, folder.id)

    repo.setSessionPinned(child, true)
    assert.equal(repo.overview().sessions.filter(item => item.pinned).length, 2)
    repo.setSessionPinned(parent, false)
    assert.deepEqual(repo.overview().sessions.filter(item => item.pinned).map(item => item.id), [child.id])

    repo.archive(child)
    assert.throws(() => repo.setSessionPinned(child, true),
      (error: unknown) => error instanceof ServiceError && error.status === 409)
  } finally { repo.close() }
})
