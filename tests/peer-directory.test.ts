import assert from 'node:assert/strict'
import { createServer, request as proxyRequest } from 'node:http'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createClient, RequestError } from '../src/client.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { installPeerRoster, PeerDirectory, peerDirectoryFile, stagePeerDirectory } from '../server/peer-directory.ts'
import { PeerInbox } from '../server/peer-inbox.ts'
import { PeerMessages } from '../server/peer-messages.ts'
import { PeerTransfers } from '../server/peer-transfers.ts'
import { peerFileContents, sendPeerFile, sendPeerText } from '../server/peer-client.ts'
import { Repository } from '../server/repository.ts'
import { fixtureInboxHeaders, fixtureToken, notificationRecorder, startPeerFixture } from './peer-fixture.ts'

const admin = fixtureInboxHeaders.Authorization.slice(7)

test('a staged roster seeds the running workspace once without mutating the sealed copy', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-late-roster-'))
  const stage = join(temp.path, 'stage')
  const root = join(temp.path, 'live')
  mkdirSync(root)
  const legacy = { id: 'old-pair', node_id: 'old-node', name: '旧配对',
    url: 'https://peer.example.test/api/lingnet', token: fixtureToken, notes: '',
    checked_at: 123, manifest: { configured_provider: 'codex', capabilities: ['turns'] } }
  await stagePeerDirectory([legacy], stage, 'local')
  const seed = join(stage, peerDirectoryFile)
  const staged = new PeerDirectory(seed, 'local')
  try {
    assert.equal(staged.list()[0]?.configuredRuntime, 'codex')
    assert.deepEqual(staged.list()[0]?.capabilities, [])
  } finally { staged.close() }
  const previous = new DatabaseSync(seed)
  try { previous.exec('ALTER TABLE peers DROP COLUMN configured_runtime') } finally { previous.close() }
  const sealed = readFileSync(seed)
  installPeerRoster(root, seed)
  const directory = new PeerDirectory(join(root, peerDirectoryFile), 'local')
  try {
    assert.equal(directory.list()[0]?.nodeId, 'old-node')
    assert.equal(directory.list()[0]?.configuredRuntime, '')
    assert.deepEqual(directory.backfillLegacyRuntimes([{ ...legacy, token: 'different-token' }]), { observed: 1, restored: 0 })
    assert.deepEqual(directory.backfillLegacyRuntimes([{ ...legacy, checked_at: null }]), { observed: 0, restored: 0 })
    assert.deepEqual(directory.backfillLegacyRuntimes([legacy]), { observed: 1, restored: 1 })
    assert.deepEqual(directory.backfillLegacyRuntimes([{ ...legacy, manifest: { configured_provider: 'cc' } }]), { observed: 1, restored: 0 })
    const [updated] = directory.list()
    assert.deepEqual([updated?.configuredRuntime, updated?.status, updated?.checkedAt, updated?.capabilities], ['codex', 'unknown', null, []])
    directory.remove('old-pair')
  } finally { directory.close() }
  installPeerRoster(root, seed)
  const reopened = new PeerDirectory(join(root, peerDirectoryFile), 'local')
  try { assert.deepEqual(reopened.list(), []) } finally { reopened.close() }
  assert.deepEqual(readFileSync(seed), sealed)
})

test('saving shared roots takes ownership of both old file routes and persists revocations', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-node-share-roots-'))
  const workspace = join(scratch.path, 'data', 'workspace')
  const shared = join(scratch.path, '开放目录')
  const outside = join(scratch.path, 'private.txt')
  mkdirSync(shared)
  writeFileSync(join(shared, 'proof.txt'), 'shared body')
  writeFileSync(outside, 'outside')
  const open = () => startPeerFixture('scoped-local', true, '', true, undefined, { data: workspace, splitTransport: true })
  let running = await open()
  const owner = () => createClient(running.origin + '/api').peerDirectory(admin)
  const stat = (alias: string, path: string, token = fixtureToken) => fetch(running.origin + `/api/${alias}/files/stat?` +
    new URLSearchParams({ path }), { headers: { 'X-Device-Token': token } })
  try {
    const legacy = await stat('device-agent', outside)
    assert.equal(legacy.status, 409)
    assert.equal(legacy.headers.get('X-LingNet-File-Share-Owner'), 'legacy')
    assert.equal((await stat('lingnet', outside, admin)).status, 401)
    await assert.rejects(owner().saveDevice(0, { shareRoots: [workspace] }), /本机绝对目录/)
    await assert.rejects(owner().saveDevice(0, { shareRoots: ['relative/path'] }), /本机绝对目录/)
    const saved = await owner().saveDevice(0, { shareRoots: [shared, shared], shareFiles: true })
    assert.equal(saved.canShare, true)
    assert.equal(saved.config.shareRoots?.length, 1)
    for (const alias of ['lingnet', 'device-agent']) {
      assert.equal((await stat(alias, outside)).status, 403)
      const address = running.origin + `/api/${alias}`
      const file = await peerFileContents(address, fixtureToken, 'scoped-local', shared)
      assert.equal(file.proof.name, '开放目录.zip')
      const chunks = []
      for await (const chunk of file.chunks()) chunks.push(chunk)
      assert.equal(Buffer.concat(chunks).subarray(0, 2).toString(), 'PK')
    }
    const removed = await owner().saveDevice(saved.revision, { shareRoots: [] })
    assert.equal(removed.canShare, false)
    assert.equal((await stat('lingnet', shared)).status, 403)
    await running.stop()
    running = await open()
    assert.deepEqual((await owner().device()).config.shareRoots, [])
    assert.equal((await stat('device-agent', shared)).status, 403)
  } finally { await running.stop() }
})

test('device settings control both protocol aliases and survive restart without entering workspace backups', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-peer-device-settings-'))
  const data = join(temp.path, 'data')
  const share = join(temp.path, 'share')
  const snapshot = join(temp.path, 'backup')
  mkdirSync(share)
  const shared = join(share, 'shared.txt')
  writeFileSync(shared, 'device fixture')
  const open = () => startPeerFixture('settings-local', true, '', true, share, { data, configuredRuntime: 'codex' })
  let service: Awaited<ReturnType<typeof open>> | undefined = await open()
  const headers = (token: string) => ({ 'X-Device-Token': token })
  const access = (path: string, token = fixtureToken) => fetch(service!.origin + path, { headers: headers(token) })
  try {
    let api = createClient(service.origin + '/api')
    let settings = api.peerDirectory(admin)
    await assert.rejects(api.peerDirectory(fixtureToken).device(), (error: RequestError) => error.status === 403)
    await assert.rejects(api.peerDirectory(fixtureToken).deviceToken(), (error: RequestError) => error.status === 403)
    const first = await settings.device()
    assert.equal(first.revision, 0)
    assert.equal(first.canShare, true)
    assert.ok(!JSON.stringify(first).includes(fixtureToken))
    assert.equal((await access('/api/lingnet/files/stat?' + new URLSearchParams({ path: shared }))).status, 200)
    await assert.rejects(settings.saveDevice(0, { endpoint: 'https://example.test/?token=wrong' }), /对外地址/)
    await assert.rejects(settings.saveDevice(0, { inboxDir: 'relative/inbox' }), /本机绝对收件目录/)
    const inboxDir = join(temp.path, 'inbox')
    const device = await settings.saveDevice(0, { name: '修改后的节点', endpoint: 'https://device.example.test',
      deviceRole: '测试职责', localContext: '测试上下文', responsibilities: '测试任务', acceptTasks: false, shareFiles: false, inboxDir })
    assert.equal(device.config.endpoint, 'https://device.example.test/api/lingnet')
    assert.equal(device.status, 'disabled')
    await assert.rejects(settings.saveDevice(0, { name: '另一个标签页' }), (error: RequestError) => error.status === 409)
    const sharePath = '/api/lingnet/files/stat?' + new URLSearchParams({ path: shared })
    assert.equal((await access(sharePath)).status, 403)
    for (const alias of ['lingnet', 'device-agent']) {
      const body = await access('/api/' + alias + '/manifest').then(response => response.json())
      assert.deepEqual([body.enabled, body.status, body.display_name, body.device_role, body.local_context, body.responsibilities],
        [false, 'disabled', '修改后的节点', '测试职责', '测试上下文', '测试任务'])
      assert.equal(body.configured_provider, 'codex')
      assert.equal(body.ai_provider.available, false)
      assert.ok(!body.capabilities.includes('turns'))
      assert.ok(!JSON.stringify(body).includes(fixtureToken))
    }
    await settings.rotateToken(device.revision)
    const { token } = await settings.deviceToken()
    assert.notEqual(token, fixtureToken)
    assert.equal((await settings.pairing()).token, token)
    assert.equal((await access('/api/device-agent/manifest')).status, 401)
    assert.equal((await access('/api/device-agent/manifest', token)).status, 200)
    await service.stop()
    service = undefined
    await backupWorkspace('demo', data, snapshot)
    assert.ok(!readFileSync(join(snapshot, 'workspace.sqlite')).includes(Buffer.from(token)))
    service = await open()
    api = createClient(service.origin + '/api')
    settings = api.peerDirectory(admin)
    assert.equal((await settings.device()).config.name, '修改后的节点')
    assert.equal((await settings.device()).config.inboxDir, inboxDir)
    assert.equal((await settings.deviceToken()).token, token)
    assert.equal((await access(sharePath, token)).status, 403)
    await settings.saveDevice(device.revision + 1, { shareFiles: true })
    assert.equal((await access(sharePath, token)).status, 200)
  } finally { await service?.stop() }
})

test('chat file retries reconcile the original receipt and keep corrupted pulls unavailable', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-chat-file-replay-'))
  const shared = join(temp.path, 'proof.txt')
  const peerInbox = join(temp.path, 'peer-inbox')
  const ownerInbox = join(temp.path, 'owner-inbox')
  writeFileSync(shared, 'original')
  const peer = await startPeerFixture('chat-file-target', false, '', true, temp.path, { inboxDir: peerInbox })
  const owner = await startPeerFixture('chat-file-owner', false, '', true, undefined,
    { documentRoots: [temp.path], inboxDir: ownerInbox })
  let loseReceipt = true
  let corruptRead = true
  const gateway = createServer((request, response) => {
    const path = new URL(request.url!, peer.origin).pathname
    const upstream = proxyRequest(peer.origin + request.url, { method: request.method, headers: request.headers }, async reply => {
      if (loseReceipt && path.endsWith('/complete')) {
        for await (const _ of reply) { /* Ensure the node accepted the complete request. */ }
        response.writeHead(503).end()
      } else if (corruptRead && path.endsWith('/files/read')) {
        for await (const _ of reply) { /* Preserve the genuine metadata and replace one file body. */ }
        response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('modified')
      } else {
        response.writeHead(reply.statusCode!, reply.headers)
        reply.pipe(response)
      }
    })
    upstream.on('error', () => response.destroy())
    response.on('close', () => upstream.destroy())
    request.pipe(upstream)
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  try {
    const address = gateway.address()
    assert.ok(address && typeof address !== 'string')
    const api = createClient(owner.origin + '/api')
    const peers = api.peerDirectory(admin)
    const history = api.peerMessages(admin)
    const row = await peers.add({ url: 'http://127.0.0.1:' + address.port + '/api/device-agent', token: fixtureToken })
    const push = 'replayfile01'
    const file = { id: push, name: 'push.txt', size: 8 }
    await assert.rejects(api.peerDirectory(fixtureToken).offerFile(row.id, file), (error: RequestError) => error.status === 403)
    await peers.offerFile(row.id, file)
    await peers.uploadFileChunk(row.id, push, 0, new Blob(['original']))
    await assert.rejects(peers.uploadFileChunk(row.id, push, 0, new Blob(['modified'])), /已变更/)
    await assert.rejects(peers.sendFile(row.id, push), /HTTP 503/)
    let message = (await history.page(row.nodeId)).items.find(item => item.id === push)
    assert.equal(message?.status, 'unconfirmed')
    assert.equal(message?.file?.canRetry, true)
    loseReceipt = false
    await Promise.all([peers.sendFile(row.id, push), peers.sendFile(row.id, push)])
    message = (await history.page(row.nodeId)).items.find(item => item.id === push)
    assert.equal(message?.status, 'sent')
    assert.equal(await (await history.file(push)).text(), 'original')
    const actual = await fetch(peer.origin + '/api/peer-inbox/transfers', { headers: fixtureInboxHeaders }).then(response => response.json())
    assert.deepEqual(actual.items.map((item: { id: string }) => item.id), [push])
    assert.deepEqual(readdirSync(peerInbox).filter(name => name.endsWith('.txt')), ['push.txt'])
    assert.equal(readFileSync(join(peerInbox, 'push.txt'), 'utf8'), 'original')

    const pull = 'corruptpull1'
    await assert.rejects(peers.fetchFile(row.id, pull, shared), /校验失败/)
    const failure = (await history.page(row.nodeId)).items.find(item => item.id === pull)
    assert.equal(failure?.status, 'failed')
    assert.equal(failure?.file?.localPath, undefined)
    await assert.rejects(history.file(pull), (error: RequestError) => error.status === 404)
    assert.equal((await fetch(owner.origin + '/api/lingnet/transfers/' + pull, {
      method: 'DELETE', headers: { 'X-Device-Token': fixtureToken },
    })).status, 404)
    corruptRead = false
    await peers.fetchFile(row.id, 'readsuccess1', shared)
    assert.equal(await (await history.file('readsuccess1')).text(), 'original')
    assert.deepEqual(readdirSync(ownerInbox).filter(name => name.endsWith('.txt')), ['proof.txt'])

    const privateFile = join(temp.path, '.env')
    writeFileSync(privateFile, 'fixture')
    await assert.rejects(peers.sendPath(row.id, 'privatesend1', privateFile), (error: RequestError) => error.status === 404)
    const directory = join(temp.path, 'local-folder')
    mkdirSync(directory)
    writeFileSync(join(directory, 'public-info.txt'), 'public fixture')
    writeFileSync(join(directory, '.env'), 'private fixture')
    await peers.sendPath(row.id, 'sendfolder01', directory)
    const bundle = Buffer.from(await (await history.file('sendfolder01')).arrayBuffer())
    assert.ok(bundle.includes(Buffer.from('local-folder/public-info.txt')))
    assert.ok(!bundle.includes(Buffer.from('local-folder/.env')))
    const synced = await fetch(peer.origin + '/api/peer-inbox/transfers/sendfolder01/download', { headers: fixtureInboxHeaders })
    assert.deepEqual(Buffer.from(await synced.arrayBuffer()), bundle)
    await peers.offerFile(row.id, { id: 'cancelpush01', name: 'cancel.txt', size: 8 })
    await peers.cancelFile(row.id, 'cancelpush01')
    await assert.rejects(peers.sendFile(row.id, 'cancelpush01'), (error: RequestError) => error.status === 409)
  } finally {
    gateway.closeAllConnections()
    await Promise.all([owner.stop(), peer.stop(), new Promise<void>(resolve => gateway.close(() => resolve()))])
  }
})

test('file completion reuses the published inode if its database receipt was interrupted', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-file-receipt-'))
  const dbFile = join(temp.path, 'workspace.sqlite')
  const inbox = join(temp.path, 'inbox')
  const next = join(temp.path, 'next')
  const { id, name } = { id: 'interruptfile1', name: 'report.txt' }
  mkdirSync(inbox)
  writeFileSync(join(inbox, name), 'old file')
  {
    using db = new DatabaseSync(dbFile)
    const files = new PeerTransfers(db, 'local', () => inbox)
    files.offer({ id, sender: { id: 'sender' }, name, size: 8 })
    files.chunk(id, 0, Buffer.from('new file'))
    db.exec(`CREATE TRIGGER receipt_interrupted BEFORE UPDATE OF status ON peer_transfers
      WHEN NEW.status='received' BEGIN SELECT RAISE(ABORT, 'fixture receipt interrupted'); END`)
    await assert.rejects(files.complete(id), { status: 503 })
    assert.equal(readFileSync(join(inbox, 'report (1).txt'), 'utf8'), 'new file')
    assert.throws(() => files.abort(id), { status: 409 })
    db.exec('DROP TRIGGER receipt_interrupted')
  }
  using db = new DatabaseSync(dbFile)
  const files = new PeerTransfers(db, 'local', () => next)
  assert.equal((await files.complete(id)).status, 'received')
  assert.deepEqual((await Promise.all([files.complete(id), files.complete(id)])).map(row => row.status), ['received', 'received'])
  assert.deepEqual(readdirSync(inbox).sort(), ['.lingnet-incoming', 'report (1).txt', name])
  assert.deepEqual(readdirSync(join(inbox, '.lingnet-incoming')), [])
  assert.equal(readFileSync(join(inbox, name), 'utf8'), 'old file')
})

test('device notifications follow committed incoming receipts and the saved notification switch', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-notifications-'))
  const proof = notificationRecorder(join(scratch.path, 'notice.jsonl'))
  const inboxDir = join(scratch.path, 'inbox')
  const shared = join(scratch.path, '原文件.txt')
  writeFileSync(shared, 'verified content')
  const start = () => startPeerFixture('notification-owner', true, '', true, undefined,
    { data: join(scratch.path, 'data'), inboxDir, notify: proof.command })
  let local = await start()
  const remote = await startPeerFixture('notification-guest', true, '', true, scratch.path)
  try {
    const owner = () => createClient(local.origin + '/api').peerDirectory(admin)
    const sender = await owner().add({ url: remote.origin + '/api/device-agent', name: '测试配对名', token: fixtureToken })
    const send = (id: string, text: string, alias = 'lingnet') => sendPeerText(local.origin + '/api/' + alias, fixtureToken,
      'notification-owner', id, sender.nodeId, '对端自报名字', text)
    assert.equal((await owner().device()).canNotify, true)
    await send('notice-text-1', '加引号 " 和 \\ 的一条消息')
    await send('notice-text-1', '加引号 " 和 \\ 的一条消息', 'device-agent')
    const sendFile = (alias: string) => sendPeerFile(local.origin + '/api/' + alias, fixtureToken, 'notification-owner',
      'noticefile1', sender.nodeId, '对端自报名字', shared)
    await sendFile('device-agent')
    await sendFile('lingnet')
    assert.deepEqual(await proof.wait(2), [
      { title: '灵网 · 测试配对名', body: '加引号 " 和 \\ 的一条消息' },
      { title: '灵网 · 测试配对名', body: '发来文件：原文件.txt' },
    ])
    assert.equal(readFileSync(join(inboxDir, '原文件.txt'), 'utf8'), 'verified content')
    const failedFile = local.origin + '/api/lingnet/transfers'
    const peerHeaders = { 'X-Device-Token': fixtureToken }
    assert.equal((await fetch(failedFile, { method: 'POST', headers: { ...peerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'noticebad001', name: '坏文件.txt', size: 1, sha256: '0'.repeat(64), sender: { id: sender.nodeId } }) })).status, 200)
    assert.equal((await fetch(failedFile + '/noticebad001/chunks/0', { method: 'PUT', headers: peerHeaders, body: 'a' })).status, 200)
    assert.equal((await fetch(failedFile + '/noticebad001/complete', { method: 'POST', headers: peerHeaders })).status, 409)
    await owner().fetchFile(sender.id, 'noticepull1', shared)
    await owner().saveDevice((await owner().device()).revision, { notify: false })
    await send('notice-off', '关闭后收到的消息')
    await local.stop()
    local = await start()
    assert.equal((await owner().device()).config.notify, false)
    await owner().saveDevice((await owner().device()).revision, { notify: true })
    await send('notice-text-1', '加引号 " 和 \\ 的一条消息')
    await send('notice-on', '再次开启')
    assert.deepEqual((await proof.wait(3)).map(row => row.body),
      ['加引号 " 和 \\ 的一条消息', '发来文件：原文件.txt', '再次开启'])
  } finally { await Promise.all([local.stop(), remote.stop()]) }
})

test('only a node administrator can reveal a completed file by its transfer ID', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-file-manager-'))
  const inbox = join(temp.path, '收件')
  const proof = join(temp.path, 'selection.txt')
  const source = join(temp.path, '实际文件.txt')
  writeFileSync(source, 'synthetic')
  const desktopReveal = [process.execPath, '-e', 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],fs.readFileSync(0))', proof]
  const node = await startPeerFixture('file-manager-local', true, '', true, undefined,
    { desktopReveal, data: join(temp.path, 'data'), inboxDir: inbox })
  try {
    const api = createClient(node.origin + '/api')
    const history = api.peerMessages(admin)
    const id = 'revealfile1'
    await sendPeerFile(node.origin + '/api/lingnet', fixtureToken, 'file-manager-local', id, 'file-manager-sender', '发送方', source)
    const file = (await history.page('file-manager-sender')).items.find(item => item.id === id)?.file
    assert.equal(file?.canReveal, true)
    await assert.rejects(api.peerMessages(fixtureToken).reveal(id), { status: 403 })
    await assert.rejects(history.reveal('missingfile1'), { status: 404 })
    const bad = await fetch(node.origin + '/api/peer-messages/files/' + id + '/reveal', { method: 'POST',
      headers: { ...fixtureInboxHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: proof }) })
    assert.equal(bad.status, 400)
    assert.equal((await history.reveal(id)).ok, true)
    assert.equal(readFileSync(proof, 'utf8'), join(inbox, '实际文件.txt'))
    unlinkSync(join(inbox, '实际文件.txt'))
    await assert.rejects(history.reveal(id), { status: 404 })
    assert.equal(await (await history.file(id)).text(), 'synthetic')
  } finally { await node.stop() }
})

test('a conflicting old roster leaves no partially staged store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-invalid-roster-'))
  try {
    const url = 'https://isolated.invalid/api/lingnet'
    const entries = [{ id: 'first', url, token: 'staging-only-secret', node_id: 'remote' },
      { id: 'second', url: url + '/', token: 'second-staging-secret', node_id: 'other' }]
    await assert.rejects(stagePeerDirectory(entries, join(root, 'staged'), 'local'), /重复 ID 或地址/)
    assert.deepEqual(readdirSync(root), [])
  } finally { rmdirSync(root) }
})

test('pairing imports, edits, checks and messages use a private, persistent credential store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-pairs-'))
  const snapshot = join(root, 'backup')
  const restored = join(root, 'restored')
  const remote = await startPeerFixture('paired-target', true, '', false, undefined, { configuredRuntime: 'claude-code' })
  let node: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  const source = { data: root, publicUrl: 'https://fixture.invalid/api/device-agent/' }
  const open = () => startPeerFixture('pair-owner', true, '', true, undefined, source)
  try {
    const previous = new Repository(join(root, databaseName('demo')))
    try {
      new PeerInbox(previous.db, 'pair-owner').receive({
        id: 'pre-history', sender: { id: 'paired-target', display_name: '原始节点' }, text: '旧数据库收到的消息',
      })
    } finally { previous.close() }
    node = await open()
    let api = createClient(node.origin + '/api')
    let peers = api.peerDirectory(admin)
    assert.equal((await api.overview()).peerManagement, 'token')
    await assert.rejects(api.peerDirectory(fixtureToken).list(), (error: RequestError) => error.status === 403)
    await assert.rejects(api.peerDirectory().pairing(), (error: RequestError) => error.status === 403)
    assert.deepEqual(await peers.pairing(), { lingnet: 1, node_id: 'pair-owner', name: '隔离节点', host: 'LingNet',
      url: 'https://fixture.invalid/api/device-agent', token: fixtureToken })
    const url = remote.origin + '/api/lingnet'
    const row = await peers.add({ connection: url + '/#' + fixtureToken, name: '工作站', notes: '测试备注' })
    assert.equal(row.nodeId, 'paired-target')
    assert.equal(row.status, 'degraded')
    assert.equal(row.configuredRuntime, 'claude-code')
    assert.equal(row.url, url)
    assert.ok(!JSON.stringify(await peers.list()).includes(fixtureToken))
    await assert.rejects(peers.add({ url, token: fixtureToken }), (error: RequestError) => error.status === 409)
    await assert.rejects(peers.import(JSON.stringify({ url, token: fixtureToken, node_id: 'pair-owner' })), /本机/)
    const updated = await peers.update(row.id, { notes: '已更新', token: 'invalid-fixture-token' })
    assert.equal(updated.status, 'error')
    assert.equal(updated.configuredRuntime, '')
    assert.equal(updated.nodeId, row.nodeId)
    await assert.rejects(peers.send(row.id, 'fixture-message', '一次送达'), /HTTP 401/)
    await assert.rejects(peers.send(row.id, 'fixture-message', '不同正文'), /内容已变更/)
    await assert.rejects(api.peerMessages(fixtureToken).list(), (error: RequestError) => error.status === 403)
    const history = api.peerMessages(admin)
    const original = await history.page(row.nodeId)
    assert.deepEqual(original.items.map(item => [item.direction, item.status, item.text]), [
      ['in', 'received', '旧数据库收到的消息'], ['out', 'unconfirmed', '一次送达'],
    ])
    assert.match(original.items[1]!.error!, /HTTP 401/)
    assert.equal((await history.list())[0]?.unread, 1)
    await history.read(row.nodeId)
    assert.equal((await history.list())[0]?.unread, 0)
    await sendPeerText(node.origin + '/api/device-agent', fixtureToken, 'pair-owner', 'unknown-note', 'unpaired', '未配对设备', '额外消息')
    const document = join(root, 'history-proof.txt')
    writeFileSync(document, '保留传输内容')
    await sendPeerFile(node.origin + '/api/lingnet', fixtureToken, 'pair-owner', 'fixturefile99', row.nodeId, '工作站', document)
    const withFile = (await history.page(row.nodeId)).items.find(item => item.kind === 'file')
    assert.equal(await (await history.file(withFile!.file!.download!)).text(), '保留传输内容')
    assert.ok((await history.list()).some(item => item.key === 'unpaired' && item.unread === 1 && !item.peerId))
    const imported = await peers.import(JSON.stringify({ lingnet: 1, url: remote.origin + '/api/device-agent',
      token: fixtureToken, node_id: row.nodeId, name: '远端显示名' }))
    assert.equal(imported.id, row.id)
    assert.equal(imported.name, '工作站')
    assert.equal(imported.notes, '已更新')
    assert.equal(imported.status, 'degraded')
    assert.equal(imported.configuredRuntime, 'claude-code')
    await node.stop()
    node = undefined
    const stored = await backupWorkspace('demo', root, snapshot)
    assert.equal(stored.counts.peer_outbox, 1)
    assert.ok(!readFileSync(join(snapshot, 'workspace.sqlite')).includes(Buffer.from(fixtureToken)))
    await restoreWorkspace(snapshot, restored)
    const recovery = await startPeerFixture('pair-owner', true, '', true, undefined, { data: restored })
    try {
      const history = createClient(recovery.origin + '/api').peerMessages(admin)
      const replay = await history.page(row.nodeId)
      assert.equal(replay.items.find(item => item.id === 'fixture-message')?.status, 'unconfirmed')
      assert.ok(replay.items.find(item => item.id === 'pre-history')?.readAt)
      assert.equal(await (await history.file('fixturefile99')).text(), '保留传输内容')
    } finally { await recovery.stop() }
    node = await open()
    api = createClient(node.origin + '/api')
    peers = api.peerDirectory(admin)
    assert.deepEqual((await peers.list()).peers, [imported])
    const checked = await peers.check(row.id)
    assert.equal(checked.nodeId, row.nodeId)
    await Promise.all([peers.send(row.id, 'fixture-message', '一次送达'), peers.send(row.id, 'fixture-message', '一次送达')])
    const remoteInbox = await fetch(remote.origin + '/api/peer-inbox', { headers: fixtureInboxHeaders }).then(response => response.json())
    assert.equal(remoteInbox.items.length, 1)
    assert.equal(remoteInbox.items[0].text, '一次送达')
    await peers.delete(row.id)
    assert.deepEqual((await peers.list()).peers, [])
    const sentHistory = (await api.peerMessages(admin).page(row.nodeId)).items.filter(item => item.direction === 'out')
    assert.deepEqual(sentHistory.map(item => [item.id, item.status]), [['fixture-message', 'sent']])
  } finally {
    await Promise.all([node?.stop(), remote.stop()])
    for (const name of readdirSync(root)) {
      const path = join(root, name)
      if (path === snapshot || path === restored) {
        for (const entry of readdirSync(path)) unlinkSync(join(path, entry))
        rmdirSync(path)
      } else unlinkSync(path)
    }
    rmdirSync(root)
  }
})

test('timeline cursors preserve all messages when timestamps are tied across stores', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const inbox = new PeerInbox(db, 'local')
    const transfers = new PeerTransfers(db, 'local')
    const history = new PeerMessages(db)
    for (let index = 0; index < 85; index++) inbox.receive({ id: 'incoming' + index, sender: { id: 'remote' }, text: 'note' })
    transfers.offer({ id: 'emptyzip1', sender: { id: 'remote' }, name: 'file.zip', size: 0 })
    await transfers.complete('emptyzip1')
    await history.send('remote', 'Remote', 'outbound1', 'reply', async () => ({ id: 'outbound1', destination: 'remote', status: 'received' }))
    db.exec('UPDATE peer_inbox SET created=10; UPDATE peer_transfers SET created=10; UPDATE peer_outbox SET created=10')
    const newest = history.page('remote')
    const middle = history.page('remote', newest.nextBefore!)
    const oldest = history.page('remote', middle.nextBefore!)
    assert.equal(oldest.nextBefore, null)
    const items = [...oldest.items, ...middle.items, ...newest.items]
    assert.equal(new Set(items.map(item => item.key)).size, 87)
    assert.deepEqual(items.slice(-2).map(item => item.id), ['emptyzip1', 'outbound1'])
    assert.throws(() => history.page('remote', 'malformed'), /分页位置/)
  } finally { db.close() }
})

test('a graceful shutdown records a node receipt already in flight', { timeout: 15_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-shutdown-receipt-'))
  let started!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const complete = new Promise<void>(resolve => { release = resolve })
  const remote = createServer(async (request, response) => {
    let payload: object
    if (request.method === 'POST') {
      started()
      await complete
      payload = { id: 'shutdown-note', kind: 'text', status: 'received', text: '收尾测试' }
    } else payload = { device_id: 'slow-target', status: 'available', capabilities: ['messages'] }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  assert.ok(address && typeof address !== 'string')
  const options = { data: root, graceful: true }
  let node: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    node = await startPeerFixture('shutdown-owner', false, '', false, undefined, options)
    const peers = createClient(node.origin + '/api').peerDirectory(admin)
    const pair = await peers.add({ url: 'http://127.0.0.1:' + address.port + '/api/lingnet', token: fixtureToken })
    const pending = peers.send(pair.id, 'shutdown-note', '收尾测试')
    try {
      await entered
      const closing = await node.beginShutdown()
      release()
      assert.equal((await pending).status, 'received')
      assert.equal((await closing.exited)[0], 0)
    } finally { release(); await pending.catch(() => {}) }
    node = await startPeerFixture('shutdown-owner', false, '', false, undefined, { data: root })
    const history = await createClient(node.origin + '/api').peerMessages(admin).page(pair.nodeId)
    assert.deepEqual(history.items.map(item => [item.id, item.status]), [['shutdown-note', 'sent']])
  } finally {
    await node?.stop()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})

test('a slow probe cannot restore an identity after the credentials change', async () => {
  let announce!: () => void
  let unlock!: () => void
  let unavailable = false
  const received = new Promise<void>(resolve => { announce = resolve })
  const release = new Promise<void>(resolve => { unlock = resolve })
  const remote = createServer(async (request, response) => {
    if (unavailable) { response.writeHead(502).end(); return }
    const old = request.headers.authorization === 'Bearer slow-token'
    if (old) { announce(); await release }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      device_id: old ? 'old-peer' : 'replacement', display_name: old ? 'Old' : 'New', status: 'available', capabilities: [],
      configured_provider: old ? 'cc' : 'codex',
    }))
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const node = await startPeerFixture('race-owner', false, '', false, undefined, {})
  try {
    const address = remote.address()
    assert.ok(address && typeof address !== 'string')
    const peers = createClient(node.origin + '/api').peerDirectory(admin)
    const first = peers.add({ url: 'http://127.0.0.1:' + address.port + '/api/lingnet', token: 'slow-token' })
    try {
      await received
      const [pending] = (await peers.list()).peers
      assert.ok(pending)
      const latest = await peers.update(pending.id, { token: 'new-token' })
      assert.equal(latest.nodeId, 'replacement')
      assert.equal(latest.configuredRuntime, 'codex')
      unlock()
      assert.equal((await first).nodeId, 'replacement')
      assert.equal((await peers.list()).peers[0]?.nodeId, 'replacement')
      assert.equal((await peers.list()).peers[0]?.configuredRuntime, 'codex')
      unavailable = true
      const offline = await peers.check(latest.id)
      assert.equal(offline.status, 'error')
      assert.equal(offline.configuredRuntime, 'codex')
      const edited = await peers.update(latest.id, { token: 'changed-token' })
      assert.equal(edited.status, 'error')
      assert.equal(edited.configuredRuntime, '')
      await peers.delete(latest.id)
      assert.deepEqual((await peers.list()).peers, [])
    } finally { unlock(); await first.catch(() => {}) }
  } finally {
    await node.stop()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
  }
})
