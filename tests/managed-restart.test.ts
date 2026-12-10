import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { Repository } from '../server/repository.ts'
import { databaseName } from '../server/storage-snapshot.ts'

test('managed restart hands an active native turn back to the next process', { timeout: 15_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-managed-restart-'))
  const root = scratch.path
  const gate = join(root, 'release')
  const host = createServer((req, res) => {
    const id = req.headers.authorization?.replace(/^Bearer /, '')
    if (id !== 'owner' && id !== 'editor') { res.writeHead(401).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id === 'owner' }))
  }).listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  const hostBase = `http://127.0.0.1:${address.port}`
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_DATA_DIR: root, LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0', LINGNET_LEGACY_URL: '',
    LINGNET_MANAGED_RESTART: '1', LINGNET_PEER_DIRECTORY: '0', LINGNET_HOST_VERIFY_URL: hostBase,
    LINGNET_HOST_ORIGIN: hostBase, LINGNET_NATIVE: '1', LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: root,
    LINGNET_CODEX_EXECUTABLE: resolve('tests/native-fixture.mjs'),
    LINGNET_CODEX_ENV_SCOPED_TEST_TOKEN: 'scoped', LINGNET_CODEX_ENV_ACTIVITY_GATE: gate,
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
  } })
  const closed = once(child, 'close')
  try {
    let port: string | undefined
    for await (const line of createInterface({ input: child.stdout })) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    assert.ok(port)
    const api = (path: string, init: RequestInit = {}, user = 'owner') => {
      const headers = new Headers(init.headers)
      if (user) headers.set('authorization', `Bearer ${user}`)
      return fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers, signal: AbortSignal.timeout(3_000) })
    }
    const json = (data: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
    const status = '/runtime/service'
    const restart = status + '/restart'
    assert.equal((await api('/peer-directory/device')).status, 404)
    assert.equal((await api(status, {}, '')).status, 401)
    assert.equal((await api(status, {}, 'editor')).status, 403)
    assert.equal((await api(restart, json({ expectedPid: child.pid }), 'editor')).status, 403)
    assert.equal((await api(status + '/reload-launcher', json({ expectedPid: child.pid }))).status, 404)
    assert.equal((await api(restart, json({ expectedPid: 0 }))).status, 400)
    const stale = await api(restart, json({ expectedPid: child.pid! + 1 }))
    assert.equal(stale.status, 200)
    assert.equal((await stale.json()).restartRequestedAt, null)

    const folder = await api('/folders', json({ name: '重启回归', harness: 'codex' }))
    assert.equal(folder.status, 201)
    const target = { ai: 'codex', id: 'restart-proof' } as const
    const data = new FormData()
    data.set('payload', JSON.stringify({ owner: 'owner', id: 'restart-request', text: '验证',
      target: { draft: { ...target, folder: (await folder.json()).id, parent: null } } }))
    assert.ok((await api('/submissions', { method: 'POST', body: data })).ok)
    for (let attempt = 0; attempt < 30; attempt++) {
      const session = await (await api(`/sessions/codex/${target.id}`)).json()
      if (session.turn) break
      await setTimeout(50)
    }
    const current = await (await api(status)).json()
    assert.equal(current.pid, child.pid)
    assert.ok(current.activeWork > 0)
    const accepted = await api(restart, json({ expectedPid: current.pid }))
    assert.equal(accepted.status, 202)
    assert.ok((await accepted.json()).restartRequestedAt > 0)
    assert.deepEqual(await Promise.race([closed, setTimeout(6_000).then(() => 'still running')]), [86, null])
    const repo = new Repository(join(root, databaseName('native')), false, false, true, true)
    try {
      const conversation = repo.conversation(target, { id: 'owner', name: 'owner', superuser: true })
      assert.equal(conversation.messages.at(-1)?.text, '验证')
      assert.equal(conversation.queue[0]?.state, 'pending')
      assert.match(conversation.queue[0]?.error ?? '', /重启|续接/)
    } finally { repo.close() }
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
    await new Promise<void>(resolve => host.close(() => resolve()))
  }
})
