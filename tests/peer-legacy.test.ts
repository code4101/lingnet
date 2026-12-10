import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import { listening, fixtureToken, fixtureInboxHeaders, startPeerFixture } from './peer-fixture.ts'
import { createClient } from '../src/client.ts'
import { peerUploadChunkBytes } from '../src/peer-messages.ts'

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const run = promisify(execFile)
const legacyAdminToken = 'lna_isolated-file-interop-fixture'

test('installed legacy router and LingNet switch and roll back trash at one peer address',
  { skip: !python || !legacy, timeout: 30_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-legacy-trash-'))
  const source = join(scratch.path, 'share')
  mkdirSync(source)
  const file = join(source, 'old-client.txt')
  const legacyFile = join(scratch.path, 'new-client.txt')
  writeFileSync(file, 'legacy to Node')
  writeFileSync(legacyFile, 'Node to legacy')
  const modern = await startPeerFixture('trash-interop', false, '', false, source, { trash: source })
  const pythonEnv = { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken,
    LINGNET_FIXTURE_REMOTE_TRASH: '1' }
  const old = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: pythonEnv,
  })
  const exited = once(old, 'close')
  let candidate: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  let upstream = ''
  const gateway = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const forwarded = await fetch(upstream + request.url, { method: request.method,
        headers: { Authorization: request.headers.authorization ?? '', 'Content-Type': 'application/json' },
        ...(chunks.length ? { body: Buffer.concat(chunks).toString('utf8') } : {}) })
      response.writeHead(forwarded.status, { 'Content-Type': 'application/json' }).end(await forwarded.text())
    } catch { response.writeHead(502).end() }
  })
  gateway.listen(0, '127.0.0.1')
  try {
    const origin = await listening(old)
    upstream = origin
    if (!gateway.listening) await once(gateway, 'listening')
    const address = gateway.address()
    assert.ok(address && typeof address !== 'string')
    const entrypoint = 'http://127.0.0.1:' + address.port + '/api/device-agent'
    const result = await run(python!, ['tests/peer-legacy-fixture.py', 'probe-trash', modern.origin, file],
      { timeout: 9000, windowsHide: true, env: pythonEnv })
    assert.deepEqual(JSON.parse(result.stdout), { name: 'old-client.txt', restored: true })
    assert.equal(readFileSync(file, 'utf8'), 'legacy to Node')
    const cli = async (command: string, ...args: string[]) => JSON.parse((await run(process.execPath,
      ['server/peer-cli.ts', command, entrypoint, 'ln-legacy-fixture', ...args],
      { timeout: 9000, windowsHide: true, env: { ...process.env, LINGNET_PEER_TOKEN: fixtureToken } })).stdout)
    const record = await cli('trash-file', legacyFile)
    assert.equal(record.name, 'new-client.txt')
    assert.equal(existsSync(legacyFile), false)
    assert.deepEqual(await cli('list-trash'), [record])
    assert.equal((await cli('restore-file', record.id)).id, record.id)
    assert.equal(readFileSync(legacyFile, 'utf8'), 'Node to legacy')

    const rollbackFile = join(source, 'rollback.txt')
    writeFileSync(rollbackFile, 'saved during candidate')
    const original = await cli('trash-file', file)
    const journal = dirname(dirname(original.stored))
    const audit = await run(process.execPath, ['server/recovery-cli.ts', 'verify-legacy-trash'], {
      timeout: 9000, windowsHide: true, env: { ...process.env,
        LINGNET_PEER_LEGACY_TRASH_DIR: journal, LINGNET_PEER_TRASH_PATHS: JSON.stringify([source]) },
    })
    assert.deepEqual(JSON.parse(audit.stdout), { available: 1, unresolved: [] })
    assert.deepEqual(await cli('list-trash'), [original])
    assert.equal(existsSync(file), false)
    candidate = await startPeerFixture('ln-legacy-fixture', false, '', false, source, { trash: source, legacyTrash: journal })
    upstream = candidate.origin
    assert.deepEqual(await cli('list-trash'), [original])
    assert.equal((await cli('restore-file', original.id)).id, original.id)
    assert.equal(readFileSync(file, 'utf8'), 'legacy to Node')
    const added = await cli('trash-file', rollbackFile)
    assert.match(added.id, /^\d{14}-[a-f0-9]{8}$/)
    assert.deepEqual(await cli('list-trash'), [added])
    upstream = origin
    await candidate.stop()
    assert.deepEqual(await cli('list-trash'), [added])
    assert.equal((await cli('restore-file', added.id)).id, added.id)
    assert.equal(readFileSync(rollbackFile, 'utf8'), 'saved during candidate')
    assert.deepEqual(await cli('list-trash'), [])
  } finally {
    old.stdin.end()
    const closed = new Promise<void>(resolve => gateway.close(() => resolve()))
    gateway.closeAllConnections()
    const watchdog = setTimeout(() => old.kill(), 4000).unref()
    try { await Promise.all([modern.stop(), candidate?.stop(), exited, closed]) }
    finally { clearTimeout(watchdog) }
    assert.equal(old.exitCode, 0)
  }
})

async function waitDownloaded(url: string, headers: typeof fixtureInboxHeaders) {
  for (let retry = 0; retry < 60; retry++) {
    const response = await fetch(url, { headers })
    if (response.ok) return Buffer.from(await response.arrayBuffer())
    await response.body?.cancel()
    await delay(100)
  }
  throw new Error('隔离传输未完成')
}

async function proofPairing(old: string, modern: string) {
  const oldAdmin = old + '/api/lingnet/admin'
  const headers = { Authorization: 'Bearer ' + legacyAdminToken, 'Content-Type': 'application/json' }
  const configured = await fetch(oldAdmin + '/node', { method: 'PUT', headers, body: JSON.stringify({ public_url: old }) })
  assert.equal(configured.status, 200)
  const exported = await fetch(oldAdmin + '/node/export', { headers })
  assert.equal(exported.status, 200)
  const api = createClient(modern + '/api')
  const admin = fixtureInboxHeaders.Authorization.slice(7)
  const peers = api.peerDirectory(admin)
  const paired = await peers.import(JSON.stringify(await exported.json()))
  assert.equal(paired.nodeId, 'ln-legacy-fixture')
  assert.equal(paired.status, 'disabled')
  assert.equal(paired.configuredRuntime, 'claude-code')
  const seen = await peers.send(paired.id, 'paired-note', 'Text through imported pairing')
  assert.equal(seen.status, 'received')
  const inbox = await fetch(oldAdmin + '/messages/ln2-interop', { headers }).then(response => response.json())
  assert.ok(inbox.some((message: { id: string; text: string }) => message.id === 'paired-note' && message.text === 'Text through imported pairing'))
  const timeline = await api.peerMessages(admin).page('ln-legacy-fixture')
  assert.deepEqual(timeline.items.map(item => [item.id, item.direction, item.status]), [
    ['legacy-note', 'in', 'received'], ['paired-note', 'out', 'sent'],
  ])
  const reverse = await fetch(oldAdmin + '/peers/import', { method: 'POST', headers, body: JSON.stringify({ config: await peers.pairing() }) })
  assert.equal(reverse.status, 200)
  const oldRow = await reverse.json()
  assert.equal(oldRow.node_id, 'ln2-interop')
  const outbound = await peers.speedTest(paired.id)
  const inbound = await fetch(oldAdmin + '/messages/' + oldRow.id + '/speedtest', { method: 'POST', headers })
  assert.equal(inbound.status, 200, inbound.ok ? undefined : await inbound.text())
  for (const result of [outbound, await inbound.json()]) {
    assert.deepEqual(result.streams, { download: 4, upload: 8 })
    assert.ok(result.rtt_ms.min >= 0 && result.rtt_ms.avg >= result.rtt_ms.min)
    assert.ok(result.download_mbps.single > 0 && result.download_mbps.parallel > 0)
    assert.ok(result.upload_mbps.single > 0 && result.upload_mbps.parallel > 0)
  }

  const scratch = mkdtempSync(join(tmpdir(), 'lingnet-old-roster-'))
  const payload = join(scratch, 'roster.json'), destination = join(scratch, 'staged')
  let staged: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    const roster = await fetch(oldAdmin + '/peers', { headers })
    assert.equal(roster.status, 200)
    writeFileSync(payload, await roster.text(), { mode: 0o600, flag: 'wx' })
    const result = await run(process.execPath, ['server/recovery-cli.ts', 'stage-legacy-peers', payload, destination, 'ln-legacy-fixture'],
      { timeout: 10_000, windowsHide: true })
    assert.deepEqual(JSON.parse(result.stdout), { peers: 1, withIdentity: 1 })
    assert.ok(!result.stdout.includes(fixtureToken))
    staged = await startPeerFixture('ln-legacy-fixture', false, '', false, undefined, { data: destination })
    const migrated = createClient(staged.origin + '/api').peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
    const [saved] = (await migrated.list()).peers
    assert.equal(saved?.id, oldRow.id)
    assert.equal(saved?.status, 'unknown')
    assert.equal((await migrated.check(oldRow.id)).nodeId, 'ln2-interop')
  } finally {
    await staged?.stop()
    for (const name of readdirSync(scratch)) {
      const path = join(scratch, name)
      if (path === destination) {
        for (const entry of readdirSync(path)) unlinkSync(join(path, entry))
        rmdirSync(path)
      } else unlinkSync(path)
    }
    rmdirSync(scratch)
  }
}

async function proofFileRoundTrip(old: string, modern: string, directory: string, localInbox: string) {
  const payload = randomBytes(4 * 1024 * 1024 + 41)
  const digest = createHash('sha256').update(payload).digest('hex')
  const name = '互操作.txt'
  writeFileSync(join(localInbox, name), '已有文件')
  const admin = old + '/api/lingnet/admin'
  const oldAdmin = { Authorization: 'Bearer ' + legacyAdminToken }
  const change = async (route: string, data: object | FormData, method = 'POST') => {
    const headers = data instanceof FormData ? oldAdmin : { ...oldAdmin, 'Content-Type': 'application/json' }
    const response = await fetch(admin + route, { method, headers, body: data instanceof FormData ? data : JSON.stringify(data) })
    assert.equal(response.status, 200, response.ok ? undefined : await response.text())
    return response.json()
  }
  const pairing = await change('/peers', { url: modern + '/api/device-agent', token: fixtureToken })
  assert.equal(pairing.node_id, 'ln2-interop')
  const form = new FormData()
  form.append('file', new Blob([payload]), name)
  const uploaded = await change('/files/upload', form)
  const sent = await change('/messages/' + pairing.id + '/file', { path: uploaded.path, text: 'Old file' })
  const inbox = modern + '/api/peer-inbox/transfers'
  assert.deepEqual(await waitDownloaded(inbox + '/' + sent.id + '/download', fixtureInboxHeaders), payload)
  const received = await fetch(inbox, { headers: fixtureInboxHeaders }).then(response => response.json())
  assert.equal(received.items.length, 1)
  assert.equal(received.items[0].sha256, digest)
  assert.equal(received.items[0].file_name, name)
  assert.ok(!JSON.stringify(received).includes(JSON.stringify(localInbox).slice(1, -1)))
  assert.equal(readFileSync(join(localInbox, name), 'utf8'), '已有文件')
  assert.deepEqual(readFileSync(join(localInbox, '互操作 (1).txt')), payload)

  const file = join(directory, name)
  writeFileSync(file, payload, { flag: 'wx' })
  const cli = async (command: string, ...args: string[]) => {
    const result = await run(process.execPath, ['server/peer-cli.ts', command, old + '/api/device-agent', 'ln-legacy-fixture', ...args], {
      windowsHide: true, timeout: 12_000, env: { ...process.env, LINGNET_PEER_TOKEN: fixtureToken,
        LINGNET_NODE_ID: 'ln2-interop', LINGNET_NODE_NAME: 'Modern fixture' },
    })
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(await cli('send-file', 'modernfile01', file, 'New file'), {
    id: 'modernfile01', destination: 'ln-legacy-fixture', status: 'received', name, size: payload.length, sha256: digest,
  })
  assert.deepEqual(await waitDownloaded(admin + '/transfers/modernfile01/download', oldAdmin), payload)
  const pushed = await cli('send-file', 'modernfolder01', directory, 'New directory')
  const pushedBytes = await waitDownloaded(admin + '/transfers/modernfolder01/download', oldAdmin)
  assert.equal(pushed.sha256, createHash('sha256').update(pushedBytes).digest('hex'))
  assert.equal(pushed.status, 'received')

  const taken = await change('/messages/' + pairing.id + '/fetch', { path: file })
  assert.deepEqual(await waitDownloaded(admin + '/transfers/' + taken.id + '/download', oldAdmin), payload)
  const directoryPull = await change('/messages/' + pairing.id + '/fetch', { path: directory })
  const receivedArchive = join(directory, '新节点目录.zip')
  writeFileSync(receivedArchive, await waitDownloaded(admin + '/transfers/' + directoryPull.id + '/download', oldAdmin), { flag: 'wx' })
  const verifyArchive = async (path: string) => {
    const verified = await run(python!, ['-c', 'import hashlib,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); names=[n for n in z.namelist() if not n.endswith("/")]; assert len(names)==1 and names[0].split("/")[-1]==sys.argv[2]; print(hashlib.sha256(z.read(names[0])).hexdigest())',
      path, name], { timeout: 5000, windowsHide: true })
    assert.equal(verified.stdout.trim(), digest)
  }
  await verifyArchive(receivedArchive)
  const pushedArchive = join(directory, '新节点推送目录.zip')
  writeFileSync(pushedArchive, pushedBytes, { flag: 'wx' })
  await verifyArchive(pushedArchive)
  const oldPush = await change('/messages/' + pairing.id + '/file', { path: dirname(uploaded.path), text: 'Old directory' })
  const oldArchive = join(directory, '旧节点推送目录.zip')
  writeFileSync(oldArchive, await waitDownloaded(inbox + '/' + oldPush.id + '/download', fixtureInboxHeaders), { flag: 'wx' })
  await verifyArchive(oldArchive)

  await change('/node', { share_files: true }, 'PUT')
  const output = join(directory, '旧节点副本.txt')
  assert.deepEqual(await cli('fetch-file', uploaded.path, output), {
    source: 'ln-legacy-fixture', status: 'received', name, size: payload.length, sha256: digest,
  })
  assert.deepEqual(readFileSync(output), payload)
  const archive = join(directory, '旧节点目录.zip')
  const packed = await cli('fetch-file', dirname(uploaded.path), archive)
  assert.equal(packed.status, 'received')
  await verifyArchive(archive)

  const api = createClient(modern + '/api')
  const peers = api.peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
  const paired = (await peers.list()).peers.find(row => row.nodeId === 'ln-legacy-fixture')!
  const pushId = 'webpushinterop'
  await peers.offerFile(paired.id, { id: pushId, name, size: payload.length })
  for (let offset = 0; offset < payload.length; offset += peerUploadChunkBytes) {
    await peers.uploadFileChunk(paired.id, pushId, offset, new Blob([payload.subarray(offset, offset + peerUploadChunkBytes)]))
  }
  assert.equal((await peers.sendFile(paired.id, pushId)).status, 'received')
  assert.equal((await peers.sendFile(paired.id, pushId)).status, 'received')
  assert.deepEqual(await waitDownloaded(admin + '/transfers/' + pushId + '/download', oldAdmin), payload)
  const pullId = 'webpullinterop'
  assert.equal((await peers.fetchFile(paired.id, pullId, dirname(uploaded.path))).status, 'received')
  const history = api.peerMessages(fixtureInboxHeaders.Authorization.slice(7))
  const saved = Buffer.from(await (await history.file(pullId)).arrayBuffer())
  const messages = (await history.page('ln-legacy-fixture')).items
  assert.equal(messages.find(item => item.id === sent.id)?.file?.localPath, join(localInbox, '互操作 (1).txt'))
  const pulledPath = messages.find(item => item.id === pullId)?.file?.localPath
  assert.ok(pulledPath?.startsWith(localInbox))
  assert.deepEqual(readFileSync(pulledPath!), saved)
  const webArchive = join(directory, '网页取回.zip')
  writeFileSync(webArchive, saved, { flag: 'wx' })
  await verifyArchive(webArchive)
  await proofHistoryMigration(old, sent.id, oldPush.id, name, payload, digest)
}

async function proofHistoryMigration(old: string, outbound: string, unavailable: string, name: string, bytes: Buffer, sha256: string) {
  const authorization = { Authorization: 'Bearer ' + legacyAdminToken }
  const thread = old + '/api/lingnet/admin/messages/ln2-interop'
  assert.equal((await fetch(thread + '/read', { method: 'POST', headers: authorization })).status, 200)
  const nodeHeaders = { 'X-Device-Token': fixtureToken }
  const unread = { id: 'unread-fixture', kind: 'text', sender: { kind: 'device', id: 'ln2-interop', display_name: 'Modern fixture' }, text: '迁移时仍未读' }
  const delivered = await fetch(old + '/api/lingnet/messages', { method: 'POST',
    headers: { ...nodeHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(unread) })
  assert.equal(delivered.status, 200)
  const original = await fetch(thread, { headers: authorization }).then(response => response.json()) as {
    id: string; direction: string; kind: string; status: string; read_at: number | null; created_at: number
  }[]
  assert.ok(original.some(item => item.id === outbound && item.direction === 'out'))
  const scratch = mkdtempSync(join(tmpdir(), 'lingnet-old-node-history-'))
  const destination = join(scratch, 'candidate')
  let staged: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    const env = { ...process.env, LINGNET_LEGACY_URL: old, LINGNET_LEGACY_TOKEN: legacyAdminToken }
    const cli = async (...args: string[]) => JSON.parse((await run(process.execPath, ['server/recovery-cli.ts', ...args], {
      env, windowsHide: true, timeout: 16_000,
    })).stdout)
    const saved = await cli('stage-legacy-peer-history', 'ln-legacy-fixture', destination)
    assert.equal(saved.messages, original.length)
    assert.ok(saved.availableFiles >= 2 && saved.missingFiles >= 1)
    assert.deepEqual(await cli('verify-legacy-peer-history', destination), { nodeId: 'ln-legacy-fixture', ...saved })
    staged = await startPeerFixture('ln-legacy-fixture', true, '', true, undefined, { data: destination })
    const history = createClient(staged.origin + '/api').peerMessages(fixtureInboxHeaders.Authorization.slice(7))
    const page = await history.page('ln2-interop')
    assert.deepEqual(page.items.map(item => [item.id, item.direction, item.kind, item.status, item.createdAt, item.readAt]),
      original.map(item => [item.id, item.direction, item.kind, item.status, item.created_at * 1000,
        item.read_at == null || item.direction === 'out' && item.kind === 'text' ? null : item.read_at * 1000]))
    assert.equal((await history.list()).find(item => item.key === 'ln2-interop')?.unread, 1)
    for (const id of [outbound, 'modernfile01']) {
      assert.deepEqual(Buffer.from(await (await history.file(id)).arrayBuffer()), bytes)
    }
    const missing = page.items.find(item => item.id === unavailable)
    assert.equal(missing?.status, 'sent')
    assert.equal(missing?.file?.download, undefined)
    assert.match(missing?.error ?? '', /不存在/)
    const repeated = await fetch(staged.origin + '/api/lingnet/messages', { method: 'POST', headers: nodeHeaders, body: JSON.stringify(unread) })
    assert.equal(repeated.status, 200)
    assert.equal((await history.page('ln2-interop')).items.length, original.length)

    const transfer = staged.origin + '/api/device-agent/transfers'
    const offer = await fetch(transfer, { method: 'POST', headers: nodeHeaders, body: JSON.stringify({
      id: 'modernfile01', sender: unread.sender, name, size: bytes.length, sha256, text: 'New file',
    }) })
    assert.equal(offer.status, 200)
    const offset = 4 * 1024 * 1024 - 2
    const chunk = await fetch(transfer + '/modernfile01/chunks/' + offset, {
      method: 'PUT', headers: nodeHeaders, body: new Uint8Array(bytes.subarray(offset, offset + 9)),
    })
    assert.equal(chunk.status, 200)
    const completed = await fetch(transfer + '/modernfile01/complete', { method: 'POST', headers: nodeHeaders })
    assert.equal(completed.status, 200)
    assert.equal((await history.page('ln2-interop')).items.length, original.length)
  } finally {
    await staged?.stop()
    if (readdirSync(scratch).includes('candidate')) {
      for (const entry of readdirSync(destination)) unlinkSync(join(destination, entry))
      rmdirSync(destination)
    }
    rmdirSync(scratch)
  }
}

test('real legacy v1 clients and routers exchange text, push and pull files with a Node peer', { skip: !python || !legacy, timeout: 45_000 }, async () => {
  using receiveRoot = mkdtempDisposableSync(join(tmpdir(), 'lingnet-old-file-inbox-'))
  const pythonEnv = { ...process.env, PYTHONPATH: legacy, PYTHONUTF8: '1', LINGNET_FIXTURE_TOKEN: fixtureToken,
    LINGNET_FIXTURE_ADMIN_TOKEN: legacyAdminToken }
  const share = mkdtempSync(join(tmpdir(), 'lingnet-peer-file-'))
  let modern: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  const gateway = createServer((request, response) => {
    const path = request.url?.split('?', 1)[0]
    if (!modern || !['/api/device-agent/manifest', '/api/device-agent/speedtest'].includes(path ?? '')) {
      response.writeHead(404).end()
      return
    }
    const upstream = httpRequest(modern.origin + request.url, { method: request.method, headers: request.headers }, forwarded => {
      response.writeHead(forwarded.statusCode!, forwarded.headers)
      forwarded.pipe(response)
    })
    upstream.on('error', () => response.headersSent ? response.destroy() : response.writeHead(502).end())
    response.on('close', () => upstream.destroy())
    request.pipe(upstream)
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const closeGateway = () => {
    gateway.closeAllConnections()
    return new Promise<void>(resolve => gateway.close(() => resolve()))
  }
  const address = gateway.address()
  assert.ok(address && typeof address !== 'string')
  try { modern = await startPeerFixture('ln2-interop', true, '', true, undefined, {
    publicUrl: 'http://127.0.0.1:' + address.port + '/api/device-agent', inboxDir: receiveRoot.path,
  }) } catch (error) { await closeGateway(); rmdirSync(share); throw error }
  const server = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: pythonEnv,
  })
  const exited = once(server, 'close')
  try {
    const origin = await listening(server)
    const settings = createClient(modern.origin + '/api').peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
    await settings.saveDevice(0, { shareRoots: [share], shareFiles: true })
    const oldToNew = await run(python!, ['tests/peer-legacy-fixture.py', 'probe', modern.origin],
      { timeout: 12_000, windowsHide: true, env: pythonEnv })
    assert.deepEqual(JSON.parse(oldToNew.stdout), { id: 'ln2-interop', status: 'degraded', version: 'v1',
      capabilities: ['messages', 'files', 'speedtest'], receipt: 'legacy-note' })
    const inbox = await fetch(modern.origin + '/api/peer-inbox', { headers: fixtureInboxHeaders }).then(response => response.json())
    assert.equal(inbox.items.length, 1)
    assert.equal(inbox.items[0].text, 'Isolated legacy note')
    for (const api of ['/api/lingnet', '/api/device-agent']) {
      const newToOld = await run(process.execPath, ['server/peer-cli.ts', 'inspect', origin + api, 'ln-legacy-fixture'], {
        windowsHide: true, timeout: 12_000, env: { ...process.env, LINGNET_PEER_TOKEN: fixtureToken },
      })
      const result = JSON.parse(newToOld.stdout)
      assert.equal(result.id, 'ln-legacy-fixture')
      assert.equal(result.name, 'Legacy fixture')
      assert.equal(result.status, 'disabled')
      assert.ok(Array.isArray(result.capabilities))
      assert.equal(newToOld.stdout.includes(fixtureToken), false)
    }
    const delivery = spawn(process.execPath, ['server/peer-cli.ts', 'send-text', origin + '/api/lingnet', 'ln-legacy-fixture', 'modern-note'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, LINGNET_PEER_TOKEN: fixtureToken, LINGNET_NODE_ID: 'ln2-interop', LINGNET_NODE_NAME: 'Modern fixture' },
    })
    const delivered = once(delivery, 'close')
    delivery.stdin.end('Isolated modern note')
    const response = []
    for await (const chunk of delivery.stdout) response.push(chunk)
    assert.equal((await delivered)[0], 0)
    assert.deepEqual(JSON.parse(Buffer.concat(response).toString('utf8')), {
      id: 'modern-note', destination: 'ln-legacy-fixture', status: 'received',
    })
    await proofPairing(origin, modern.origin)
    await proofFileRoundTrip(origin, modern.origin, share, receiveRoot.path)
  } finally {
    server.stdin.end()
    const watchdog = setTimeout(() => server.kill(), 4000).unref()
    try { await Promise.all([modern.stop(), closeGateway(), exited]) } finally {
      clearTimeout(watchdog)
      for (const filename of readdirSync(share)) unlinkSync(join(share, filename))
      rmdirSync(share)
    }
    assert.equal(server.exitCode, 0, 'legacy fixture must close and clean its scratch directory')
  }
})
