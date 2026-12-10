import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { installLegacyPeerArchive, readLegacyPeerArchive, stageLegacyPeerHistory, verifyLegacyPeerHistory } from '../server/legacy-peer-history.ts'
import { PeerInbox } from '../server/peer-inbox.ts'
import { PeerMessages } from '../server/peer-messages.ts'
import { PeerTransfers } from '../server/peer-transfers.ts'
import { Repository } from '../server/repository.ts'
import { databaseName } from '../server/storage-snapshot.ts'

const created = 1_730_000_000.123456
const textRow = (id: string, created_at = created, peer_key = 'paired-device') => ({
  id, peer_key, peer_name: '远端节点', direction: 'in', kind: 'text', status: 'received',
  created_at, updated_at: created_at, read_at: null, text: id, error: '', sender: { id: 'paired-device' },
})

test('live archive install leaves the workspace writable while staging and preserves empty paired conversations', async () => {
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 8, 0x53)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const fileId = 'savedlocalfile'
  const file = { ...textRow(fileId, created + 1), kind: 'file', file_name: '原件.txt', file_size: bytes.length,
    done_bytes: bytes.length, sha256: digest }
  const rows = [textRow('existing-receipt'), file]
  let pauseDownload: (() => void) | undefined
  let logDownload: (() => void) | undefined
  let sourceReads = 0
  const server = createServer((req, res) => {
    sourceReads++
    const path = new URL(req.url!, 'http://127.0.0.1').pathname
    if (path.endsWith('/download')) {
      logDownload?.()
      const release = () => { res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes) }
      if (pauseDownload) pauseDownload = release
      else release()
      return
    }
    const payload = path.endsWith('/sessions') ? { viewer: { id: 'owner', superuser: true } }
      : path.endsWith('/node') ? { config: { node_id: 'local-device' } }
      : path.endsWith('/messages') ? [{ key: 'paired-device', name: '历史节点' }, { key: 'empty-device', name: '空会话' }]
      : path.endsWith('/paired-device') ? rows : []
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const db = new DatabaseSync(':memory:')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const source = { origin: `http://127.0.0.1:${address.port}`, token: 'fixture-owner' }
    await assert.rejects(installLegacyPeerArchive(db, source, 'different-owner', () => true), { status: 403 })
    await assert.rejects(installLegacyPeerArchive(db, source, 'owner', () => false), { status: 503 })
    assert.equal(readLegacyPeerArchive(db), undefined)
    const seen = new Promise<void>(resolve => { logDownload = resolve })
    pauseDownload = () => {}
    const running = installLegacyPeerArchive(db, source, 'owner', () => true)
    await seen
    db.exec('BEGIN IMMEDIATE; CREATE TABLE unrelated_work (value TEXT); INSERT INTO unrelated_work VALUES (\'still writable\'); COMMIT')
    const release = pauseDownload
    pauseDownload = undefined
    release!()
    const archive = await running
    assert.equal(db.prepare('SELECT value FROM unrelated_work').get()?.value, 'still writable')
    assert.deepEqual(readLegacyPeerArchive(db), archive)
    assert.partialDeepStrictEqual(archive.proof, { messages: 2, conversations: 1, files: 1, availableFiles: 1 })
    const messages = new PeerMessages(db)
    assert.deepEqual(messages.list([], archive.threads).map(({ key, name, peerId }) => [key, name, peerId]),
      [['paired-device', '历史节点', undefined], ['empty-device', '空会话', undefined]])
    assert.deepEqual(messages.page('empty-device'), { items: [], nextBefore: null })
    const notified: string[] = []
    const transfers = new PeerTransfers(db, 'local-device', () => '', (_id, _name, text) => notified.push(text))
    assert.deepEqual(Buffer.concat([...transfers.download(fileId).chunks]), bytes)
    const filePayload = { id: fileId, name: file.file_name, size: bytes.length, sha256: digest, text: file.text,
      sender: { id: 'paired-device' } }
    assert.equal(transfers.offer(filePayload).status, 'received')
    const boundary = 4 * 1024 * 1024
    assert.deepEqual(transfers.chunk(fileId, boundary - 4, bytes.subarray(boundary - 4)), { ok: true })
    assert.throws(() => transfers.chunk(fileId, boundary - 4, Buffer.alloc(12)), { status: 409 })
    assert.equal((await transfers.complete(fileId)).created_at, created + 1)
    assert.deepEqual(notified, [])
    const receipt = new PeerInbox(db, 'local-device').receive({ id: 'existing-receipt',
      sender: { id: 'paired-device' }, text: 'existing-receipt' })
    assert.equal(receipt.created_at, created)
    assert.equal(messages.page('paired-device').items.length, 2)
    const reads = sourceReads
    assert.deepEqual(await installLegacyPeerArchive(db, source, 'owner', () => true), archive)
    assert.equal(sourceReads, reads)
  } finally {
    pauseDownload?.()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
  }
})

test('legacy timestamp pagination retains boundary ties and alias keys', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'lingnet-legacy-node-pages-'))
  const destination = join(parent, 'stage')
  const rows = [textRow('older', created - 1), textRow('tie-a'), textRow('tie-b', created, 'old-pair'), textRow('tie-c'),
    ...Array.from({ length: 499 }, (_, index) => textRow('later-' + index, created + 1 + index))]
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1')
    const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : Infinity
    const payload = url.pathname.endsWith('/messages')
      ? [{ key: 'paired-device', peer_id: 'old-pair' }, { key: 'old-pair', peer_id: null }]
      : rows.filter(row => row.created_at < before).slice(-500)
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const result = await stageLegacyPeerHistory('http://127.0.0.1:' + address.port, 'fixture-admin', 'local-device', destination)
    assert.equal(result.messages, rows.length)
    assert.equal(result.conversations, 1)
    assert.deepEqual(await verifyLegacyPeerHistory(destination), { nodeId: 'local-device', ...result })
    const manifest = join(destination, 'legacy-peer-history.json')
    const evidence = readFileSync(manifest, 'utf8')
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(evidence), messages: result.messages + 1 }))
    await assert.rejects(verifyLegacyPeerHistory(destination), /计数不匹配/)
    writeFileSync(manifest, evidence)
    const file = join(destination, databaseName('demo'))
    const repo = new Repository(file)
    try {
      const messages = new PeerMessages(repo.db)
      const found = []
      let before: string | undefined
      for (;;) {
        const page = messages.page('paired-device', before)
        found.unshift(...page.items)
        if (page.nextBefore === null) break
        before = page.nextBefore
      }
      assert.deepEqual(found.map(item => item.id), rows.map(row => row.id))
      assert.equal(found[1]?.createdAt, created * 1000)
      assert.deepEqual(messages.page('old-pair').items, [])
    } finally { repo.close() }
    appendFileSync(file, Buffer.from([0]))
    await assert.rejects(verifyLegacyPeerHistory(destination), /SHA-256 不匹配/)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (readdirSync(parent).includes('stage')) {
      for (const name of readdirSync(destination)) unlinkSync(join(destination, name))
      rmdirSync(destination)
    }
    rmdirSync(parent)
  }
})

test('legacy node staging rejects source drift and quarantines stable replacements', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'lingnet-legacy-node-conflict-'))
  let file = false, stable = false
  let scans = 0, downloads = 0
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://127.0.0.1').pathname
    if (path.endsWith('/download')) {
      if (path.includes('chunked')) {
        response.writeHead(200)
        response.write('a')
        response.end(path.includes('chunkedlong') ? 'bcd' : 'b')
        return
      }
      const payload = path.includes('wrongsize') ? 'test' : stable || ++downloads % 2 === 1 ? 'bad' : 'new'
      response.writeHead(200, { 'Content-Length': Buffer.byteLength(payload) }).end(payload)
      return
    }
    const row = textRow('checksum01')
    let payload: object
    if (path.endsWith('/messages')) { scans += 1; payload = [{ key: 'paired-device' }] }
    else if (file) {
      const item = { ...row, kind: 'file', file_name: 'proof.txt', file_size: 3, done_bytes: 3, sha256: '0'.repeat(64) }
      payload = [item, ...['wrongsize01', 'chunkedlong01', 'chunkedshort01'].map(id => ({ ...item, id }))]
    } else payload = [{ ...row, text: scans === 1 ? 'before' : 'changed' }]
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const stage = () => stageLegacyPeerHistory('http://127.0.0.1:' + address.port, 'fixture-admin', 'local-device', join(parent, 'stage'))
    await assert.rejects(stage(), /迁移期间变化/)
    file = true
    await assert.rejects(stage(), /附件在读取期间变化/)
    assert.deepEqual(readdirSync(parent), [])
    stable = true
    const result = await stage()
    assert.partialDeepStrictEqual(result, { files: 4, availableFiles: 0, missingFiles: 4, changedFiles: 4, bytes: 0 })
    const stageDir = join(parent, 'stage')
    assert.deepEqual(await verifyLegacyPeerHistory(stageDir), { nodeId: 'local-device', ...result })
    const repo = new Repository(join(stageDir, databaseName('demo')))
    try {
      const items = new PeerMessages(repo.db).page('paired-device').items
      assert.equal(items.length, 4)
      assert.ok(items.every(row => row.error?.includes('原件不可取回') && !row.file?.download))
      assert.throws(() => new PeerTransfers(repo.db, 'local-device').download('checksum01'), { status: 404 })
    } finally { repo.close() }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    const stageDir = join(parent, 'stage')
    if (readdirSync(parent).includes('stage')) {
      for (const name of readdirSync(stageDir)) unlinkSync(join(stageDir, name))
      rmdirSync(stageDir)
    }
    rmdirSync(parent)
  }
})
