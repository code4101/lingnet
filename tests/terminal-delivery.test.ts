import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { iterm2 } from '../server/iterm2.ts'
import { TerminalDelivery, terminalWrite } from '../server/terminal-delivery.ts'
import type { SessionRef } from '../src/domain.ts'

const tab = '12345678-1234-1234-1234-123456789abc'
const target: SessionRef = { ai: 'claude-code', id: 'local-iterm-' + tab }

test('iTerm2 writes only to a foreground tab and passes bracketed text as data', async () => {
  let foreground = false
  const writes: string[][] = []
  const desktop = iterm2(async (executable, args, script) => {
    if (basename(executable) === 'ps') {
      assert.deepEqual(args, ['-o', 'stat=', '-p', '1234'])
      return foreground ? 'S+\n' : 'S\n'
    }
    assert.match(script!, /unique id of s is targetId/)
    writes.push(args)
    return 'ok\n'
  })
  const body = terminalWrite({ parts: [{ text: '一行 "引号"' }, { text: '多行\r\n文字' }] }, false)
  assert.deepEqual(body.parts, ['\x1b[200~一行 "引号"\x1b[201~', '\x1b[200~多行\n文字\x1b[201~'])
  assert.throws(() => terminalWrite({ text: '\x1b[201~\n' }, false), /控制字符/)
  assert.throws(() => terminalWrite({ parts: [{ path: '/outside' }] }, false), /须为文本/)
  assert.throws(() => terminalWrite({ key: 'custom-command' }, true), /不支持/)
  assert.equal(await desktop.write(tab, 1234, body.parts, body.submit, () => true), false)
  foreground = true
  assert.equal(await desktop.write(tab, 1234, body.parts, body.submit, () => false), false)
  assert.equal(await desktop.write(tab, 1234, body.parts, body.submit, () => true), true)
  assert.deepEqual(writes, [['-', tab, '1', ...body.parts]])
  assert.deepEqual(terminalWrite({ key: 'ctrl-c' }, true), { parts: ['\x03'], submit: false })
})

test('terminal receipts serialize a tab, survive reopen and distinguish a retryable failure from ambiguity', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-delivery-'))
  const file = join(scratch.path, 'journal.sqlite')
  const db = new DatabaseSync(file)
  const alternate = new DatabaseSync(file)
  try {
    const store = new TerminalDelivery(db)
    const other = new TerminalDelivery(alternate)
    const input = terminalWrite({ text: '消息' }, false)
    let release!: (value: boolean) => void
    const gate = new Promise<boolean>(resolve => { release = resolve })
    const running = store.send(target, 'first', input, () => gate)
    assert.deepEqual(other.status(target), { id: 'first', state: 'sending' })
    await assert.rejects(other.send(target, 'second', input, async () => assert.fail()), /在发送或待核对/)
    assert.throws(() => other.reconcile(target, 'first', false), /无法核对/)
    release(true)
    await running
    await other.send(target, 'first', input, async () => assert.fail())
    await assert.rejects(other.send(target, 'first', terminalWrite({ text: '变化' }, false), async () => assert.fail()), /其他输入/)
    await assert.rejects(other.send(target, 'missed', input, async () => false), /未送达/)
    await store.send(target, 'missed', input, async () => true)
    await assert.rejects(store.send(target, 'ambiguous', input, async () => { throw new Error('lost reply') }), /送达情况未知/)
    const reopened = new DatabaseSync(file)
    try {
      const restored = new TerminalDelivery(reopened)
      assert.deepEqual(restored.status(target), { id: 'ambiguous', state: 'uncertain' })
      await assert.rejects(restored.send(target, 'ambiguous', input, async () => assert.fail()), /待核对/)
      restored.reconcile(target, 'ambiguous', false)
      await restored.send(target, 'ambiguous', input, async current => { assert.ok(current()); return true })
      assert.equal(restored.status(target), null)
    } finally { reopened.close() }
  } finally { alternate.close(); db.close(); scratch.remove() }
})

test('expired terminal attempts require reconciliation and cannot settle the next attempt', async () => {
  const db = new DatabaseSync(':memory:')
  let now = 1
  try {
    const store = new TerminalDelivery(db, () => now)
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    const input = terminalWrite({ text: '会话提问' }, false)
    const expired = store.send(target, 'restart', input, async current => {
      await ready
      assert.equal(current(), false)
      return false
    })
    now += 60_001
    assert.deepEqual(store.status(target), { id: 'restart', state: 'uncertain' })
    await assert.rejects(store.send(target, 'restart', input, async () => assert.fail()), /待核对/)
    store.reconcile(target, 'restart', false)
    await store.send(target, 'restart', input, async current => current())
    release()
    await assert.rejects(expired, /已进入核对/)
    await store.send(target, 'restart', input, async () => assert.fail())
  } finally { db.close() }
})
