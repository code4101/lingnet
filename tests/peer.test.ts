import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fetchPeerFile, inspectPeer, peerEndpoint, sendPeerFile, sendPeerText, testPeerSpeed } from '../server/peer-client.ts'
import { peerIdentity } from '../server/peer-identity.ts'
import { transferChunkBytes } from '../server/peer-file.ts'
import { PeerInbox } from '../server/peer-inbox.ts'
import { PeerTransfers } from '../server/peer-transfers.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { fixtureToken, fixtureInboxHeaders, startPeerFixture } from './peer-fixture.ts'

test('node discovery is opt-in with no implicit identity, and its auth failures are bounded', async () => {
  assert.equal(peerIdentity({}), undefined)
  assert.throws(() => peerIdentity({ LINGNET_NODE_ID: 'one' }), /至少 32 位/)
  const peer = peerIdentity({ LINGNET_NODE_ID: 'one', LINGNET_NODE_TOKEN: fixtureToken })!
  for (let attempt = 0; attempt < 30; attempt++) assert.equal(await peer.accepts({ authorization: 'Bearer wrong' }, 1000), 401)
  assert.equal(await peer.accepts({}, 1001), 429)
  assert.equal(await peer.accepts({ 'x-device-token': fixtureToken }, 1002), 200)
  assert.equal(await peer.accepts({}, 301_000), 401)
})

test('node and device-agent aliases accept their own credentials and do not advertise runtimes', async () => {
  const disabled = await startPeerFixture()
  try { assert.equal((await fetch(disabled.origin + '/api/lingnet/manifest')).status, 404) }
  finally { await disabled.stop() }
  const peer = await startPeerFixture('ln2-test-node')
  try {
    const direct = peer.origin + '/api/lingnet'
    const alias = peer.origin + '/api/device-agent'
    const bearer = { Authorization: 'Bearer ' + fixtureToken }
    const device = { 'X-Device-Token': fixtureToken }
    const unauthorized = await fetch(direct + '/manifest', { headers: { Cookie: 'session=fake', 'X-User-Id': 'admin' } })
    assert.equal(unauthorized.status, 401)
    assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer')
    const original = await fetch(direct + '/manifest', { headers: bearer }).then(response => response.json())
    const legacy = await fetch(alias + '/manifest', { headers: device }).then(response => response.json())
    assert.deepEqual(original, legacy)
    assert.equal(original.agent.version, 'v1')
    assert.equal(original.ai_provider.available, false)
    assert.deepEqual(original.runtimes, [])
    assert.equal(JSON.stringify(original).includes(fixtureToken), false)
    assert.deepEqual(await inspectPeer(alias, fixtureToken, 'ln2-test-node'), {
      id: 'ln2-test-node', name: '隔离节点', status: 'degraded', configuredRuntime: '', capabilities: ['speedtest'],
    })
    assert.equal((await fetch(alias + '/config', { method: 'PUT', headers: device })).status, 403)
    assert.equal((await fetch(alias + '/turns', { headers: device })).status, 404)
    assert.equal((await fetch(peer.origin + '/api/health')).status, 200)
  } finally { await peer.stop() }
})

test('both node prefixes serve a bounded speed test and require a peer credential', async () => {
  const peer = await startPeerFixture('speed-target')
  const route = peer.origin + '/api/device-agent/speedtest'
  const other = peer.origin + '/api/lingnet/speedtest'
  const headers = { 'X-Device-Token': fixtureToken }
  try {
    assert.equal((await fetch(route + '?bytes=8')).status, 401)
    assert.equal((await fetch(other + '?bytes=-1', { headers })).status, 422)
    const rtt = await fetch(route, { headers })
    assert.equal(rtt.headers.get('content-encoding'), 'identity')
    assert.equal(rtt.headers.get('cache-control'), 'no-store')
    assert.equal((await rtt.arrayBuffer()).byteLength, 0)
    const beyond = await fetch(route + '?bytes=999999999999', { headers })
    assert.equal((await beyond.arrayBuffer()).byteLength, 16 * 1024 * 1024)
    assert.deepEqual(await fetch(other, { method: 'POST', headers, body: 'sample' }).then(response => response.json()), { bytes: 6 })
    const result = await testPeerSpeed(peer.origin + '/api/lingnet', fixtureToken, 'speed-target', new AbortController().signal)
    assert.deepEqual(result.streams, { download: 4, upload: 8 })
    assert.ok(result.rtt_ms.min >= 0 && result.rtt_ms.avg >= result.rtt_ms.min)
    assert.ok(Object.values(result.download_mbps).every(value => value > 0))
    assert.ok(Object.values(result.upload_mbps).every(value => value > 0))
  } finally { await peer.stop() }
})

test('a speed test rejects incomplete samples before reporting a rate', async () => {
  let corrupt: 'download' | 'upload' = 'download'
  const server = createServer(async (request, response) => {
    const path = new URL(request.url!, 'http://127.0.0.1')
    if (path.pathname.endsWith('/manifest')) {
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ device_id: 'bad-speed-sample', capabilities: ['speedtest'] }))
    }
    if (request.method === 'GET') {
      const requested = Number(path.searchParams.get('bytes'))
      const size = corrupt === 'download' && requested ? requested - 1 : requested
      return response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.alloc(size))
    }
    for await (const _chunk of request) { /* Keep the upload connection open until fully read. */ }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"bytes":0}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const testSpeed = () => testPeerSpeed(`http://127.0.0.1:${address.port}/api/lingnet`, fixtureToken,
      'bad-speed-sample', new AbortController().signal)
    await assert.rejects(testSpeed(), /下载字节数不符/)
    corrupt = 'upload'
    await assert.rejects(testSpeed(), /上传字节数不符/)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('peer checks require an explicit protocol URL and refuse redirects or mismatched identities', async () => {
  assert.equal(peerEndpoint('https://example.com/preview/api/lingnet/').pathname, '/preview/api/lingnet/manifest')
  for (const invalid of ['http://example.com/api/lingnet', 'https://x:y@example.com/api/lingnet',
    'https://example.com/api/lingnet#secret', 'https://example.com/api/lingnet?query=1', 'https://example.com/path']) {
    assert.throws(() => peerEndpoint(invalid))
  }
  let hits = 0
  let behavior = 'redirect'
  const server = createServer((request, response) => {
    hits++
    assert.equal(request.headers.authorization, 'Bearer ' + fixtureToken)
    assert.equal(request.headers['x-device-token'], fixtureToken)
    if (behavior === 'redirect') response.writeHead(302, { Location: '/next-hop' }).end()
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      device_id: 'actual', display_name: 'Old node', enabled: behavior !== 'paused', capabilities: ['file_transfer'],
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/api/device-agent`
  try {
    await assert.rejects(inspectPeer(base, fixtureToken, 'expected'), /跳转/)
    assert.equal(hits, 1)
    behavior = 'manifest'
    await assert.rejects(inspectPeer(base, fixtureToken, 'expected'), /身份与预期不符/)
    const legacy = await inspectPeer(base, fixtureToken, 'actual')
    assert.equal(legacy.id, 'actual')
    assert.equal(legacy.status, 'available')
    behavior = 'paused'
    assert.equal((await inspectPeer(base, fixtureToken, 'actual')).status, 'disabled')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
})

test('retransmission produces one passive note and the peer credential cannot list the inbox', async () => {
  const peer = await startPeerFixture('receive-note', true)
  try {
    const base = peer.origin + '/api/lingnet'
    const proof = { id: 'note-1', destination: 'receive-note', status: 'received' }
    const deliver = (text: string) => sendPeerText(base, fixtureToken, 'receive-note', 'note-1', 'sender-node', 'Other node', text)
    assert.deepEqual(await deliver('Only a note'), proof)
    assert.deepEqual(await deliver('Only a note'), proof)
    await assert.rejects(deliver('Different note'), /HTTP 409/)
    await assert.rejects(sendPeerText(base, fixtureToken, 'other-recipient', 'note-2', 'sender-node', 'Other node', 'Not sent'),
      /身份与预期不符/)
    assert.equal((await fetch(base + '/messages', { headers: { 'X-Device-Token': fixtureToken } })).status, 405)
    assert.equal((await fetch(peer.origin + '/api/peer-inbox', { headers: { Authorization: 'Bearer ' + fixtureToken } })).status, 403)
    const list = await fetch(peer.origin + '/api/peer-inbox', { headers: fixtureInboxHeaders }).then(response => response.json())
    assert.equal(list.items.length, 1)
    assert.equal(list.items[0].text, 'Only a note')
    const overview = await fetch(peer.origin + '/api/overview').then(response => response.json())
    assert.ok(overview.sessions.every((session: { queueCount: number; status: string }) => !session.queueCount && session.status !== 'busy'))
  } finally { await peer.stop() }
})

test('v1 file upload verifies ranges and digest, and download requires inbox management', async () => {
  const peer = await startPeerFixture('receive-file', false, '', true)
  const path = peer.origin + '/api/lingnet/transfers'
  const alias = peer.origin + '/api/device-agent/transfers'
  const inbox = peer.origin + '/api/peer-inbox/transfers'
  const headers = { 'X-Device-Token': fixtureToken }
  const sender = { id: 'sender-node' }
  const data = 'proof-data'
  const sha256 = createHash('sha256').update(data).digest('hex')
  const offer = (id: string, extra = {}) => fetch(path, { method: 'POST', headers,
    body: JSON.stringify({ id, sender, name: 'C:\\secret\\测试.txt', size: data.length, sha256, ...extra }) })
  const chunk = (id: string, offset: number, body: string) => fetch(alias + '/' + id + '/chunks/' + offset, { method: 'PUT', headers, body })
  const complete = (id: string) => fetch(path + '/' + id + '/complete', { method: 'POST', headers })
  try {
    const id = 'incoming01'
    assert.equal((await fetch(path, { method: 'POST', headers: fixtureInboxHeaders })).status, 401)
    const offered = await offer(id).then(response => response.json())
    assert.equal(offered.file_name, '测试.txt')
    assert.equal(offered.status, 'receiving')
    assert.equal((await offer(id, { name: 'different.txt' })).status, 409)
    assert.equal((await fetch(inbox + '/' + id + '/download', { headers: fixtureInboxHeaders })).status, 404)
    const oversized = await fetch(alias + '/' + id + '/chunks/0', {
      method: 'PUT', headers, body: new Uint8Array(transferChunkBytes + 1),
    })
    assert.equal(oversized.status, 413)
    assert.equal((await chunk(id, 6, 'data')).status, 200)
    assert.equal((await chunk(id, 6, 'data')).status, 200)
    assert.equal((await chunk(id, 6, 'DATA')).status, 409)
    assert.equal((await chunk(id, 5, '-d')).status, 409)
    assert.equal((await chunk(id, 9, 'ab')).status, 400)
    assert.equal((await complete(id)).status, 409)
    assert.equal((await chunk(id, 0, 'proof-')).status, 200)
    const receipt = await complete(id).then(response => response.json())
    assert.equal(receipt.status, 'received')
    assert.equal(receipt.done_bytes, data.length)
    assert.deepEqual(await complete(id).then(response => response.json()), receipt)
    assert.deepEqual(await offer(id).then(response => response.json()), receipt)
    assert.equal((await fetch(inbox + '/' + id + '/download', { headers })).status, 403)
    assert.equal((await fetch(path + '/' + id + '/download', { headers })).status, 404)
    const saved = await fetch(inbox + '/' + id + '/download', { headers: fixtureInboxHeaders })
    assert.equal(saved.headers.get('content-length'), String(data.length))
    assert.equal(await saved.text(), data)

    const corrupt = 'incoming02'
    assert.equal((await offer(corrupt)).status, 200)
    assert.equal((await chunk(corrupt, 0, 'wrong-data')).status, 200)
    assert.equal((await complete(corrupt)).status, 409)
    assert.equal((await fetch(inbox + '/' + corrupt + '/download', { headers: fixtureInboxHeaders })).status, 404)
    const abandoned = 'incoming03'
    assert.equal((await offer(abandoned)).status, 200)
    assert.equal((await chunk(abandoned, 6, 'data')).status, 200)
    assert.equal((await fetch(path + '/' + abandoned, { method: 'DELETE', headers })).status, 200)
    assert.equal((await chunk(abandoned, 0, 'proof-')).status, 409)
    assert.equal((await complete(abandoned)).status, 409)
    const empty = 'incoming04'
    assert.equal((await offer(empty, { size: 0, sha256: '' })).status, 200)
    assert.equal((await complete(empty)).status, 200)
    assert.equal(await fetch(inbox + '/' + empty + '/download', { headers: fixtureInboxHeaders }).then(response => response.text()), '')
    const list = await fetch(inbox, { headers: fixtureInboxHeaders }).then(response => response.json())
    assert.deepEqual(list.items.map((item: { status: string }) => item.status), ['received', 'cancelled', 'failed', 'received'])
  } finally { await peer.stop() }
})

test('node inbox survives backup and restore without triggering chat delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-peer-backup-'))
  const source = join(root, 'source'), snapshot = join(root, 'snapshot'), restored = join(root, 'restored')
  const file = { id: 'persistent01', sender: { id: 'other' }, name: 'backup.txt', size: 7 }
  mkdirSync(source)
  try {
    const repo = new Repository(join(source, databaseName('demo')))
    try {
      const inbox = new PeerInbox(repo.db, 'local')
      const payload = { id: 'persistent-note', sender: { id: 'other' }, text: 'snapshot note' }
      const first = inbox.receive(payload)
      assert.deepEqual(inbox.receive(payload), first)
      assert.throws(() => inbox.receive({ ...payload, text: 'conflict' }), /已变更/)
      assert.throws(() => inbox.receive({ ...payload, sender: { id: 'other', display_name: 42 } }), /名称无效/)
      assert.throws(() => inbox.receive({ ...payload, sender: { id: 'local' } }), /发送方无效/)
      const transfers = new PeerTransfers(repo.db, 'local')
      transfers.offer(file)
      transfers.chunk(file.id, 5, Buffer.from('up'))
    } finally { repo.close() }
    const saved = await backupWorkspace('demo', source, snapshot)
    assert.equal(saved.counts.peer_inbox, 1)
    assert.equal(saved.counts.peer_transfers, 1)
    assert.equal(saved.counts.peer_transfer_chunks, 1)
    assert.equal((await restoreWorkspace(snapshot, restored)).quarantined, 0)
    const recovery = new Repository(join(restored, databaseName('demo')))
    try {
      assert.equal(new PeerInbox(recovery.db, 'local').page().items[0]?.id, 'persistent-note')
      const transfers = new PeerTransfers(recovery.db, 'local')
      assert.equal(transfers.offer(file).done_bytes, 2)
      transfers.chunk(file.id, 0, Buffer.from('back-'))
      assert.equal((await transfers.complete(file.id)).status, 'received')
      assert.equal(Buffer.concat([...transfers.download(file.id).chunks]).toString(), 'back-up')
      assert.equal(recovery.claim(), undefined)
    } finally { recovery.close() }
  } finally {
    for (const candidate of readdirSync(root)) {
      const child = join(root, candidate)
      for (const leaf of readdirSync(child)) unlinkSync(join(child, leaf))
      rmdirSync(child)
    }
    rmdirSync(root)
  }
})

test('shared files use node credentials and resolve within the configured roots', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'lingnet-share-'))
  const shared = join(temporary, 'shared'), privateDir = join(temporary, 'shared-private')
  const docs = join(shared, '目录'), file = join(shared, '共享.txt'), hidden = join(shared, '.hidden')
  const privateFile = join(privateDir, 'private.txt'), link = join(shared, 'outside')
  mkdirSync(shared)
  mkdirSync(privateDir)
  mkdirSync(docs)
  writeFileSync(file, 'shared proof')
  writeFileSync(hidden, 'hidden')
  writeFileSync(privateFile, 'private')
  symlinkSync(privateDir, link, 'junction')
  let node: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    node = await startPeerFixture('shared-peer', false, '', false, shared)
    const headers = { 'X-Device-Token': fixtureToken }
    const url = (alias: string, action: string, path: string, query = {}) =>
      node!.origin + '/api/' + alias + '/files/' + action + '?' + new URLSearchParams({ path, ...query })
    const list = url('lingnet', 'list', shared)
    assert.equal((await fetch(list)).status, 401)
    const directory = await fetch(list, { headers }).then(response => response.json())
    assert.equal(directory.total, 2)
    assert.deepEqual(directory.entries.map((item: { name: string; dir: boolean }) => [item.name, item.dir]), [
      ['目录', true], ['共享.txt', false],
    ])
    const checks = await fetch(url('device-agent', 'stat', file, { hash: '1' }), { headers }).then(response => response.json())
    assert.equal(checks.sha256, createHash('sha256').update('shared proof').digest('hex'))
    for (const outside of [privateFile, join(link, 'private.txt'), shared + '/..' + '/shared-private/private.txt']) {
      assert.equal((await fetch(url('lingnet', 'read', outside, { offset: '0', length: '1' }), { headers })).status, 403)
    }
    assert.equal((await fetch(url('device-agent', 'stat', '相对路径.txt'), { headers })).status, 400)
    assert.equal((await fetch(url('lingnet', 'stat', join(shared, 'missing.txt')), { headers })).status, 404)
    assert.equal((await fetch(url('lingnet', 'read', file, { offset: '-1', length: '1' }), { headers })).status, 400)
    const response = await fetch(url('device-agent', 'read', file, { offset: '7', length: '100' }), { headers })
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.equal(await response.text(), 'proof')
    const pack = () => fetch(node!.origin + '/api/lingnet/files/pack', { method: 'POST', headers,
      body: JSON.stringify({ path: shared }) }).then(response => response.json())
    const [first, second] = await Promise.all([pack(), pack()])
    assert.equal(first.is_dir, true)
    assert.match(first.path, /^lingnet-archive:/)
    assert.notEqual(first.path, second.path)
    assert.equal(first.sha256, second.sha256)
    const archive = await fetch(url('device-agent', 'read', first.path, { offset: '0', length: String(first.size) }), { headers })
    const zipped = Buffer.from(await archive.arrayBuffer())
    assert.equal(createHash('sha256').update(zipped).digest('hex'), first.sha256)
    assert.ok(!zipped.includes(Buffer.from('private.txt')))
  } finally {
    await node?.stop()
    for (const path of [link, file, hidden, privateFile]) unlinkSync(path)
    for (const path of [docs, shared, privateDir, temporary]) rmdirSync(path)
  }
})

test('peer file fetch publishes only verified bytes and preserves an existing destination', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'lingnet-pull-'))
  const output = join(temporary, 'result.txt')
  const bytes = 'valid'
  const digest = createHash('sha256').update(bytes).digest('hex')
  let data = 'wrong'
  const server = createServer((request, response) => {
    const route = new URL(request.url!, 'http://127.0.0.1')
    if (route.pathname.endsWith('/files/read')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(data)
      return
    }
    const value = route.pathname.endsWith('/manifest') ? { device_id: 'pull-peer', capabilities: ['files'] }
      : { path: '/shared/result.txt', name: 'result.txt', is_dir: false, size: bytes.length, sha256: digest }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const pull = () => fetchPeerFile('http://127.0.0.1:' + address.port + '/api/lingnet', fixtureToken, 'pull-peer', '/shared/result.txt', output)
    await assert.rejects(pull, /校验失败/)
    assert.deepEqual(readdirSync(temporary), [])
    data = bytes
    const attempts = await Promise.allSettled([pull(), pull()])
    assert.deepEqual(attempts.map(attempt => attempt.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(readFileSync(output, 'utf8'), bytes)
    await assert.rejects(pull, /目标文件已存在/)
    assert.deepEqual(readdirSync(temporary), ['result.txt'])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    for (const name of readdirSync(temporary)) unlinkSync(join(temporary, name))
    rmdirSync(temporary)
  }
})

test('a hosted peer has distinct node and administrator permissions', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-hosted-peer-reveal-'))
  const verifierToken = 'isolated-verifier-' + 'd'.repeat(32)
  let deviceToken = 'old-device-token'
  let unavailable = false
  const checks: string[] = []
  const host = createServer((request, response) => {
    if (request.url === '/verify-peer') {
      assert.equal(request.headers.authorization, 'Bearer ' + verifierToken)
      assert.equal(request.headers.cookie, undefined)
      const token = String(request.headers['x-device-token'])
      checks.push(token)
      return response.writeHead(unavailable ? 503 : token === deviceToken ? 204 : 401).end()
    }
    const account = request.headers.authorization?.match(/^Bearer (owner|viewer)$/)?.[1]
    if (!account) { response.writeHead(401).end(); return }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      id: account, name: account, superuser: account === 'owner',
    }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  let peer: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    const hostOrigin = `http://127.0.0.1:${address.port}`
    peer = await startPeerFixture('hosted-peer', true, hostOrigin + '/identity', true, undefined, {
      deviceAuth: { url: hostOrigin + '/verify-peer', token: verifierToken },
      data: join(scratch.path, 'data'), inboxDir: join(scratch.path, 'inbox'),
      desktopReveal: [process.execPath, '-e', 'require("node:fs").readFileSync(0)'],
    })
    const manifest = peer.origin + '/api/lingnet/manifest'
    const inbox = peer.origin + '/api/peer-inbox'
    const bearer = (token: string) => ({ headers: { Authorization: 'Bearer ' + token } })
    assert.equal((await fetch(manifest, bearer('owner'))).status, 401)
    assert.equal((await fetch(manifest, bearer(fixtureToken))).status, 200)
    const legacy = peer.origin + '/api/device-agent'
    const initial = deviceToken
    assert.equal((await fetch(manifest, bearer(initial))).status, 200)
    const config = await fetch(legacy + '/config', { headers: { 'X-Device-Token': initial, Cookie: 'ignored=token' } })
    assert.equal(config.status, 200)
    assert.equal((await config.json()).display_name, '隔离节点')
    assert.deepEqual(checks, ['owner', initial, initial])
    assert.equal((await fetch(legacy + '/config?token=' + initial)).status, 401)
    assert.equal((await fetch(inbox, bearer(initial))).status, 401)
    assert.equal((await fetch(peer.origin + '/api/overview', { headers: { 'X-Device-Token': initial } })).status, 401)
    deviceToken = 'rotated-device-token'
    assert.equal((await fetch(manifest, bearer(initial))).status, 401)
    assert.equal((await fetch(legacy + '/manifest', { headers: {
      Authorization: 'Bearer ' + initial, 'X-Device-Token': deviceToken,
    } })).status, 200)
    unavailable = true
    assert.equal((await fetch(manifest, bearer(deviceToken))).status, 503)
    assert.equal((await fetch(manifest, bearer(fixtureToken))).status, 200)
    unavailable = false
    assert.equal((await fetch(inbox, bearer(fixtureToken))).status, 401)
    assert.equal((await fetch(inbox, bearer('viewer'))).status, 403)
    assert.deepEqual(await fetch(inbox, bearer('owner')).then(response => response.json()), { items: [], nextBefore: null })
    assert.equal((await fetch(inbox + '/transfers', bearer('viewer'))).status, 403)
    assert.deepEqual(await fetch(inbox + '/transfers', bearer('owner')).then(response => response.json()), { items: [], nextBefore: null })
    const directory = peer.origin + '/api/peer-directory'
    const messages = peer.origin + '/api/peer-messages'
    assert.equal((await fetch(directory, bearer('viewer'))).status, 403)
    assert.equal((await fetch(directory, bearer(fixtureToken))).status, 401)
    assert.equal((await fetch(messages, bearer('viewer'))).status, 403)
    assert.equal((await fetch(messages, bearer(fixtureToken))).status, 401)
    assert.deepEqual(await fetch(messages, bearer('owner')).then(response => response.json()), [])
    assert.equal((await fetch(peer.origin + '/api/overview', bearer('owner')).then(response => response.json())).peerManagement, 'host')
    assert.equal((await fetch(peer.origin + '/api/overview', bearer('viewer')).then(response => response.json())).peerManagement, undefined)
    assert.deepEqual(await fetch(directory, bearer('owner')).then(response => response.json()), {
      local: { id: 'hosted-peer', name: '隔离节点', canExport: false }, peers: [],
    })
    const local = join(scratch.path, 'fixture.txt')
    writeFileSync(local, 'hosted file')
    await sendPeerFile(peer.origin + '/api/lingnet', fixtureToken, 'hosted-peer', 'hostedreveal1', 'other-peer', 'sender', local)
    const action = messages + '/files/hostedreveal1/reveal'
    assert.equal((await fetch(action, { method: 'POST', ...bearer('viewer') })).status, 403)
    assert.equal((await fetch(action, { method: 'POST', ...bearer(fixtureToken) })).status, 401)
    assert.equal((await fetch(action, { method: 'POST', ...bearer('owner') })).status, 200)
  } finally {
    await peer?.stop()
    host.closeAllConnections()
    await new Promise<void>(done => host.close(() => done()))
  }
})
