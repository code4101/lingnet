import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalRecovery } from '../server/terminal-recovery.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { LiveClaudeTerminals, type TerminalCheckpoint } from '../server/live-terminals.ts'
import { iterm2 } from '../server/iterm2.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { TerminalImageFiles } from '../server/terminal-images.ts'
import { TerminalHandoffFiles } from '../server/terminal-handoff-files.ts'
import { TerminalQueuePlans } from '../server/terminal-queue-plans.ts'

const tab = { ai: 'claude-code', id: 'local-iterm-12345678-1234-1234-1234-123456789abc' } as const

test('manual iTerm2 renewal sends one clear and one handoff on the same process, even across restarts', async t => {
  const parent = join(tmpdir(), 'codeyun')
  mkdirSync(parent, { recursive: true })
  using scratch = mkdtempDisposableSync(join(parent, 'lingnet-manual-renew-'))
  const sessions = join(scratch.path, 'sessions')
  const project = join(scratch.path, 'projects', 'fixture')
  mkdirSync(sessions)
  mkdirSync(project, { recursive: true })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const tabId = tab.id.slice('local-iterm-'.length)
  const writes: string[] = []
  let loseReceipt = false
  const desktop = iterm2(async (executable, args, input) => {
    if (executable === '/bin/ps') return args.includes('-E') ? `703 claude ITERM_SESSION_ID=${tabId}` : 'S+'
    if (args.length === 1) return tabId + '\t手动换新标签\n'
    assert.match(input!, /ASCII character 13/)
    assert.deepEqual(args.slice(0, 3), ['-', tabId, '1'])
    writes.push(args.slice(3).join('').replace(/^\x1b\[200~|\x1b\[201~$/g, ''))
    if (loseReceipt) throw new Error('已写入但退出前丢失回执')
    return 'ok'
  })
  let thread = 'manual-original'
  const register = (next: string) => {
    thread = next
    writeFileSync(join(project, next + '.jsonl'), '')
    writeFileSync(join(sessions, '703.json'), JSON.stringify({
      pid: 703, sessionId: next, kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: now,
    }))
  }
  const append = (type: 'user' | 'assistant', content: string, failure = false) =>
    appendFileSync(join(project, thread + '.jsonl'), JSON.stringify({ type, message: { content }, isApiErrorMessage: failure }) + '\n')
  const database = join(scratch.path, 'terminal.sqlite')
  let db = new DatabaseSync(database)
  const open = () => {
    const live = new LiveClaudeTerminals(scratch.path, desktop, pid => pid === 703, new TerminalHistory(db))
    const delivery = new TerminalDelivery(db, () => now)
    const outbox = new TerminalOutbox(db, delivery, live, () => now)
    const plans = new TerminalQueuePlans(db)
    const recovery = new TerminalRecovery(db, delivery, live, { delay: 10, limit: 3, enabled: false }, () => now, undefined,
      new TerminalHandoffFiles(scratch.path), (previous, successor) => {
        outbox.inheritModelSettings(previous, successor)
        plans.inheritSettings(previous, successor)
      })
    return { live, recovery, outbox, plans }
  }
  let services = open()
  function restart() {
    db.close()
    db = new DatabaseSync(database)
    services = open()
  }
  async function tick() {
    now += 2001
    await services.recovery.tick([tab])
    await services.outbox.tick(undefined, new Set(services.recovery.holds()))
  }
  try {
    register(thread)
    append('user', '最早的人工请求🙂')
    for (let index = 0; index < 67; index++) append('assistant', '过程 ' + index)
    append('assistant', '这条 API 错误不应被带入', true)
    append('user', '继续')
    append('assistant', '最新进度')
    services.outbox.setModelControl(tab, 'original-model', { model: 'sonnet', effort: 'high' }, false)
    await services.outbox.tick()
    services.plans.set(thread, { model: 'sonnet', resource: 'original-supplier', effort: 'high' })
    const start = await services.recovery.startManual(tab, 'request-1', thread, () => true)
    assert.deepEqual(start, { id: 'request-1', phase: 'renew', state: 'scheduled', retries: 0, dueAt: now, manual: true })
    assert.deepEqual(await services.recovery.startManual(tab, 'double-click', thread, () => true), start)
    services.outbox.enqueue(tab, 'while-renewing', '交接后派发')
    await tick()
    assert.deepEqual(writes, ['/clear'])
    restart()
    await tick()
    assert.deepEqual(writes, ['/clear'])

    register('manual-new')
    await tick()
    assert.equal(services.recovery.status(tab)?.phase, 'handoff')
    assert.deepEqual(services.outbox.modelSettings(thread), { model: 'sonnet', effort: 'high' })
    assert.deepEqual(services.plans.settings(thread).settings, { model: 'sonnet', resource: 'original-supplier', effort: 'high' })
    restart()
    loseReceipt = true
    await tick()
    loseReceipt = false
    assert.equal(writes.length, 2)
    const prompt = writes[1]!
    assert.match(prompt, /^换新：先读交接文件 /)
    const file = JSON.parse(prompt.match(/"(?:[^"\\]|\\.)+"/)![0])
    const handoff = readFileSync(file, 'utf8')
    assert.match(handoff, /最早的人工请求🙂/)
    assert.match(handoff, /最新进度/)
    assert.match(handoff, /原生线程编号 manual-original/)
    assert.match(handoff, /中间省略/)
    assert.doesNotMatch(handoff, /这条 API 错误|过程 0\b|\n继续\n/)
    assert.equal(services.recovery.status(tab)?.needsReceipt, true)
    await tick()
    assert.equal(writes.length, 2)
    append('user', prompt)
    await tick()
    assert.equal(services.recovery.status(tab), null)
    assert.equal(writes.at(-1), '交接后派发')
    assert.equal(writes.filter(line => line === '/clear').length, 1)
    assert.equal(writes.filter(line => line === prompt).length, 1)
    assert.deepEqual((await services.live.find(tab))?.session.name, '手动换新标签')
  } finally { db.close() }
})

test('manual renewal holds the queue for review if the terminal transcript changes before clear', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const expected = { thread: 'old', pid: 101, offset: 180, idle: true }
    let snapshot = expected
    const writes: string[][] = []
    const live = {
      async checkpoint() { return snapshot },
      async manualHandoff() { return { ...expected, document: '文档' } },
      async write(_target: unknown, parts: string[]) { writes.push(parts); return true },
      async acknowledgedAt() { return undefined },
    }
    using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-manual-review-'))
    const recovery = new TerminalRecovery(db, new TerminalDelivery(db), live,
      { enabled: false, delay: 10, limit: 3 }, Date.now, undefined, new TerminalHandoffFiles(scratch.path))
    const start = await recovery.startManual(tab, 'stale-manual', 'old', () => true)
    snapshot = { ...snapshot, offset: 240 }
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.state, 'review')
    assert.match(recovery.status(tab)?.issue ?? '', /新增了记录/)
    assert.deepEqual(recovery.holds(), [tab.id])
    assert.deepEqual(writes, [])
    recovery.cancelManual(tab, start.id)
    assert.deepEqual(recovery.holds(), [])

    snapshot = expected
    await recovery.startManual(tab, 'another-manual', 'old', () => true)
    await recovery.tick([tab])
    snapshot = { ...expected, thread: 'unrelated', pid: 102 }
    await recovery.tick([tab])
    assert.match(recovery.status(tab)?.issue ?? '', /进程已变化/)
    assert.deepEqual(writes, [['/clear']])
  } finally { db.close() }
})

test('Claude transcripts drive repeated iTerm2 rollovers with an original image, restart recovery, and queued delivery', async t => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-iterm-transcript-recovery-'))
  const sessions = join(scratch.path, 'sessions')
  const project = join(scratch.path, 'projects', 'fixture')
  const database = join(scratch.path, 'recovery.sqlite')
  mkdirSync(sessions)
  mkdirSync(project, { recursive: true })
  let now = 1_790_000_000_000
  t.mock.method(Date, 'now', () => now)
  const tabId = tab.id.slice('local-iterm-'.length)
  const picture = {
    type: 'image', source: { type: 'base64', media_type: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZ0AAAAASUVORK5CYII=' },
  } as const
  const writes: string[][] = []
  const lastText = () => writes.at(-1)!.join('')
  const desktop = iterm2(async (executable, args, input) => {
    if (executable === '/bin/ps') return args.includes('-E') ? `703 claude ITERM_SESSION_ID=${tabId}` : 'S+'
    assert.equal(executable, '/usr/bin/osascript')
    if (args.length === 1) return tabId + '\t隔离续流标签\n'
    assert.match(input!, /ASCII character 13/)
    assert.deepEqual(args.slice(0, 3), ['-', tabId, '1'])
    writes.push(args.slice(3).map(part => part.replace(/^\x1b\[200~|\x1b\[201~$/g, '')))
    return 'ok'
  })
  let thread = ''
  let message = 0
  const register = (next: string) => {
    thread = next
    writeFileSync(join(project, next + '.jsonl'), '')
    writeFileSync(join(sessions, '703.json'), JSON.stringify({
      pid: 703, sessionId: next, kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: now,
    }))
  }
  const append = (type: 'user' | 'assistant', content: string | (typeof picture | { type: 'text'; text: string })[],
    failure = false) =>
    appendFileSync(join(project, thread + '.jsonl'), JSON.stringify({
      type, uuid: 'record-' + ++message, message: { content }, ...(failure ? { isApiErrorMessage: true } : {}),
    }) + '\n')
  const fail = () => append('assistant', 'API Error: HTTP 502', true)
  let db = new DatabaseSync(database)
  db.exec(`CREATE TABLE terminal_recovery (
    target TEXT PRIMARY KEY, body TEXT NOT NULL, frozen INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0
  )`)
  const open = () => {
    const live = new LiveClaudeTerminals(scratch.path, desktop, pid => pid === 703, new TerminalHistory(db))
    const delivery = new TerminalDelivery(db, () => now)
    const recovery = new TerminalRecovery(db, delivery, live, { delay: 100, limit: 3, enabled: true }, () => now,
      new TerminalImageFiles(scratch.path))
    return { live, recovery, queue: new TerminalOutbox(db, delivery, live, () => now) }
  }
  let services = open()
  const tick = async () => {
    now += 2_001
    await services.recovery.tick([tab])
    await services.queue.tick(undefined, new Set(services.recovery.holds()))
  }
  const original = '核对并交付原始隔离任务'
  try {
    register('original-thread')
    append('user', [{ type: 'text', text: original }, picture])
    append('assistant', '已经完成第一步核对')
    fail()
    await tick()
    services.queue.enqueue(tab, 'waiting-queue', '续流完成后再发送')
    for (let generation = 1; generation <= 2; generation++) {
      for (let retry = 1; retry <= 3; retry++) {
        assert.equal(services.recovery.status(tab)?.retries, retry)
        await tick()
        assert.match(lastText(), /^继续完成原始请求/)
        append('user', lastText())
        fail()
        await tick()
      }
      assert.equal(services.recovery.status(tab)?.phase, 'renew')
      await tick()
      assert.equal(lastText(), '/clear')
      if (generation === 1) {
        db.close()
        db = new DatabaseSync(database)
        services = open()
        await tick()
        assert.equal(writes.filter(parts => parts.join('') === '/clear').length, 1)
      }
      register('successor-' + generation)
      await tick()
      assert.equal(services.recovery.status(tab)?.phase, 'handoff')
      assert.equal((await services.live.find(tab))?.process.sessionId, thread)
      assert.equal(services.queue.list(tab)[0]?.state, 'pending')
      await tick()
      assert.equal(writes.at(-1)?.length, 2)
      const [prompt, escapedPath] = writes.at(-1)!
      assert.match(prompt, /【原始用户请求】\n核对并交付原始隔离任务/)
      assert.match(prompt, /已经完成第一步核对/)
      const path = escapedPath.replace(/\\([ \\])/g, '$1')
      assert.deepEqual(readFileSync(path), Buffer.from(picture.source.data, 'base64'))
      if (generation === 1) {
        append('user', prompt)
        append('assistant', '仅有文本回显')
        await tick()
        assert.equal(services.recovery.status(tab)?.phase, 'handoff')
        assert.equal(services.queue.list(tab)[0]?.state, 'pending')
        appendFileSync(join(project, thread + '.jsonl'), JSON.stringify({
          type: 'attachment', attachment: { type: 'queued_command', prompt: '[Image #1]\n' + prompt },
        }) + '\n')
        await tick()
        assert.equal(services.recovery.status(tab)?.phase, 'handoff')
        assert.equal(services.queue.list(tab)[0]?.state, 'pending')
      }
      append('user', [{ type: 'text', text: prompt }, picture])
      if (generation === 1) {
        await tick()
        assert.equal(services.recovery.status(tab)?.phase, 'handoff')
        assert.equal(services.queue.list(tab)[0]?.state, 'pending')
        db.close()
        db = new DatabaseSync(database)
        services = open()
        await tick()
        assert.equal(services.recovery.status(tab)?.phase, 'handoff')
        assert.equal(services.queue.list(tab)[0]?.state, 'pending')
        fail()
      } else append('assistant', '已完成原始任务')
      await tick()
    }
    assert.equal(services.recovery.status(tab), null)
    assert.equal(writes.filter(parts => parts.join('') === '/clear').length, 2)
    assert.equal(writes.filter(parts => parts.join('') === '续流完成后再发送').length, 1)
    await tick()
    assert.equal(services.queue.list(tab)[0]?.state, 'confirming')
    append('user', '续流完成后再发送')
    await tick()
    assert.deepEqual(services.queue.list(tab), [])
    const row = await services.live.find(tab)
    assert.ok(row)
    const history = (await services.live.history(row)).messages.map(message => message.text)
    assert.ok(history.includes(original))
    assert.ok(history.includes('已完成原始任务'))
  } finally { db.close() }
})

test('terminal handoff replays the original images after restart and requires image echo', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-handoff-'))
  const path = join(scratch.path, 'recovery.sqlite')
  let db = new DatabaseSync(path)
  let now = 1000
  const images = [Buffer.from('89504e470d0a1a0a01', 'hex'), Buffer.from('ffd8ff02', 'hex')]
  const task = { request: '[Image #1]\n比较这两张图\n[Image #2]', context: '旧消息 [Image #1]',
    images: images.map((image, slot) => 'data:image/' + (slot ? 'jpeg' : 'png') + ';base64,' + image.toString('base64')) }
  let checkpoint: TerminalCheckpoint = { thread: 'native-a', offset: 60, ready: true, idle: false,
    failure: { id: 'failure-a', offset: 50, reason: 'session not found' }, task }
  const writes: string[][] = []
  let echoed = false
  const live = {
    async checkpoint() { return checkpoint },
    async acknowledgedAt(_thread: string, offset: number, _text: string, count?: number) {
      assert.equal(count, 2)
      return echoed ? offset : undefined
    },
    async write(_target: typeof tab, parts: string[]) { writes.push(parts); return true },
  }
  const service = () => new TerminalRecovery(db, new TerminalDelivery(db, () => now), live,
    { delay: 100, limit: 3, enabled: true }, () => now, new TerminalImageFiles(scratch.path))
  try {
    let recovery = service()
    await recovery.tick([tab])
    for (const thread of ['native-b', 'native-c']) {
      now += 101
      await recovery.tick([tab])
      assert.deepEqual(writes.at(-1), ['/clear'])
      db.close()
      db = new DatabaseSync(path)
      recovery = service()
      checkpoint = { thread, offset: 0, ready: true, idle: true }
      await recovery.tick([tab])
      await recovery.tick([tab])
      const parts = writes.at(-1)!
      assert.equal(parts.length, 4)
      assert.match(parts[0]!, /旧消息/)
      assert.match(parts[2]!, /比较这两张图/)
      for (const [slot, index] of [1, 3].entries()) {
        const file = parts[index]!.slice(6, -6).replace(/\\ /g, ' ').replace(/\\\\/g, '\\').trim()
        assert.deepEqual(readFileSync(file), images[slot])
      }
      checkpoint = thread === 'native-b'
        ? { ...checkpoint, offset: 80, idle: false, failure: { id: 'failure-b', offset: 50, reason: 'session not found' },
          task: { request: 'Claude 回显的续流提示', context: '' } }
        : { ...checkpoint, offset: 80, lastAssistant: 50 }
      echoed = false
      await recovery.tick([tab])
      assert.equal(recovery.status(tab)?.phase, 'handoff')
      echoed = true
      await recovery.tick([tab])
    }
    assert.equal(recovery.status(tab), null)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM terminal_recovery_images').get()?.n, 0)
  } finally { db.close(); scratch.remove() }
})

test('terminal recovery changes thread after three observed failures and continues across repeated rollovers and restart', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-recovery-'))
  const path = join(scratch.path, 'recovery.sqlite')
  let db = new DatabaseSync(path)
  let now = 1000
  let thread = 'native-0'
  let offset = 0
  let checkpoint: TerminalCheckpoint
  const writes: string[] = []
  const task = { request: '原始任务：完成隔离交付', context: '已经验证的第一步' }
  const fail = () => {
    offset += 100
    checkpoint = { thread, offset, ready: true, idle: false,
      failure: { id: thread + ':' + offset, offset: offset - 20, reason: 'HTTP 502' }, task }
  }
  fail()
  const adapter = {
    async checkpoint() { return checkpoint },
    async acknowledged() { return true },
    async acknowledgedAt(_thread: string, offset: number) { return offset },
    async write(_target: typeof tab, parts: string[], submit: boolean, current: () => boolean, expected?: TerminalCheckpoint) {
      assert.equal(current(), true)
      assert.equal(submit, true)
      assert.equal(expected?.thread, thread)
      writes.push(parts.join(''))
      return true
    },
  }
  const delivery = () => new TerminalDelivery(db, () => now)
  const service = () => new TerminalRecovery(db, delivery(), adapter, { delay: 100, limit: 3, enabled: true }, () => now)
  try {
    let recovery = service()
    await recovery.tick([tab])
    const queue = new TerminalOutbox(db, delivery(), adapter, () => now)
    queue.enqueue(tab, 'queued', '稍后派发')
    for (let generation = 0; generation < 4; generation++) {
      for (let retry = 1; retry <= 3; retry++) {
        assert.equal(recovery.status(tab)?.phase, 'resume')
        assert.equal(recovery.status(tab)?.retries, retry)
        await recovery.tick([tab])
        const before = writes.length
        now += 101
        await recovery.tick([tab])
        assert.equal(writes.length, before + 1)
        assert.match(writes.at(-1)!, /继续完成原始请求/)
        await recovery.tick([tab])
        assert.equal(writes.length, before + 1)
        fail()
        await recovery.tick([tab])
      }
      assert.equal(recovery.status(tab)?.phase, 'renew')
      now += 101
      await recovery.tick([tab])
      assert.equal(writes.at(-1), '/clear')
      if (generation === 1 || generation === 3) {
        db.close()
        db = new DatabaseSync(path)
        recovery = service()
        await recovery.tick([tab])
        assert.equal(writes.filter(text => text === '/clear').length, generation + 1)
      }
      thread = 'native-' + (generation + 1)
      offset = 0
      checkpoint = { thread, offset, ready: true, idle: true }
      await recovery.tick([tab])
      assert.equal(recovery.status(tab)?.phase, 'handoff')
      const waiting = new TerminalOutbox(db, delivery(), adapter, () => now)
      await waiting.tick(undefined, new Set(recovery.holds()))
      assert.equal(waiting.list(tab)[0]?.state, 'pending')
      await recovery.tick([tab])
      assert.match(writes.at(-1)!, /完成隔离交付/)
      assert.match(writes.at(-1)!, /已经验证的第一步/)
      if (generation < 3) fail()
      else checkpoint = { thread, offset: 100, ready: true, idle: true, lastAssistant: 50 }
      await recovery.tick([tab])
    }
    assert.equal(recovery.status(tab), null)
    assert.deepEqual(recovery.holds(), [])
    const drained = new TerminalOutbox(db, delivery(), adapter, () => now)
    await drained.tick(undefined, new Set(recovery.holds()))
    assert.match(writes.at(-1)!, /稍后派发/)
  } finally { db.close(); scratch.remove() }
})

test('zero terminal continues renew immediately once and apply edited pacing to later handoffs', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 1_000
  let delay = 100
  let checkpoint: TerminalCheckpoint
  const writes: string[] = []
  const failure = (thread: string): TerminalCheckpoint => ({ thread, offset: 100, ready: true, idle: false,
    failure: { id: thread + '-failure', offset: 90, reason: 'HTTP 502' }, task: { request: '原始任务', context: '' } })
  checkpoint = failure('native-first')
  const terminal = {
    async checkpoint() { return checkpoint },
    async acknowledgedAt() { return 0 },
    async write(_target: typeof tab, parts: string[]) { writes.push(parts.join('')); return true },
  }
  try {
    const recovery = new TerminalRecovery(db, new TerminalDelivery(db, () => now), terminal,
      { get delay() { return delay }, limit: 0, enabled: true }, () => now)
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.dueAt, now)
    await recovery.tick([tab])
    assert.deepEqual(writes, ['/clear'])
    checkpoint = { thread: 'native-second', offset: 0, ready: true, idle: true }
    await recovery.tick([tab])
    await recovery.tick([tab])
    assert.match(writes[1]!, /原始任务/)
    delay = 800
    checkpoint = failure('native-second')
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.dueAt, now + 800)
    delay = 200
    now += 799
    await recovery.tick([tab])
    assert.equal(writes.length, 2)
    now++
    await recovery.tick([tab])
    assert.equal(writes[2], '/clear')
  } finally { db.close() }
})

test('terminal recovery resumes on transcript proof after an ambiguous input and leaves a working turn alone', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 10_000
  let writes = 0
  let confirmed = false
  let checkpoint: TerminalCheckpoint = {
    thread: 'native-only', offset: 100, ready: true, idle: false,
    failure: { id: 'failure-1', offset: 80, reason: 'HTTP 503' },
    task: { request: '原任务', context: '已有步骤' },
  }
  const live = {
    async checkpoint() { return checkpoint },
    async acknowledgedAt() { return confirmed ? 150 : undefined },
    async write(): Promise<boolean> { writes++; throw new Error('AppleScript reply lost') },
  }
  try {
    const delivery = new TerminalDelivery(db, () => now)
    const recovery = new TerminalRecovery(db, delivery, live, { delay: 100, limit: 3, enabled: true }, () => now)
    await recovery.tick([tab])
    now += 101
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.state, 'review')
    now += 90_000
    await recovery.tick([tab])
    assert.equal(writes, 1)
    confirmed = true
    checkpoint = { thread: 'native-only', offset: 200, ready: false, idle: false, lastUser: 150 }
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.state, 'waiting')
    assert.equal(delivery.status(tab), null)
    now += 90_000
    await recovery.tick([tab])
    assert.equal(recovery.status(tab)?.state, 'waiting')
    checkpoint = { ...checkpoint, ready: true, idle: true, lastAssistant: 220 }
    await recovery.tick([tab])
    assert.equal(recovery.status(tab), null)
    assert.equal(writes, 1)
  } finally { db.close() }
})
