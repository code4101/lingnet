import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { activateLegacyHostedTakeover, stageLegacyAcl, stageLegacyHostedTakeover } from '../server/legacy-acl.ts'
import { writeCandidate } from '../server/legacy-stage.ts'
import { iterm2 } from '../server/iterm2.ts'
import { LiveClaudeTerminals } from '../server/live-terminals.ts'
import { projectLegacyTerminalComments } from '../server/legacy-terminal-rollback.ts'
import { listening } from './peer-fixture.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, restoreWorkspace } from '../server/storage-snapshot.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { readLegacyTerminalStream, stageLegacyTerminalOutbox } from '../server/legacy-terminal-source.ts'

test('terminal reply markers use the visible reply in the current tab and track each reader', async t => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-reads-'))
  const sessions = join(scratch.path, 'sessions')
  const project = join(scratch.path, 'projects', 'example')
  mkdirSync(sessions)
  mkdirSync(project, { recursive: true })
  const terminal = '12345678-1234-1234-1234-123456789abc'
  const target = { ai: 'claude-code', id: 'local-iterm-' + terminal } as const
  const desktop = iterm2(async executable => basename(executable) === 'ps'
    ? `801 claude ITERM_SESSION_ID=${terminal}` : `${terminal}\t终端未读`)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const register = (status: string, thread = 'first') => writeFileSync(join(sessions, '801.json'), JSON.stringify({
    pid: 801, sessionId: thread, kind: 'interactive', entrypoint: 'cli', status, statusUpdatedAt: now,
  }))
  const append = (uuid: string, options: object = {}, thread = 'first') => appendFileSync(join(project, thread + '.jsonl'),
    JSON.stringify({ type: 'assistant', uuid, timestamp: new Date(now).toISOString(), message: { content: uuid }, ...options }) + '\n')
  const repo = new Repository(join(scratch.path, 'native.sqlite'))
  try {
    const history = new TerminalHistory(repo.db)
    const live = new LiveClaudeTerminals(scratch.path, desktop, () => true, history)
    const reading = (reader: string) => ({ reader, remember: true, visible: () => true })
    const entry = async (reader: string) => (await live.overview(reading(reader))).sessions[0]!
    register('idle')
    append('historical')
    assert.equal((await entry('a')).unreadReplyId, undefined)
    assert.equal((await entry('b')).unreadReplyId, undefined)
    now += 2100
    register('working')
    append('new-reply')
    assert.equal((await entry('a')).unreadReplyId, undefined)
    now += 2100
    register('idle')
    append('sidechain', { isSidechain: true, isApiErrorMessage: true })
    const unread = (await entry('a')).unreadReplyId
    assert.match(unread!, /:new-reply\.0$/)
    assert.equal((await entry('a')).sidebarState?.failed, undefined)
    assert.equal((await entry('late-arrival')).unreadReplyId, undefined)
    const row = (await live.find(target))!
    const conversation = await live.conversation(row, reading('a'))
    assert.equal(conversation.session.unreadReplyId, unread)
    assert.ok(conversation.messages.some(message => message.id === unread))
    now += 2100
    append('later-reply')
    const latest = (await live.find(target))!
    assert.equal(live.markRead(latest, 'a', unread!), false)
    const later = (await entry('a')).unreadReplyId
    assert.match(later!, /:later-reply\.0$/)
    assert.equal(live.markRead(latest, 'a', later!), true)
    assert.equal((await entry('a')).unreadReplyId, undefined)
    assert.equal((await entry('b')).unreadReplyId, later)
    now += 2100
    register('idle', 'successor')
    append('new-thread', {}, 'successor')
    const renewed = (await entry('a')).unreadReplyId
    assert.match(renewed!, /:new-thread\.0$/)
    assert.notEqual(renewed!.split(':')[0], later!.split(':')[0])
    now += 2100
    append('failure', { isApiErrorMessage: true }, 'successor')
    assert.deepEqual((await entry('a')).sidebarState, { failed: true })
    const archive = live.archived(target)!
    assert.equal((await live.archivedConversation(archive)).session.sidebarState, undefined)
  } finally { repo.close() }
})

test('active Claude catalog follows iTerm2 order and keeps a tab address when its native thread changes', async t => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-live-terminal-'))
  const home = scratch.path
  const terminal = '12345678-1234-1234-1234-123456789abc'
  const closed = '87654321-1234-1234-1234-123456789abc'
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let matched = true
  let bothTabs = false
  const calls: string[][] = []
  const desktop = iterm2(async (executable, args, input) => {
    calls.push([basename(executable), ...args])
    if (basename(executable) === 'ps') return `703 claude ITERM_SESSION_ID=w0t0p0:${terminal} other=x\n704 claude ITERM_SESSION_ID=${closed}`
    assert.match(input!, /contents of s/)
    if (args.length === 2) {
      assert.equal(args[1], terminal)
      return Array.from({ length: 82 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n\n'
    }
    return matched ? terminal + '\t✳ 第一标签 (claude)\n' + (bothTabs ? closed + '\t第二标签\n' : '') : ''
  })
  const write = (pid: number, sessionId: string, kind = 'interactive', status = 'working') => writeFileSync(join(home, 'sessions', pid + '.json'), JSON.stringify({
    pid, sessionId, kind, entrypoint: 'cli', name: 'Claude 标题', status, statusUpdatedAt: now,
  }))
  try {
    mkdirSync(join(home, 'sessions'))
    write(703, 'first-native')
    write(704, 'first-native')
    write(705, 'auto-native')
    write(706, 'stale-native')
    write(707, 'non-interactive', 'non-interactive')
    const live = new LiveClaudeTerminals(home, desktop, pid => pid !== 706)
    const initial = await live.overview()
    assert.deepEqual(initial.folders.map(folder => [folder.source, folder.writable]), [['terminal', false], ['automatic', false]])
    assert.deepEqual(initial.sessions.map(row => [row.liveTerminal, row.name]), [['iterm2', '第一标签'], ['automatic', 'Claude 标题']])
    assert.deepEqual(calls[0], ['ps', '-E', '-o', 'pid=,command=', '-p', '703,704,705'])
    const first = initial.sessions[0]!
    assert.deepEqual(await live.legacyTab('first-native'), { ai: 'claude-code', id: first.id })
    bothTabs = true
    assert.equal(await live.legacyTab('first-native'), undefined)
    bothTabs = false
    assert.equal(await live.legacyTab('auto-native'), undefined)
    const row = await live.find(first)
    assert.ok(row)
    assert.equal((await live.screen(row))?.text.split('\n')[0], 'line 3')
    assert.equal((await live.screen(row))?.text.split('\n').at(-1), 'line 82')
    matched = false
    assert.equal(await live.screen(row), undefined)
    matched = true
    write(703, 'second-native')
    write(704, 'second-native')
    now += 2001
    const successor = await live.find(first)
    assert.equal(successor?.session.id, first.id)
    assert.equal(successor?.process.sessionId, 'second-native')
    write(703, 'second-native', 'interactive', 'idle')
    now += 2001
    mkdirSync(join(home, 'projects', 'fixture'), { recursive: true })
    const transcript = join(home, 'projects', 'fixture', 'second-native.jsonl')
    writeFileSync(transcript, [
      { type: 'user', message: { content: '之前发过' } },
      { type: 'assistant', isApiErrorMessage: true, message: { content: 'API Error' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const checkpoint = await live.checkpoint(first)
    assert.ok(checkpoint)
    assert.equal(checkpoint.idle, false)
    assert.equal((await live.overview()).sessions.find(row => row.id === first.id)?.sidebarState?.failed, true)
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '之前发过'), false)
    appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: '排队的新消息' } }))
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '排队的新消息'), false)
    appendFileSync(transcript, '\n')
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '排队的新消息'), true)
    now += 2001
    assert.equal((await live.overview()).sessions.find(row => row.id === first.id)?.sidebarState?.failed, undefined)
    assert.equal(await live.acknowledgedAt(checkpoint.thread, checkpoint.offset, '排队的新消息'), checkpoint.offset)
    appendFileSync(transcript, JSON.stringify({
      type: 'attachment', attachment: { type: 'queued_command', prompt: '预排资源' },
    }) + '\n')
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '预排资源'), true)
    assert.equal(await live.acknowledgedAt(checkpoint.thread, checkpoint.offset, '预排资源'), undefined)
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '', 1), false)
    appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: '[Image #1]' } }) + '\n')
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '', 1), false)
    appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: '[Image #8]' } }) + '\n')
    assert.equal(await live.acknowledged(checkpoint.thread, checkpoint.offset, '', 1), true)
    assert.equal((await live.checkpoint(first))?.idle, true)
    const picture = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(640 * 1024)]).toString('base64')
    appendFileSync(transcript, [
      { type: 'user', message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: picture } }] } },
      { type: 'assistant', isApiErrorMessage: true, message: { content: 'API Error' } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n')
    const failedPicture = await live.checkpoint(first)
    assert.ok(failedPicture?.failure)
    assert.ok(failedPicture.lastUser !== undefined)
    assert.equal(failedPicture.task?.request, '[Image #1]')
    assert.equal(failedPicture.task?.images?.length, 1)
    assert.ok(failedPicture.task?.images?.[0] === 'data:image/png;base64,' + picture)
    const queued = { type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: [
      { type: 'text', text: '稍后检查 [Image #9]。' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: picture } },
    ] } }
    const apiError = { type: 'assistant', isApiErrorMessage: true, message: { content: 'API Error' } }
    appendFileSync(transcript, [queued, apiError].map(record => JSON.stringify(record)).join('\n') + '\n')
    assert.equal((await live.checkpoint(first))?.task?.request, '[Image #1]')
    appendFileSync(transcript, [{ type: 'user', message: { content: '稍后检查 [Image #9]。' } }, apiError]
      .map(record => JSON.stringify(record)).join('\n') + '\n')
    const acceptedPicture = (await live.checkpoint(first))?.task
    assert.equal(acceptedPicture?.request, '稍后检查 [Image #1]。')
    assert.ok(acceptedPicture?.images?.[0] === 'data:image/png;base64,' + picture)
    const empty = iterm2(async executable => {
      assert.equal(basename(executable), 'ps')
      return '705 claude'
    })
    assert.equal((await empty.tabs([705])).size, 0)
  } finally { scratch.remove() }
})

test('terminal choice checks the menu and underlying Claude thread before writing a numeric key', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-choice-'))
  const pid = 739
  const tab = { id: 'single-tab', title: '等待选择', position: 0 }
  const registration = join(scratch.path, 'sessions', pid + '.json')
  mkdirSync(join(scratch.path, 'sessions'))
  const record = (status: string, sessionId = 'first-thread') => writeFileSync(registration, JSON.stringify({
    pid, sessionId, status, kind: 'interactive', entrypoint: 'cli',
  }))
  const menu = '─────\n│ 是否继续？ │\n│ ❯ 1. 继续 │\n│ 2. 取消 │'
  let screen = menu
  let matched = true
  record('waiting')
  const writes: string[][] = []
  const live = new LiveClaudeTerminals(scratch.path, {
    async tabs() { return matched ? new Map([[pid, tab]]) : new Map() },
    async screen() { return screen },
    async write(id, owner, parts, submit, current) {
      assert.equal(id, tab.id)
      assert.equal(owner, pid)
      assert.equal(submit, false)
      if (!current()) return false
      writes.push(parts)
      return true
    },
  }, () => true)
  const session = (await live.overview()).sessions[0]!
  assert.equal(session.terminalState, 'waiting')
  const snapshot = await live.screen((await live.find(session))!)
  assert.equal(snapshot?.state, 'waiting')
  assert.equal(snapshot.choice?.question, '是否继续？')
  const token = snapshot.choice!.token
  assert.match(token, /^[a-f0-9]{64}$/)
  assert.equal(await live.answerChoice(session, '3', token, ['3'], () => true), 'stale')
  screen = menu.replace('继续？', '改用另一个目录？')
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => true), 'stale')
  screen = menu
  record('waiting', 'second-thread')
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => true), 'stale')
  record('working')
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => true), 'stale')
  record('waiting')
  matched = false
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => true), 'stale')
  matched = true
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => false), false)
  assert.deepEqual(writes, [])
  screen = menu.replace('❯ 1.', '1.').replace('│ 2.', '│ ❯ 2.')
  assert.equal(await live.answerChoice(session, '1', token, ['1'], () => true), true)
  assert.deepEqual(writes, [['1']])
})

test('guide transport checks the original thread and current Claude input state', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-guide-'))
  const pid = 740
  const tab = { id: 'same-tab', title: '同一标签', position: 0 }
  const registration = join(scratch.path, 'sessions', pid + '.json')
  mkdirSync(join(scratch.path, 'sessions'))
  const record = (status: string, sessionId = 'first-thread') => writeFileSync(registration, JSON.stringify({
    pid, sessionId, status, kind: 'interactive', entrypoint: 'cli',
  }))
  record('working')
  const writes: string[][] = []
  const live = new LiveClaudeTerminals(scratch.path, {
    async tabs() { return new Map([[pid, tab]]) },
    async screen() { return '' },
    async write(id, owner, parts, submit, current) {
      assert.equal(id, tab.id)
      assert.equal(owner, pid)
      assert.ok(submit && current())
      writes.push(parts)
      return true
    },
  }, () => true)
  const target = { ai: 'claude-code', id: 'local-iterm-' + tab.id } as const
  const checkpoint = await live.checkpoint(target)
  assert.ok(checkpoint?.guideReady && !checkpoint.idle)
  assert.equal(await live.write(target, ['ordinary'], true, () => true, checkpoint), false)
  record('waiting')
  assert.equal(await live.write(target, ['waiting'], true, () => true, checkpoint, true), false)
  record('working', 'successor-thread')
  assert.equal(await live.write(target, ['wrong-thread'], true, () => true, checkpoint, true), false)
  record('working')
  assert.equal(await live.write(target, ['guide'], true, () => true, checkpoint, true), true)
  assert.deepEqual(writes, [['guide']])
})

test('terminal queue comments follow the confirmed user record through an archive, restart and restore', async t => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-note-'))
  const home = join(scratch.path, 'claude')
  const project = join(home, 'projects', 'fixture')
  const sessions = join(home, 'sessions')
  const dbPath = join(scratch.path, 'native.sqlite')
  const target = { ai: 'claude-code', id: 'local-iterm-note-tab' } as const
  const source = 'first-thread', successor = 'next-thread'
  const item = 'queued-note-item'
  let now = 1_900_000_000_000
  t.mock.method(Date, 'now', () => now)
  mkdirSync(project, { recursive: true })
  mkdirSync(sessions, { recursive: true })
  const pid = 781
  const registration = join(sessions, pid + '.json')
  const register = (thread: string) => writeFileSync(registration, JSON.stringify({
    pid, sessionId: thread, kind: 'interactive', entrypoint: 'cli', status: 'idle',
  }))
  const prompt = '继续核对'
  const line = (thread: string, id: string, text: string) =>
    JSON.stringify({ type: 'user', sessionId: thread, uuid: id, message: { content: text } }) + '\n'
  const file = join(project, source + '.jsonl')
  const early = line(source, 'earlier-user', prompt)
  const actual = line(source, 'actual-user', prompt)
  writeFileSync(file, early)
  register(source)
  new Repository(dbPath).close()
  const queued = { id: item, ai: target.ai, session_id: source, channel: 'terminal', kind: 'message',
    text: prompt, request_id: 'original-request', state: 'pending', steer: true, editing: false, sent_at: 0, record_offset: 0,
    control: {}, attachments: [], options: {} }
  const note = { id: 'q-first-note', outbox_id: item, remark: '原作者的排队批注', tag: '来源', author: '原作者', created_at: 1000.125 }
  const node = 'terminal-note-fixture', copyId = 'e'.repeat(32)
  const frames = [{ type: 'header', format: 'lingnet-terminal-outbox-v1', node, copyId },
    { type: 'item', row: queued, paused: false, images: [], receipt: queued, delivery: null, comments: [note] }, { type: 'end', items: 1 }]
  stageLegacyTerminalOutbox(dbPath, await readLegacyTerminalStream(
    new Response(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n').body!, node, copyId))
  const desktop = {
    async tabs() { return new Map([[pid, { id: 'note-tab', title: '批注测试标签', position: 0 }]]) },
    async screen() { return '' },
    async write() {
      appendFileSync(file, JSON.stringify({ type: 'attachment', uuid: 'queued-echo',
        attachment: { type: 'queued_command', prompt: prompt, origin: { kind: 'human' } } }) + '\n')
      return true
    },
  }
  let repo = new Repository(dbPath)
  try {
    let history = new TerminalHistory(repo.db)
    let live = new LiveClaudeTerminals(home, desktop, () => true, history)
    let outbox = new TerminalOutbox(repo.db, new TerminalDelivery(repo.db), live)
    await outbox.adoptLegacy(sources => live.legacyTabs(sources), () => true)
    assert.equal(outbox.list(target)[0]?.comments?.[0]?.id, note.id)
    const added = { remark: '临时批注', tag: '核对，核对' }
    outbox.changeComment(target, item, 'new-note', 'create', added, '后来添加')
    outbox.changeComment(target, item, 'new-note', 'create', added, '后来添加')
    assert.throws(() => outbox.changeComment({ ...target, id: 'local-iterm-other' }, item, 'new-note', 'remove', {}),
      { status: 404 })
    outbox.changeComment(target, item, 'new-note', 'edit', { remark: '编辑的临时批注', tag: '核对' })
    assert.equal(outbox.list(target)[0]?.comments?.[1]?.remark, '编辑的临时批注')
    outbox.changeComment(target, item, 'new-note', 'remove', {})
    await outbox.tick()
    await outbox.tick()
    assert.deepEqual(outbox.list(target), [])
    assert.equal(outbox.unattachedComments(target)[0]?.comments[0]?.id, note.id)
    outbox.changeComment(target, item, 'late-note', 'create', { remark: '发送后保存完的批注' }, '同一个人')
    assert.equal(outbox.unattachedComments(target)[0]?.comments.length, 2)
    assert.equal((await live.archivedConversation(live.archived(target)!)).terminalUnattachedComments?.[0]?.comments.length, 2)
    const before = await live.find(target)
    assert.ok(before)
    assert.ok((await live.conversation(before)).messages.every(row => !row.terminalComments))

    // Claude consumes its queued echo after the service restarts.
    repo.close()
    repo = new Repository(dbPath)
    history = new TerminalHistory(repo.db)
    live = new LiveClaudeTerminals(home, desktop, () => true, history)
    outbox = new TerminalOutbox(repo.db, new TerminalDelivery(repo.db), live)
    now += 30_001
    appendFileSync(file, actual)
    await outbox.tick()
    assert.deepEqual(outbox.unattachedComments(target), [])
    assert.deepEqual(projectLegacyTerminalComments(repo.db).map(({ thread, message, comments }) =>
      [thread, message, comments.length]), [[source, 'actual-user.0', 2]])
    const current = await live.find(target)
    assert.ok(current)
    const annotated = (await live.conversation(current)).messages.filter(row => row.terminalComments)
    assert.equal(annotated.length, 1)
    assert.match(annotated[0]!.id, /:actual-user\.0$/)
    assert.deepEqual(annotated[0]!.terminalComments?.[0], { id: note.id, remark: note.remark, tag: note.tag,
      author: note.author, createdAt: 1_000_125 })
    assert.equal(annotated[0]!.terminalComments?.[1]?.remark, '发送后保存完的批注')

    now += 2001
    register(successor)
    writeFileSync(join(project, successor + '.jsonl'),
      Array.from({ length: 40 }, (_, index) => line(successor, 'later-' + index, prompt)).join(''))
    await live.overview()
    const backup = join(scratch.path, 'backup'), restored = join(scratch.path, 'restored')
    assert.equal((await backupWorkspace('native', scratch.path, backup)).counts.terminal_queue_comment_links, 1)
    await restoreWorkspace(backup, restored)
    repo.close()
    repo = new Repository(join(restored, 'native.sqlite'))
    history = new TerminalHistory(repo.db)
    live = new LiveClaudeTerminals(home, undefined, () => false, history)
    const archive = live.archived(target)!
    let page = await live.archivedConversation(archive)
    assert.ok(page.messages.every(row => !row.terminalComments))
    const restoredNotes: string[] = []
    for (let cursor = page.nextBefore; cursor != null;) {
      const older = await live.archivedHistory(archive, cursor)
      restoredNotes.push(...older.messages.filter(row => row.terminalComments).map(row => row.id))
      cursor = older.nextBefore
    }
    assert.deepEqual(restoredNotes, [annotated[0]!.id])
    // Editing a same-width line without changing its UUID must not inherit its comment.
    const raw = readFileSync(file, 'utf8')
    writeFileSync(file, raw.replace(actual, line(source, 'actual-user', '改过正文')))
    page = await live.archivedConversation(archive)
    for (let cursor = page.nextBefore; cursor != null;) {
      const older = await live.archivedHistory(archive, cursor)
      assert.ok(older.messages.every(row => !row.terminalComments))
      cursor = older.nextBefore
    }
  } finally { repo.close() }
})

test('terminal comment proof refuses duplicate rows and requires the original image bytes', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-note-proof-'))
  const project = join(scratch.path, 'projects', 'fixture')
  mkdirSync(project, { recursive: true })
  const repo = new Repository(join(scratch.path, 'native.sqlite'))
  const target = { ai: 'claude-code', id: 'local-iterm-note-proof' } as const
  const thread = 'note-proof'
  const file = join(project, thread + '.jsonl')
  const picture = Buffer.alloc(2 * 1024 * 1024, 73)
  const expected = createHash('sha256').update(picture).digest('hex')
  const row = (uuid: string, bytes: Buffer) => JSON.stringify({ type: 'user', sessionId: thread, uuid, message: { content: [
    { type: 'text', text: '照片' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } },
  ] } }) + '\n'
  try {
    const history = new TerminalHistory(repo.db)
    history.observe(target, thread)
    const live = new LiveClaudeTerminals(scratch.path, undefined, () => false, history)
    const locate = () => live.locateCommentRecord(target, thread, 0, '照片 [Image #1]', [expected])
    writeFileSync(file, row('wrong-image', Buffer.from('different bytes')))
    assert.equal(await locate(), undefined)
    writeFileSync(file, row('matching-image', picture))
    assert.equal((await locate())?.message, 'matching-image.0')
    history.remember({ ...target, name: '大图批注', folder: 'local-claude-terminals', parent: null, status: 'idle',
      archived: false, updatedAt: 1200, queueCount: 0, memoCount: 0, liveTerminal: 'iterm2' }, thread)
    appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'after-image', message: { content: '后续问题' } }) + '\n')
    const archived = live.archived(target)!
    const recent = await live.archivedConversation(archived)
    assert.deepEqual(recent.messages.map(message => message.text), ['后续问题'])
    const imagePage = await live.archivedHistory(archived, recent.nextBefore!)
    assert.deepEqual(imagePage.messages.map(message => message.text), ['照片', ''])
    assert.equal(imagePage.messages[1]?.images?.[0]?.length, picture.toString('base64').length + 'data:image/png;base64,'.length)
    appendFileSync(file, row('duplicated-image', picture))
    assert.equal(await locate(), undefined)
    const copy = join(scratch.path, 'projects', 'duplicate')
    mkdirSync(copy)
    writeFileSync(join(copy, thread + '.jsonl'), row('cloned-image', picture))
    writeFileSync(file, row('matching-image', picture))
    assert.equal(await locate(), undefined)
  } finally { repo.close() }
})

test('live transcript pages complete visible records without duplicating or exposing an unfinished tail', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-live-transcript-'))
  try {
    const home = scratch.path
    mkdirSync(join(home, 'sessions'))
    mkdirSync(join(home, 'projects', 'isolated'), { recursive: true })
    writeFileSync(join(home, 'sessions', '1801.json'), JSON.stringify({ pid: 1801, sessionId: 'native-proof',
      kind: 'interactive', entrypoint: 'sdk' }))
    const file = join(home, 'projects', 'isolated', 'native-proof.jsonl')
    const rows = Array.from({ length: 45 }, (_, index) => ({ type: 'user', uuid: 'message-' + (index + 1),
      message: { content: '消息 ' + (index + 1) } }))
    const queued = { type: 'attachment', attachment: { type: 'queued_command', prompt: '运行中追加' } }
    const last = { type: 'assistant', message: { content: [{ type: 'text', text: '写入完成后显示' }] } }
    writeFileSync(file, [...rows, { type: 'user', message: { content: '<system-reminder>隐藏</system-reminder>' } },
      { type: 'assistant', isSidechain: true, message: { content: '隐藏子会话' } }, queued, last].map(row => JSON.stringify(row)).join('\n'))
    const live = new LiveClaudeTerminals(home, undefined, () => true)
    const row = await live.find({ ai: 'claude-code', id: 'local-claude-native-proof' })
    assert.ok(row)
    const recent = await live.conversation(row)
    assert.equal(recent.messages.length, 35)
    assert.equal(recent.messages.at(-1)?.text, '运行中追加')
    assert.ok(recent.nextBefore)
    const earlier = await live.history(row, recent.nextBefore)
    assert.equal(earlier.nextBefore, null)
    assert.deepEqual([...earlier.messages, ...recent.messages].map(message => message.text), [
      ...rows.map(item => item.message.content), '运行中追加',
    ])
    appendFileSync(file, '\n')
    assert.equal((await live.conversation(row)).messages.at(-1)?.text, '写入完成后显示')
  } finally { scratch.remove() }
})

test('the hosted catalog and direct route restrict local terminal records to host administrators', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-host-terminal-'))
  const home = join(scratch.path, 'claude')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'sessions', process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: 'private-local', kind: 'interactive', entrypoint: 'sdk', name: '本机终端', status: 'working',
  }))
  const activityTime = Date.parse('2026-11-28T04:00:00Z')
  const timelineRecord = (at: number, row: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), ...row })
  mkdirSync(join(home, 'projects', 'activity'), { recursive: true })
  writeFileSync(join(home, 'projects', 'activity', 'private-local.jsonl'), [
    timelineRecord(activityTime, { type: 'user', message: { content: '问题' } }),
    timelineRecord(activityTime + 9_000, { type: 'assistant', message: { content: '回复' } }),
    timelineRecord(activityTime + 10_000, { type: 'system', subtype: 'turn_duration', durationMs: 10_000 }),
  ].join('\n') + '\n')
  const agents = join(home, 'projects', 'activity', 'private-local', 'subagents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(join(agents, 'agent-live.jsonl'), '')
  writeFileSync(join(agents, 'agent-live.meta.json'), '{"finished":false}')
  const archived = { ai: 'claude-code', id: 'local-iterm-private-archive' } as const
  const managed = { ai: 'codex', id: 'private-web-activity' } as const
  const codex = join(scratch.path, 'codex')
  const rollout = join(codex, 'sessions', '2026', '11', '28')
  mkdirSync(rollout, { recursive: true })
  const repo = new Repository(join(scratch.path, 'native.sqlite'), false, false, false, true)
  try {
    new TerminalHistory(repo.db).remember({ ...archived, folder: 'local-claude-terminals', name: '保密归档',
      status: 'idle', liveTerminal: 'iterm2', archived: false, updatedAt: Date.now(), parent: null,
      queueCount: 0, memoCount: 0 }, 'private-archived-thread')
    const owner = { id: 'admin', name: 'admin', superuser: true }
    const folder = repo.createFolder('活动验收', 'codex', owner)
    const ids = ['a1234567-1234-1234-1234-123456789abc', 'b1234567-1234-1234-1234-123456789abc']
    for (const [index, nativeId] of ids.entries()) {
      const item = `activity-turn-${index}`
      const start = activityTime + index * 20_000
      writeFileSync(join(rollout, `rollout-2026-11-28T04-00-00-${nativeId}.jsonl`), [
        timelineRecord(start, { type: 'event_msg', payload: { type: 'task_started' } }),
        timelineRecord(start + 4_000, { type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
        timelineRecord(start + 5_000, { type: 'event_msg', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n')
      repo.submit(item, index === 0 ? { draft: { ...managed, folder: folder.id, parent: null } } : { session: managed }, '问题', [], owner)
      assert.equal(repo.claim()?.item.id, item)
      repo.settle(managed, item, { model: 'fixture', text: '回复', nativeId })
    }
  } finally { repo.close() }
  const identity = createServer((req, res) => {
    const actor = req.headers.cookie?.match(/^test=(admin|member)$/)?.[1]
    if (!actor) return res.writeHead(401).end()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: actor, name: actor, superuser: actor === 'admin' }))
  }).listen(0, '127.0.0.1')
  await once(identity, 'listening')
  const address = identity.address()
  assert.ok(address && typeof address !== 'string')
  const child = spawn(process.execPath, ['server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0',
      LINGNET_HOST_VERIFY_URL: `http://127.0.0.1:${address.port}/identity`, LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
      LINGNET_LEGACY_URL: '', LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_TERMINAL_CLAUDE_HOME: home,
      LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'),
      LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_RETRY_DELAY_MS: '60000', LINGNET_THREAD_RETRIES: '3',
      LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    },
  })
  const closed = once(child, 'close')
  try {
    const base = await listening(child)
    const list = (actor: string) => fetch(base + '/api/overview', { headers: { Cookie: 'test=' + actor } }).then(result => result.json())
    const path = base + '/api/sessions/claude-code/local-claude-private-local'
    assert.equal((await list('admin')).sessions[0]?.name, '本机终端')
    assert.deepEqual((await list('member')).sessions, [])
    assert.equal((await fetch(path, { headers: { Cookie: 'test=member' } })).status, 404)
    assert.equal((await fetch(path)).status, 401)
    assert.equal((await fetch(path, { headers: { Cookie: 'test=admin' } })).status, 200)
    const timeline = base + '/api/sidebar-activity'
    const periods = (actor: string, kind: string) => fetch(`${timeline}?kind=${kind}`, { headers: { Cookie: `test=${actor}` } })
    assert.equal((await fetch(timeline)).status, 401)
    assert.equal((await periods('admin', 'invalid')).status, 422)
    assert.deepEqual(await (await periods('member', 'turn')).json(), {})
    assert.deepEqual(await (await periods('admin', 'turn')).json(), {
      'claude-code/local-claude-private-local': [[activityTime, activityTime + 10_000]],
      'codex/private-web-activity': [[activityTime, activityTime + 5_000], [activityTime + 20_000, activityTime + 25_000]],
    })
    assert.deepEqual(await (await periods('admin', 'model')).json(), {
      'claude-code/local-claude-private-local': [[activityTime, activityTime + 9_000]],
      'codex/private-web-activity': [[activityTime, activityTime + 4_000], [activityTime + 20_000, activityTime + 24_000]],
    })
    const rates = base + '/api/sidebar-output'
    assert.equal((await fetch(rates)).status, 401)
    assert.deepEqual(await (await fetch(rates, { headers: { Cookie: 'test=member' } })).json(), {})
    assert.deepEqual(await (await fetch(rates, { headers: { Cookie: 'test=admin' } })).json(), {
      'claude-code/local-claude-private-local': { agents: 2, outputRate: 0 },
    })
    const retry = base + '/api/runtime/chat-retry'
    const save = (actor: string, expectedRevision: number) => fetch(retry, { method: 'PUT',
      headers: { Cookie: `test=${actor}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision, changes: { delayMs: 25_000, limit: 1 } }) })
    assert.equal((await fetch(retry)).status, 401)
    assert.equal((await fetch(retry, { headers: { Cookie: 'test=member' } })).status, 403)
    assert.equal((await save('member', 0)).status, 403)
    assert.deepEqual(await (await fetch(retry, { headers: { Cookie: 'test=admin' } })).json(), { limit: 3, delayMs: 60_000, revision: 0 })
    assert.deepEqual(await (await save('admin', 0)).json(), { limit: 1, delayMs: 25_000, revision: 1 })
    assert.equal((await save('admin', 0)).status, 409)
    const archivePath = base + '/api/sessions/claude-code/' + archived.id
    assert.equal((await fetch(archivePath, { headers: { Cookie: 'test=member' } })).status, 404)
    assert.equal((await fetch(archivePath + '/history?before=1', { headers: { Cookie: 'test=member' } })).status, 404)
    const search = base + '/api/archive?q=private-archived-thread'
    assert.deepEqual((await fetch(search, { headers: { Cookie: 'test=member' } }).then(res => res.json())).sessions, [])
    assert.equal((await fetch(search, { headers: { Cookie: 'test=admin' } }).then(res => res.json())).sessions[0]?.id, archived.id)
    assert.equal((await fetch(archivePath, { headers: { Cookie: 'test=admin' } }).then(res => res.json())).session.archived, true)
    assert.equal((await fetch(archivePath + '/terminal-input', { method: 'POST', headers: { Cookie: 'test=admin' } })).status, 405)
  } finally {
    child.kill()
    await closed
    identity.closeAllConnections()
    await new Promise<void>(done => identity.close(() => done()))
    scratch.remove()
  }
})

test('the CodeYun takeover keeps the legacy automatic address and respects a registered private session', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-original-automatic-'))
  const home = join(scratch.path, 'claude')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'projects', 'original'), { recursive: true })
  const automatic = { ai: 'claude-code', id: 'original-automatic' } as const
  const restricted = { ...automatic, id: 'private-web-session' }
  const privateNativeId = 'private-native-alias'
  const newAutomatic = 'new-automatic-session'
  const registrationFile = join(home, 'sessions', process.pid + '.json')
  const register = (id: string, status = 'working') => writeFileSync(registrationFile, JSON.stringify({
    pid: process.pid, sessionId: id, kind: 'interactive', entrypoint: 'sdk', name: '旧版自动会话',
    status, statusUpdatedAt: Date.now(),
  }))
  const sourceFile = (id: string) => join(home, 'projects', 'original', id + '.jsonl')
  const transcript = (id: string, texts: string[]) => writeFileSync(sourceFile(id),
    texts.map((text, index) => JSON.stringify({ type: 'user', uuid: 'original-' + index, message: { content: text } })).join('\n') + '\n')
  const prompts = Array.from({ length: 40 }, (_, index) => '原生正文 ' + (index + 1))
  register(automatic.id)
  transcript(automatic.id, prompts)
  transcript(restricted.id, ['私有进程正文'])
  transcript(privateNativeId, ['私有原生会话正文'])
  const terminalProofs: string[] = []
  const identity = createServer((req, res) => {
    const actor = req.headers.cookie?.match(/^test=(admin|member)$/)?.[1]
    if (!actor) return res.writeHead(401).end()
    const request = new URL(req.url!, 'http://127.0.0.1')
    if (request.pathname.startsWith('/api/lingnet/admin/outbox/')) {
      terminalProofs.push(actor + ':' + request.pathname.split('/').at(-1))
      if (actor !== 'admin') return res.writeHead(403).end()
      assert.match(request.searchParams.get('digest')!, /^[a-f0-9]{64}$/)
      const state = request.pathname.endsWith('/retired-item') ? 'retired' : 'ready'
      return res.writeHead(200, { 'Content-Type': 'application/json',
        'X-LingNet-Terminal-Fence': 'a'.repeat(64) }).end(JSON.stringify({ state, paused: false }))
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ issuer: 'codeyun', id: actor, name: actor, superuser: actor === 'admin' }))
  }).listen(0, '127.0.0.1')
  await once(identity, 'listening')
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  try {
    const address = identity.address()
    assert.ok(address && typeof address !== 'string')
    const host = { issuer: 'codeyun', verifier: `http://127.0.0.1:${address.port}/identity`, origin: 'http://127.0.0.1:19489' } as const
    const admin = { id: 'admin', name: 'admin', superuser: true }
    const archive = { id: 'original-archive', name: '旧版归档', harness: automatic.ai, color: '#555555', writable: false, source: 'archive' } as const
    const privateFolder = { id: 'private-folder', name: '私有分组', harness: automatic.ai, color: '#555555', writable: true }
    const targets = [[automatic, archive, '封存的早期记录'], [restricted, privateFolder, '已登记的网页记录']] as const
    const batch = join(scratch.path, 'batch'), acl = join(scratch.path, 'acl'), native = join(scratch.path, 'native')
    const hold = join(scratch.path, 'native.hold')
    const proof = { owner: '', configured: false, defaultAudience: 'codeyun', grants: { manage: [], edit: [], read: [] } }
    const evidence = { format: 'lingnet-legacy-history-batch-v1', folderSources: 2,
      folders: [{ source: archive, acl: proof }, { source: privateFolder, acl: null }],
      sessions: targets.map(([source]) => ({ source, messages: 1, records: 1 })), messages: 2, attachments: 0, outboxItems: 0,
      sourceNode: 'fixture-original', deliverySourceSha256: '7'.repeat(64) }
    await writeCandidate(batch, async database => {
      const repo = new Repository(database)
      try {
        const writer = repo.beginLegacyBatch()
        for (const [target, folder, text] of targets) writer.add({
          session: { ...target, folder: folder.id, name: folder.name, parent: null, status: 'idle',
            archived: folder.id === archive.id, updatedAt: 1000, memoCount: 0, queueCount: 0 }, folder,
          messages: [{ message: { id: 'archived-prompt', role: 'user', text, createdAt: 1000 }, files: [] }],
          receipts: [], outbox: { state: { manualPaused: false, hasDeliveryMetadata: true, failedTurn: false,
            settings: {}, turnStatus: null, autoplan: false }, rows: [] },
        })
        writer.seal(createHash('sha256').update(JSON.stringify(evidence)).digest('hex'))
      } finally { repo.close() }
      return { manifest: evidence, result: undefined }
    })
    await stageLegacyAcl(batch, acl, { target: host, accounts: [], superuserOnly: [privateFolder.id] })
    await stageLegacyHostedTakeover(acl, native, true)
    await activateLegacyHostedTakeover(native, host)
    const staged = new Repository(join(native, 'native.sqlite'), false, false, true, true, host, 'native-takeover')
    try {
      staged.submit('private-follow-up', { session: restricted }, '私有续问', [], admin)
      assert.equal(staged.claim()?.item.id, 'private-follow-up')
      staged.settle(restricted, 'private-follow-up', { text: '私有答复', model: 'fixture', nativeId: privateNativeId })
    } finally { staged.close() }
    const options = {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
        ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_LEGACY_HOSTED_TAKEOVER: '1',
        LINGNET_ACL_REHEARSAL_ISSUER: host.issuer, LINGNET_HOST_VERIFY_URL: host.verifier, LINGNET_HOST_ORIGIN: host.origin,
        LINGNET_DATA_DIR: native, LINGNET_WORKDIR: scratch.path, LINGNET_MOUNT_PATH: '',
        LINGNET_TERMINAL_CLAUDE_HOME: home, LINGNET_LEGACY_AUTOMATIC_SESSIONS: '1', LINGNET_LEGACY_TERMINAL_HANDOFF: '1',
        LINGNET_TERMINAL_INPUT: '0',
        LINGNET_MIGRATION_HOLD_FILE: hold,
        LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '', LINGNET_LEGACY_WRITE_REHEARSAL: '0',
        LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'),
        LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
        LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
      },
    } as const
    let base: string
    const start = async (workspace = native) => {
      child = spawn(process.execPath, ['server/main.ts'], { ...options, stdio: [...options.stdio],
        env: { ...options.env, LINGNET_DATA_DIR: workspace } })
      closed = once(child, 'close')
      base = await listening(child)
    }
    const stop = async () => {
      child?.kill()
      await closed
      child = undefined
    }
    await start()
    const get = (path: string, actor = 'member') => fetch(base + '/api/' + path, { headers: { Cookie: 'test=' + actor } })
    const replay = (item: string, actor: string, owner = actor) =>
      fetch(base + '/api/legacy-browser-terminals/old-terminal/' + item, {
        method: 'POST', headers: { Cookie: 'test=' + actor, 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner, text: '原终端回执', steer: false, replay: true, attachments: [] }),
      })
    assert.equal((await replay('retired-item', 'anonymous')).status, 401)
    assert.equal((await replay('retired-item', 'admin', 'member')).status, 401)
    assert.equal((await replay('retired-item', 'member')).status, 403)
    assert.deepEqual(await (await replay('retired-item', 'admin')).json(), { state: 'retired' })
    assert.equal((await replay('browser-only-item', 'admin')).status, 409)
    writeFileSync(hold, 'b'.repeat(32))
    assert.equal((await replay('retired-item', 'admin')).status, 503)
    renameSync(hold, hold + '.tested')
    assert.deepEqual(terminalProofs, ['member:retired-item', 'admin:retired-item', 'admin:browser-only-item'])
    const original = 'sessions/claude-code/' + automatic.id
    const view = await (await get('overview')).json()
    assert.equal(view.sessions.filter((item: { id: string }) => item.id === automatic.id).length, 1)
    assert.partialDeepStrictEqual(view.sessions.find((item: { id: string }) => item.id === automatic.id),
      { liveTerminal: 'automatic', archived: false, status: 'busy' })
    assert.equal(view.folders.some((folder: { id: string }) => folder.id === 'local-iterm-archive'), false)
    assert.deepEqual((await (await get('archive?q=' + automatic.id)).json()).sessions, [])
    assert.equal((await get(original, 'anonymous')).status, 401)
    const current = await (await get(original)).json()
    assert.equal(current.session.id, automatic.id)
    assert.ok(current.nextBefore)
    const previous = await (await get(original + '/history?before=' + current.nextBefore)).json()
    assert.deepEqual([...previous.messages, ...current.messages].map(message => message.text), prompts)
    const alias = await (await get('sessions/claude-code/local-claude-' + automatic.id)).json()
    assert.equal(alias.session.id, automatic.id)

    assert.equal((await (await get(original, 'admin')).json()).session.unreadReplyId, undefined)
    register(automatic.id, 'idle')
    appendFileSync(sourceFile(automatic.id), JSON.stringify({ type: 'assistant', uuid: 'visible-reply', timestamp: new Date().toISOString(),
      message: { content: '活动终端给两位读者的答复' } }) + '\n')
    await delay(2200)
    const unread = 'visible-reply.0'
    assert.equal((await (await get(original)).json()).session.unreadReplyId, unread)
    assert.equal((await (await get('overview')).json()).sessions.find((item: { id: string }) => item.id === automatic.id).sidebarState.unseen, true)
    const read = (path: string, message: string, actor = 'member') => fetch(base + '/api/' + path + '/read', {
      method: 'POST', headers: { Cookie: 'test=' + actor, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
    })
    assert.equal((await read(original, unread, 'anonymous')).status, 401)
    assert.equal((await read(original, 'stale-reply.0')).status, 200)
    assert.equal((await (await get(original)).json()).session.unreadReplyId, unread)
    assert.equal((await read('sessions/claude-code/local-claude-' + automatic.id, unread)).status, 200)
    assert.equal((await (await get(original)).json()).session.unreadReplyId, undefined)
    assert.equal((await (await get(original, 'admin')).json()).session.unreadReplyId, unread)

    appendFileSync(sourceFile(automatic.id), JSON.stringify({ type: 'assistant', uuid: 'last-before-close',
      message: { content: [{ type: 'text', text: '进程退出前的最后答复' }] } }) + '\n')
    register(restricted.id)
    await delay(2200)
    assert.equal((await get('sessions/claude-code/' + restricted.id)).status, 404)
    assert.equal((await get('sessions/claude-code/local-claude-' + restricted.id)).status, 404)
    assert.equal((await get('sessions/claude-code/local-claude-' + restricted.id, 'admin')).status, 404)
    assert.equal((await read('sessions/claude-code/' + restricted.id, unread)).status, 404)
    const privateView = await (await get('sessions/claude-code/' + restricted.id, 'admin')).json()
    assert.equal(privateView.session.folder, privateFolder.id)
    assert.deepEqual(privateView.messages.map((message: { text: string }) => message.text), ['已登记的网页记录', '私有续问', '私有答复'])
    assert.equal((await (await get('overview')).json()).sessions.some((item: { id: string }) => item.id === restricted.id), false)
    const fallback = await (await get(original)).json()
    assert.equal(fallback.session.archived, true)
    assert.equal(fallback.session.folder, archive.id)
    assert.equal(fallback.messages.at(-1)?.text, '进程退出前的最后答复')
    assert.equal((await (await get(original + '/history?before=' + fallback.nextBefore)).json()).messages[0]?.text, prompts[0])

    register(privateNativeId)
    await delay(2200)
    assert.equal((await get('sessions/claude-code/' + privateNativeId)).status, 404)
    assert.equal((await get('sessions/claude-code/local-claude-' + privateNativeId)).status, 404)
    assert.equal((await (await get('overview')).json()).sessions.some((item: { id: string }) => item.id === privateNativeId), false)

    register(newAutomatic)
    transcript(newAutomatic, ['接管后的自动会话'])
    await delay(2200)
    assert.equal((await (await get('sessions/claude-code/' + newAutomatic)).json()).session.archived, false)
    await stop()
    register(restricted.id)
    const backupPath = join(scratch.path, 'automatic-backup')
    const backup = await backupWorkspace('native', native, backupPath)
    assert.equal(backup.counts.legacy_automatic_history, 2)
    assert.ok(Number(backup.counts.terminal_session_reads) >= 2)
    const restored = join(scratch.path, 'restored')
    const restoredManifest = await restoreWorkspace(backupPath, restored)
    assert.equal(restoredManifest.counts.legacy_automatic_history, 2)
    assert.equal(restoredManifest.counts.terminal_session_reads, backup.counts.terminal_session_reads)
    await start(restored)
    const list = await (await get('archive?q=new-automatic')).json()
    assert.deepEqual(list.sessions.map(({ id, archived }: { id: string; archived: boolean }) => [id, archived]), [[newAutomatic, true]])
    const captured = await (await get('sessions/claude-code/local-claude-' + newAutomatic)).json()
    assert.equal(captured.session.id, newAutomatic)
    assert.equal(captured.messages[0]?.text, '接管后的自动会话')
    assert.equal((await get('sessions/claude-code/' + newAutomatic, 'anonymous')).status, 401)
    assert.equal((await (await get(original)).json()).messages.at(-1)?.text, '进程退出前的最后答复')

    // A file in a different project with the same ID cannot replace the observed source.
    renameSync(sourceFile(automatic.id), sourceFile(automatic.id) + '.saved')
    mkdirSync(join(home, 'projects', 'unrelated'))
    writeFileSync(join(home, 'projects', 'unrelated', automatic.id + '.jsonl'),
      JSON.stringify({ type: 'user', message: { content: '不同项目的同名正文' } }) + '\n')
    const sealedFallback = await (await get(original)).json()
    assert.equal(sealedFallback.messages[0]?.text, '封存的早期记录')

    const whileHeld = 'automatic-observed-during-hold'
    writeFileSync(hold, 'a'.repeat(32))
    register(whileHeld)
    transcript(whileHeld, ['停写期间仍可查看'])
    await delay(2200)
    assert.equal((await (await get('sessions/claude-code/' + whileHeld)).json()).messages[0]?.text, '停写期间仍可查看')
    assert.partialDeepStrictEqual(await (await get('runtime/migration-hold', 'admin')).json(), { state: 'held', writes: 0 })
    await stop()
    const held = await backupWorkspace('native', restored, join(scratch.path, 'held-backup'))
    assert.equal(held.counts.legacy_automatic_history, 2)
    assert.equal(held.counts.terminal_session_reads, restoredManifest.counts.terminal_session_reads)

    const reassigned = new Repository(join(restored, 'native.sqlite'), false, false, true, true, host, 'native-takeover')
    try {
      reassigned.submit('private-rebind', { session: restricted }, '私有续问绑定已观察编号', [], admin)
      assert.equal(reassigned.claim()?.item.id, 'private-rebind')
      reassigned.settle(restricted, 'private-rebind', { text: '已转入私有会话', model: 'fixture', nativeId: newAutomatic })
    } finally { reassigned.close() }
    await start(restored)
    assert.equal((await get('sessions/claude-code/' + newAutomatic)).status, 404)
    assert.equal((await get('sessions/claude-code/local-claude-' + newAutomatic)).status, 404)
    assert.deepEqual((await (await get('archive?q=new-automatic')).json()).sessions, [])
  } finally {
    child?.kill()
    await closed
    identity.closeAllConnections()
    await new Promise<void>(done => identity.close(() => done()))
  }
})
