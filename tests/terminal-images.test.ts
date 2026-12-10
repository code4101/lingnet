import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { TerminalDelivery } from '../server/terminal-delivery.ts'
import { TerminalOutbox } from '../server/terminal-outbox.ts'
import { TerminalImageFiles, terminalImagePlan, terminalImages } from '../server/terminal-images.ts'

const tab = { ai: 'claude-code', id: 'local-iterm-image-fixture' } as const
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBIGYfgAAAABJRU5ErkJggg==', 'base64')
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const raw = [{ name: '一.png', bytes: png }, { name: '二.gif', bytes: gif }]
const decoded = (value: string) => value.slice(6, -6).replace(/\\([ \\])/g, '$1')

test('terminal image placeholders keep order and receipt identity follows bytes across delivery roots', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet pictures '))
  const db = new DatabaseSync(':memory:')
  try {
    assert.throws(() => terminalImages([{ name: 'fake.png', bytes: Buffer.from('text') }]), /终端附件/)
    const images = terminalImages(raw)
    assert.throws(() => terminalImagePlan('[Image #1][Image #1]', images, true), /只能引用一次/)
    const plan = terminalImagePlan('前文 [Image #2] 后文', images, true)
    const first = await new TerminalImageFiles(join(scratch.path, 'first')).prepare(plan)
    assert.equal(decoded(first.parts[0]!), '前文 ')
    assert.deepEqual(readFileSync(decoded(first.parts[1]!)), gif)
    assert.equal(decoded(first.parts[2]!), ' 后文')
    assert.deepEqual(readFileSync(decoded(first.parts[3]!)), png)
    const second = await new TerminalImageFiles(join(scratch.path, 'second')).prepare(plan)
    assert.notEqual(first.parts[1], second.parts[1])
    const delivery = new TerminalDelivery(db)
    await delivery.send(tab, 'stable-image', first, async () => true)
    await delivery.send(tab, 'stable-image', second, async () => assert.fail('receipt must deduplicate'))
    const changed = await new TerminalImageFiles(join(scratch.path, 'second')).prepare(
      terminalImagePlan('前文 [Image #1] 后文', images, true))
    await assert.rejects(delivery.send(tab, 'stable-image', changed, async () => assert.fail()), /其他输入/)
  } finally { db.close(); scratch.remove() }
})

test('an image-only outbox item survives restart and waits for image evidence', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-image-queue-'))
  const path = join(scratch.path, 'state.sqlite')
  let db = new DatabaseSync(path)
  let found = false
  const adapter = {
    async checkpoint() { return { idle: true, thread: 'image-thread', offset: 23 } },
    async write(_target: typeof tab, parts: string[]) {
      assert.deepEqual(parts.map(part => readFileSync(decoded(part))), [png, gif])
      return true
    },
    async acknowledged(_thread: string, _offset: number, text: string, imageCount?: number) {
      assert.equal(text, '')
      assert.equal(imageCount, 2)
      return found
    },
  }
  const open = (directory: string) => new TerminalOutbox(db, new TerminalDelivery(db), adapter,
    Date.now, new TerminalImageFiles(join(scratch.path, directory)))
  try {
    const first = open('first')
    first.enqueue(tab, 'images', '', terminalImages(raw))
    db.close()
    db = new DatabaseSync(path)
    let restored = open('recovered')
    const item = restored.list(tab)[0]!
    assert.deepEqual(item.images, ['一.png', '二.gif'])
    const [firstDigest, secondDigest] = item.imageDigests!
    assert.deepEqual(Buffer.from(restored.queuedImage(tab, item.id, 0, firstDigest!)!), png)
    assert.equal(restored.queuedImage({ ...tab, id: 'local-iterm-other' }, item.id, 0, firstDigest!), undefined)
    restored.editMessage(tab, item.id, 'image-edit-token', 'start')
    const receipt = { operation: 'recorded-image-edit', revision: item.editRevision!, actor: 'original-admin' }
    const save = { text: '[Image #2] [Image #1]', retain: [1, 0], files: [], imageNumbering: 'final' as const, receipt }
    assert.throws(() => restored.editMessage(tab, item.id, 'image-edit-token', 'save', {
      ...save, receipt: { ...receipt, revision: '0'.repeat(64) },
    }), { status: 409 })
    restored.editMessage(tab, item.id, 'image-edit-token', 'save', save)
    db.close()
    db = new DatabaseSync(path)
    restored = open('restarted')
    restored.editMessage(tab, item.id, 'image-edit-token', 'save', save)
    assert.throws(() => restored.editMessage(tab, item.id, 'image-edit-token', 'save', { ...save, text: '其他正文' }), { status: 409 })
    assert.throws(() => restored.editMessage(tab, item.id, 'image-edit-token', 'save', {
      ...save, receipt: { ...receipt, actor: 'another-admin' },
    }), { status: 409 })
    assert.equal(restored.list(tab)[0]?.text, '[Image #2] [Image #1]')
    assert.equal(restored.queuedImage(tab, item.id, 0, firstDigest!), undefined)
    assert.deepEqual(Buffer.from(restored.queuedImage(tab, item.id, 0, secondDigest!)!), gif)
    restored.editMessage(tab, item.id, 'image-edit-token', 'start')
    restored.editMessage(tab, item.id, 'image-edit-token', 'save', { text: '', retain: [1, 0], files: [] })
    await restored.tick()
    await restored.tick()
    assert.equal(restored.list(tab)[0]?.state, 'confirming')
    found = true
    await restored.tick()
    assert.equal(restored.list(tab).length, 0)
    restored.editMessage(tab, item.id, 'image-edit-token', 'save', save)
    assert.equal(restored.list(tab).length, 0)
    assert.equal(restored.queuedImage(tab, item.id, 0, firstDigest!), undefined)
    restored.enqueue(tab, 'images', '', terminalImages(raw))
    assert.equal(restored.list(tab).length, 0)
    assert.throws(() => restored.enqueue(tab, 'images', '', terminalImages(raw.slice(0, 1))), /编号/)
  } finally { db.close(); scratch.remove() }
})
