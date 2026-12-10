import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace, verifyWorkspace } from '../server/storage-snapshot.ts'
import { TerminalDelivery, terminalWrite } from '../server/terminal-delivery.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { TerminalRecovery } from '../server/terminal-recovery.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { LiveClaudeTerminals } from '../server/live-terminals.ts'
import { TerminalImageFiles, terminalImages } from '../server/terminal-images.ts'

test('live workspace backup can be verified and restored without replay or overwrite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-recovery-'))
  const source = join(root, 'source')
  const snapshot = join(root, 'snapshot')
  const candidate = join(root, 'candidate')
  const cwd = join(root, 'project')
  const target = { ai: 'codex', id: 'recovery' } as const
  const files = [{ name: 'proof.txt', type: 'text/plain', bytes: new Uint8Array([31, 41, 59]) }]
  mkdirSync(source)
  const live = new Repository(join(source, databaseName('native')), false, false, true)
  try {
    const folder = live.createFolder('Project', 'codex', undefined, undefined, cwd, 'low')
    live.submit('first', { draft: { ...target, folder: folder.id, parent: null } }, 'finished', files)
    live.setSessionOptions(target, { effort: 'high' })
    const deliveredComment = live.saveComment(target, 'first', { remark: '已归入历史', tag: '' })!
    assert.equal(live.claim()?.item.id, 'first')
    live.settle(target, 'first', { model: 'Codex', text: 'persisted', nativeId: 'proof-thread',
      reportedUsage: { input: 100, output: 10 }, usage: { input: 100, output: 10 } })
    live.setFavorite(target, 'first', true)
    const temporaryComment = live.saveComment(target, 'first', { remark: '导出开始时的第二条', tag: '' })!
    const exportRows = live.exportFeedback({})
    const firstRow = exportRows.next()
    live.removeComment(target, 'first', temporaryComment.id)
    assert.equal([firstRow.value, ...exportRows].map(line => JSON.parse(line.toString('utf8'))).length, 2)
    assert.equal([...live.exportFeedback({})].length, 1)
    live.submit('inflight', { session: target }, 'in flight', [])
    const waitingComment = live.saveComment(target, 'inflight', { remark: '随待确认消息恢复', tag: '' })!
    live.claim()
    live.submit('pending', { session: target }, 'not yet delivered', [], undefined, { allowed: [], effort: 'medium', allowedEfforts: ['medium'] })
    live.addQueueControl(target, 'maintenance-pause', { kind: 'pause', resumeAt: null })
    const tab = { ai: 'claude-code', id: 'local-iterm-12345678-1234-1234-1234-123456789abc' } as const
    const input = terminalWrite({ text: '备份中发生的终端输入' }, false)
    const terminal = new TerminalDelivery(live.db)
    const terminalHistory = new TerminalHistory(live.db)
    terminalHistory.observe(tab, 'history-first')
    terminalHistory.remember({ ...tab, name: '备份中的终端标签', folder: 'local-claude-terminals', parent: null,
      status: 'idle', archived: false, liveTerminal: 'iterm2', updatedAt: 1000, memoCount: 0, queueCount: 0 }, 'history-next')
    const adapter = { async checkpoint() { return undefined }, async acknowledged() { return false }, async write() { return false } }
    const terminalQueue = new TerminalOutbox(live.db, terminal, adapter, Date.now, new TerminalImageFiles(source))
    const recoveryAdapter = { ...adapter, async acknowledgedAt() { return undefined }, async checkpoint() {
      return { thread: 'terminal-native', offset: 60, ready: true, idle: false,
        failure: { id: 'fixture-error', offset: 50, reason: 'HTTP 502' },
        task: { request: '待续流 [Image #1]', context: '', images: ['data:image/png;base64,iVBORw0KGgo='] } }
    } }
    const recoveryConfig = { delay: 100, limit: 3, enabled: true }
    await new TerminalRecovery(live.db, terminal, recoveryAdapter, recoveryConfig).tick([tab])
    const browserProof = { owner: 'test-owner', source: 'legacy-terminal', digest: 'a'.repeat(64), paused: true }
    terminalQueue.enqueue(tab, 'staged-terminal-item', '待演练的队列消息',
      terminalImages([{ name: '备份截图.png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) }]), browserProof)
    await terminal.send(tab, 'terminal-done', input, async () => true)
    let release!: (value: boolean) => void
    const gate = new Promise<boolean>(resolve => { release = resolve })
    const terminalPending = terminal.send(tab, 'terminal-pending', input, () => gate)
    const saved = await backupWorkspace('native', source, snapshot)
    release(true)
    await terminalPending
    assert.deepEqual(await verifyWorkspace(snapshot), saved)
    assert.equal(saved.counts.attachments, 1)
    assert.equal(saved.counts.receipts, 4)
    assert.equal(saved.counts.terminal_deliveries, 2)
    assert.equal(saved.counts.terminal_history, 2)
    assert.equal(saved.counts.terminal_tabs, 1)
    assert.equal(saved.counts.terminal_queue, 1)
    assert.equal(saved.counts.terminal_queue_images, 1)
    assert.equal(saved.counts.terminal_browser_handoffs, 1)
    assert.equal(saved.counts.terminal_recovery, 1)
    assert.equal(saved.counts.terminal_recovery_images, 1)
    assert.equal(saved.counts.queue_controls, 1)
    assert.equal(saved.counts.session_comments, 2)
    assert.equal(saved.counts.session_favorites, 1)
    assert.equal(saved.counts.folder_locations, 1)
    assert.equal(saved.counts.session_locations, 1)
    assert.equal(saved.counts.folder_efforts, 1)
    assert.equal(saved.counts.session_efforts, 1)
    live.settle(target, 'inflight', { model: 'Codex', text: 'after the snapshot' })
    const staged = await restoreWorkspace(snapshot, candidate)
    assert.equal(staged.quarantined, 2)
    assert.deepEqual(staged.counts, saved.counts)
    assert.equal(live.conversation(target).messages.at(-1)?.text, 'after the snapshot')
    assert.equal(live.conversation(target).queue[0]?.state, 'pending')
    const restored = new Repository(join(candidate, databaseName('native')), false, false, true)
    try {
      const restoredTerminal = new TerminalDelivery(restored.db)
      const historical = new TerminalHistory(restored.db)
      const latestTerminal = historical.segment(tab, 'history-next')
      assert.ok(latestTerminal)
      assert.equal(historical.previous(tab, latestTerminal.seq)?.thread, 'history-first')
      assert.equal(historical.archived(tab)?.session.name, '备份中的终端标签')
      const restoredQueue = new TerminalOutbox(restored.db, restoredTerminal, adapter, Date.now, new TerminalImageFiles(candidate))
      assert.equal(restoredQueue.browserReceipt('staged-terminal-item', browserProof), true)
      assert.throws(() => restoredQueue.browserReceipt('staged-terminal-item', { ...browserProof, owner: 'different-owner' }), { status: 409 })
      const restoredRecovery = new TerminalRecovery(restored.db, restoredTerminal, recoveryAdapter, recoveryConfig)
      assert.equal(restoredQueue.paused(tab), true)
      assert.equal(restoredQueue.list(tab)[0]?.state, 'uncertain')
      assert.deepEqual(restoredQueue.list(tab)[0]?.images, ['备份截图.png'])
      assert.equal(restoredRecovery.status(tab)?.state, 'review')
      const imageBytes = restored.db.prepare('SELECT bytes FROM terminal_recovery_images WHERE target=?').get(tab.id)?.bytes
      assert.deepEqual(imageBytes, new Uint8Array(Buffer.from('iVBORw0KGgo=', 'base64')))
      await restoredRecovery.tick([tab])
      assert.equal(restoredRecovery.status(tab)?.state, 'review')
      assert.deepEqual(restoredTerminal.status(tab), { id: 'terminal-pending', state: 'uncertain' })
      await assert.rejects(restoredTerminal.send(tab, 'terminal-pending', input, async () => assert.fail()), /待核对/)
      await restoredTerminal.send(tab, 'terminal-done', input, async () => assert.fail())
      const view = restored.conversation(target)
      assert.equal(view.session.cwd, cwd)
      assert.equal(view.session.effort, 'high')
      assert.equal(restored.overview().folders.find(item => item.id === folder.id)?.effort, 'low')
      assert.equal(restored.overview().folders.find(item => item.id === folder.id)?.cwd, cwd)
      assert.equal(view.messages[1]?.text, 'persisted')
      assert.deepEqual(view.messages[1]?.usage, { input: 100, output: 10 })
      assert.equal(view.messages.some(message => message.text === 'after the snapshot'), false)
      assert.deepEqual(restored.attachment(view.messages[0]!.attachments![0]!.id)?.bytes, files[0]!.bytes)
      assert.deepEqual(view.queue.map(item => item.state), ['uncertain', 'uncertain', 'pending'])
      assert.equal(view.queue[1]?.effort, 'medium')
      assert.deepEqual(view.queue[2]?.control, { kind: 'pause', resumeAt: null })
      assert.deepEqual(restored.nativeThread(target), { nativeId: 'proof-thread', priorUsage: undefined })
      assert.equal(restored.claim(), undefined)
      assert.equal(restored.applyNextQueueControl(), undefined)
      assert.equal(restored.listComments(target, 'first').phase, 'history')
      assert.equal(restored.listComments(target, 'first').items[0]?.id, deliveredComment.id)
      assert.equal(restored.feedbackSnapshot(target, 'first', deliveredComment.id).answer, 'persisted')
      assert.equal(restored.listCollection({ kind: 'favorite' }, 0).items[0]?.message, 'first')
      assert.equal(restored.listComments(target, 'inflight').phase, 'queue')
      assert.equal(restored.listComments(target, 'inflight').items[0]?.id, waitingComment.id)
    } finally { restored.close() }
    await assert.rejects(restoreWorkspace(snapshot, candidate), /EEXIST/)
    await assert.rejects(backupWorkspace('native', source, snapshot), /EEXIST/)
    appendFileSync(join(snapshot, 'workspace.sqlite'), 'corruption')
    await assert.rejects(verifyWorkspace(snapshot), /SHA-256/)
    await assert.rejects(restoreWorkspace(snapshot, join(root, 'invalid')), /SHA-256/)
  } finally {
    live.close()
    for (const folder of readdirSync(root)) {
      const current = join(root, folder)
      for (const name of readdirSync(current)) unlinkSync(join(current, name))
      rmdirSync(current)
    }
    rmdirSync(root)
  }
})

test('backup restores the legacy automatic archive address and reads the latest native history', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-automatic-recovery-'))
  const home = join(scratch.path, 'claude')
  const source = join(scratch.path, 'source')
  const snapshot = join(scratch.path, 'snapshot')
  const restored = join(scratch.path, 'restored')
  const target = { ai: 'claude-code', id: 'original-automatic-thread' } as const
  const project = join(home, 'projects', 'original')
  const record = join(project, target.id + '.jsonl')
  const registration = join(home, 'sessions', process.pid + '.json')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(home, 'sessions'))
  mkdirSync(source)
  writeFileSync(registration, JSON.stringify({ pid: process.pid, sessionId: target.id, kind: 'interactive',
    entrypoint: 'sdk', name: '备份自动会话', status: 'working' }))
  writeFileSync(record, JSON.stringify({ type: 'user', uuid: 'start', message: { content: '原生输入' } }) + '\n')
  const repo = new Repository(join(source, databaseName('native')), false, false, true)
  try {
    const live = new LiveClaudeTerminals(home, undefined, () => true, new TerminalHistory(repo.db), true)
    const row = await live.find(target)
    assert.ok(row)
    assert.equal(await live.rememberAutomatic(row.session, () => true), true)
  } finally { repo.close() }

  assert.equal((await backupWorkspace('native', source, snapshot)).counts.legacy_automatic_history, 1)
  appendFileSync(record, JSON.stringify({ type: 'assistant', uuid: 'finish', message: { content: '退出前最后答复' } }) + '\n')
  unlinkSync(registration)
  await restoreWorkspace(snapshot, restored)

  const candidate = new Repository(join(restored, databaseName('native')), false, false, true)
  try {
    const history = new TerminalHistory(candidate.db)
    const live = new LiveClaudeTerminals(home, undefined, undefined, history, true)
    assert.equal(await live.find(target), undefined)
    const archive = await live.automaticArchive(target)
    assert.ok(archive)
    assert.partialDeepStrictEqual(archive.session, { ...target, archived: true, name: '备份自动会话' })
    assert.deepEqual((await live.automaticHistory(archive)).messages.map(message => message.text), ['原生输入', '退出前最后答复'])
    const otherProject = join(home, 'projects', 'other')
    mkdirSync(otherProject)
    renameSync(record, join(otherProject, target.id + '.jsonl'))
    assert.equal(await live.automaticArchive(target), undefined)
  } finally { candidate.close() }
})

test('offline Claude indexing rejects duplicate, mismatched, and inaccessible recordings', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-automatic-offline-'))
  const home = join(scratch.path, 'claude')
  const file = (id: string, project: string, sessionId = id) => {
    const directory = join(home, 'projects', project)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, id + '.jsonl'), [
      { type: 'user', sessionId, cwd: home, uuid: randomUUID(), message: { role: 'user', content: '在二代离线时提交的任务' } },
      { type: 'assistant', sessionId, uuid: randomUUID(), message: { role: 'assistant', content: '离线会话的答复' } },
      { type: 'custom-title', sessionId, customTitle: '自定义会话名称' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  const [accepted, duplicate, mismatch, privateId] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
  for (const id of [accepted, duplicate, privateId]) file(id, 'original')
  file(duplicate, 'another')
  file(mismatch, 'original', randomUUID())
  const repo = new Repository(join(scratch.path, databaseName('native')), false, false, true)
  try {
    const folder = repo.createFolder('本地网页会话', 'claude-code')
    const web = { ai: 'claude-code', id: 'existing-web-thread' } as const
    repo.submit('web-message', { draft: { ...web, folder: folder.id, parent: null } }, '网页发起的问题', [])
    assert.equal(repo.claim()?.item.id, 'web-message')
    repo.settle(web, 'web-message', { text: '网页会话答复', model: 'claude-fixture', nativeId: privateId })
    const history = new TerminalHistory(repo.db)
    const live = new LiveClaudeTerminals(home, undefined, () => false, history, true)
    const signal = AbortSignal.timeout(5000)
    const visible = (target: Parameters<Repository['legacyAutomaticVisible']>[0], updatedAt?: number) =>
      repo.legacyAutomaticVisible(target, undefined, updatedAt)
    assert.equal(await live.rememberOfflineAutomatic(() => false, signal), false)
    assert.equal(await live.rememberOfflineAutomatic(visible, signal), true)
    assert.equal(await live.rememberOfflineAutomatic(visible, signal), false)
    for (const id of [duplicate, mismatch, privateId]) assert.equal(history.automaticArchive(id), undefined)
    const entry = await live.automaticArchive({ ai: 'claude-code', id: accepted })
    assert.ok(entry)
    assert.partialDeepStrictEqual(entry.session, { name: '自定义会话名称', cwd: home, archived: true })
    assert.deepEqual((await live.automaticHistory(entry)).messages.map(message => message.text),
      ['在二代离线时提交的任务', '离线会话的答复'])
  } finally { repo.close() }
})
