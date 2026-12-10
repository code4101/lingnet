import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { LiveClaudeTerminals } from '../server/live-terminals.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import type { TerminalDesktop, TerminalTab } from '../server/iterm2.ts'
import { Repository } from '../server/repository.ts'
import type { Session } from '../src/domain.ts'

test('iTerm2 history spans native threads across restart with stable, tab-scoped paging', async t => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-history-'))
  const home = scratch.path
  const database = join(home, 'workspace.sqlite')
  let db = new DatabaseSync(database)
  const tabs = new Map<number, TerminalTab>([
    [733, { id: '12345678-1234-1234-1234-123456789abc', title: '主标签', position: 0 }],
    [734, { id: '87654321-1234-1234-1234-123456789abc', title: '独立标签', position: 1 }],
  ])
  const desktop: TerminalDesktop = {
    async tabs(pids) { return new Map(pids.flatMap(pid => tabs.has(pid) ? [[pid, tabs.get(pid)!]] : [])) },
    async screen() { return '' },
    async write() { assert.fail('history must not write to the terminal') },
  }
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const open = () => new LiveClaudeTerminals(home, desktop, () => true, new TerminalHistory(db))
  const register = (pid: number, sessionId: string) => writeFileSync(join(home, 'sessions', pid + '.json'), JSON.stringify({
    pid, sessionId, kind: 'interactive', status: 'idle', statusUpdatedAt: now,
  }))
  const transcript = (id: string, contents: string[]) => {
    const file = join(home, 'projects', 'fixture', id + '.jsonl')
    const rows = contents.map((text, index) => JSON.stringify({
      type: 'user', uuid: 'shared-row-' + index, message: { content: text },
    }))
    writeFileSync(file, rows.join('\n') + '\n')
    return file
  }
  try {
    mkdirSync(join(home, 'sessions'))
    mkdirSync(join(home, 'projects', 'fixture'), { recursive: true })
    register(733, 'native-first')
    register(734, 'private-other')
    const oldFile = transcript('native-first', Array.from({ length: 42 }, (_, index) => '旧消息 ' + (index + 1)))
    transcript('private-other', ['另一标签的内容'])
    let live = open()
    const [first, other] = (await live.overview()).sessions
    const beforeSwitch = await live.conversation((await live.find(first!))!)
    assert.equal(beforeSwitch.messages.length, 35)
    const oldCursor = beforeSwitch.nextBefore
    assert.match(String(oldCursor), /^t\./)
    register(733, 'native-next')
    transcript('native-next', ['接替消息'])
    db.close()
    db = new DatabaseSync(database)
    live = open()
    const row = (await live.find(first!))!
    const latest = await live.conversation(row)
    assert.equal(latest.session.id, beforeSwitch.session.id)
    assert.notEqual(latest.terminalThread, beforeSwitch.terminalThread)
    assert.deepEqual(latest.messages.slice(-2).map(item => item.text), ['旧消息 42', '接替消息'])
    assert.equal(latest.nextBefore, oldCursor)
    const past = await live.history(row, oldCursor!)
    assert.deepEqual(past.messages.map(item => item.text), Array.from({ length: 7 }, (_, index) => '旧消息 ' + (index + 1)))
    assert.equal(past.nextBefore, null)
    assert.notEqual(past.messages[0]?.id, latest.messages.at(-1)?.id)
    await assert.rejects(live.history((await live.find(other!))!, oldCursor!), { status: 404 })
    await assert.rejects(live.history(row, 't.1.9007199254740992'), { status: 400 })
    unlinkSync(join(home, 'sessions', '733.json'))
    now += 2001
    assert.equal(await live.find(first!), undefined)
    const archived = live.archived(first!)
    assert.ok(archived)
    const closed = await live.archivedConversation(archived)
    const { terminalState, ...session } = latest.session
    assert.equal(terminalState, 'idle')
    assert.deepEqual(closed.session, { ...session, folder: 'local-iterm-archive', archived: true })
    assert.deepEqual(closed.messages, latest.messages)
    assert.deepEqual(await live.archivedHistory(archived, oldCursor!), past)
    unlinkSync(oldFile)
    now += 2001
    const available = await live.archivedConversation(archived)
    assert.deepEqual(available.messages.map(item => item.text), ['接替消息'])
    assert.equal(available.nextBefore, null)
  } finally { db.close(); scratch.remove() }
})

test('terminal and ordinary archives share ordering, filtering and pagination', () => {
  const repo = new Repository(':memory:')
  try {
    const history = new TerminalHistory(repo.db)
    const folder = repo.createFolder('普通归档', 'codex')
    const saved = repo.submit('ordinary', { draft: { ai: 'codex', id: 'ordinary', folder: folder.id, parent: null } }, '已归档任务', [])
    const regular = repo.archive(saved)
    const tab = (index: number): Session => ({ ai: 'claude-code', id: 'local-iterm-archive-' + index,
      folder: 'local-claude-terminals', name: '测试归档 ' + index, cwd: '/fixtures/terminal-' + index,
      updatedAt: regular.updatedAt + index - 1, parent: null, archived: false, liveTerminal: 'iterm2',
      status: 'idle', memoCount: 0, queueCount: 0 })
    for (let index = 0; index < 64; index++) history.remember(tab(index), 'native-old-' + index)
    history.remember(tab(2), 'native-new-2')
    const active = [tab(63).id]
    const first = repo.archivePage(0, {}, undefined, active)
    assert.equal(first.nextOffset, 60)
    assert.equal(first.sessions[0]?.id, tab(62).id)
    const tail = repo.archivePage(first.nextOffset!, {}, undefined, active)
    assert.equal(tail.nextOffset, null)
    const ids = [...first.sessions, ...tail.sessions].map(session => session.id)
    assert.equal(ids.length, 64)
    assert.deepEqual(repo.archiveCounts(undefined, active), { 'claude-code': 63, codex: 1 })
    assert.deepEqual(repo.archiveCounts({ id: 'member', name: 'Member', superuser: false }, active), { codex: 1 })
    assert.equal(new Set(ids).size, 64)
    assert.deepEqual(ids.slice(-3), [tab(1).id, regular.id, tab(0).id])
    assert.deepEqual(repo.archivePage(0, { q: 'NATIVE-OLD-2', ais: ['claude-code'] }, undefined, active)
      .sessions.some(session => session.id === tab(2).id), true)
    assert.deepEqual(repo.archivePage(0, { q: '/fixtures/terminal-63' }, undefined, active).sessions, [])
    assert.deepEqual(repo.archivePage(0, { ais: ['codex'] }, undefined, active).sessions, [regular])
    assert.equal(repo.archivePage(0, {}, { id: 'member', name: 'Member', superuser: false }, active).sessions
      .some(session => session.liveTerminal), false)
  } finally { repo.close() }
})

test('a workspace that only recorded native thread links regains its closed archive on upgrade', () => {
  const db = new DatabaseSync(':memory:')
  const target = { ai: 'claude-code', id: 'local-iterm-old-workspace' } as const
  try {
    db.exec('CREATE TABLE terminal_history (seq INTEGER PRIMARY KEY,target TEXT NOT NULL,thread TEXT NOT NULL,UNIQUE(target,thread))')
    const link = db.prepare('INSERT INTO terminal_history (target,thread) VALUES (?,?)')
    link.run(target.id, 'old-thread')
    link.run(target.id, 'newest-thread')
    const history = new TerminalHistory(db)
    const archived = history.archived(target)
    assert.equal(archived?.thread, 'newest-thread')
    assert.equal(archived?.session.name, 'newest-thread')
    assert.equal(history.previous(target, history.segment(target, 'newest-thread')!.seq)?.thread, 'old-thread')
  } finally { db.close() }
})
