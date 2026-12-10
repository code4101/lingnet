import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '../src/client.ts'
import { fixtureInboxHeaders } from './peer-fixture.ts'
import { startRestartFixture } from './service-restart-fixture.ts'

const digest = (digit: string) => digit.repeat(64)

test('a sealed frontend release is served without replacing the API process', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-web-release-'))
  const directory = join(scratch.path, 'web')
  const live = join(directory, 'live-web')
  const old = digest('a')
  const next = digest('b')
  for (const [id, text] of [[old, 'old shell'], [next, 'new shell']] as const) {
    mkdirSync(join(live, id, 'assets'), { recursive: true })
    writeFileSync(join(live, id, 'index.html'), `<main>${text}</main>`)
  }
  const seal = join(directory, 'live-web.json')
  writeFileSync(seal, JSON.stringify({ preparedSha256: 'c'.repeat(64), webSha256: old }))
  const service = await startRestartFixture(join(scratch.path, 'data'), {
    settings: { LINGNET_WEB_DIST: join(live, old) },
  })
  try {
    const before = (await (await fetch(service.origin + '/api/peer-directory/device', { headers: fixtureInboxHeaders })).json()).service
    assert.match(await (await fetch(service.origin + '/')).text(), /old shell/)
    writeFileSync(seal, JSON.stringify({ preparedSha256: 'c'.repeat(64), webSha256: next }))
    assert.match(await (await fetch(service.origin + '/')).text(), /new shell/)
    writeFileSync(seal, JSON.stringify({ preparedSha256: 'c'.repeat(64), webSha256: old }))
    assert.match(await (await fetch(service.origin + '/')).text(), /old shell/)
    const after = (await (await fetch(service.origin + '/api/peer-directory/device', { headers: fixtureInboxHeaders })).json()).service
    assert.equal(after.pid, before.pid)
    assert.equal((await fetch(service.origin + '/')).status, 200)
    writeFileSync(seal, JSON.stringify({ preparedSha256: 'c'.repeat(64), webSha256: next }))
    unlinkSync(join(live, old, 'index.html'))
    rmdirSync(join(live, old, 'assets'))
    rmdirSync(join(live, old))
    const device = createClient(service.origin + '/api').peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
    await device.restartDevice(before.pid)
    for (let count = 0; count < 120; count++) {
      const status = (await device.device().catch(() => undefined))?.service
      if (status && status.pid !== before.pid) {
        assert.match(await (await fetch(service.origin + '/')).text(), /new shell/)
        return
      }
      await delay(25)
    }
    assert.fail('API restart could not start with the previous web directory pruned')
  } finally { await service.stop() }
})

test('the first web-only release preserves four independent running sessions and the old assets', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-first-web-release-'))
  const original = join(scratch.path, 'web')
  const updated = join(scratch.path, 'live-web', digest('d'))
  for (const [directory, label] of [[original, 'original'], [updated, 'updated']] as const) {
    mkdirSync(join(directory, 'assets'), { recursive: true })
    writeFileSync(join(directory, 'index.html'), '<main>' + label + '</main>')
    writeFileSync(join(directory, 'assets', label + '-test.js'), '/* ' + label + ' */')
  }
  const preload = `
    import { DemoRunner } from ${JSON.stringify(new URL('../server/harness.ts', import.meta.url).href)}
    import { setTimeout as wait } from 'node:timers/promises'
    DemoRunner.prototype.run = async ({ signal }) => { await wait(60_000, undefined, { signal }) }
  `
  const service = await startRestartFixture(join(scratch.path, 'workspace'), {
    preload, settings: { LINGNET_WEB_DIST: original },
  })
  const { origin } = service
  const api = createClient(origin + '/api')
  const sessions = Array.from({ length: 4 }, (_, index) => ({ ai: 'codex' as const, id: 'parallel-' + index }))
  const status = async () => (await (await fetch(origin + '/api/peer-directory/device', { headers: fixtureInboxHeaders })).json()).service
  const activeTurns = async () => Promise.all(sessions.map(async session => (await api.conversation(session)).turn?.id))
  const turnIds = sessions.map(session => 'first-' + session.id)
  try {
    assert.match(await (await fetch(origin + '/')).text(), /original/)
    for (const [index, session] of sessions.entries()) {
      await api.send({ id: turnIds[index]!, target: { draft: { ...session, folder: 'default', parent: null } },
        text: '开始当前轮次', files: [] })
    }
    const first = sessions[0]!
    await api.send({ id: 'follow-up', target: { session: first }, text: '同一会话的下一条', files: [] })
    assert.deepEqual(await activeTurns(), turnIds)
    assert.deepEqual((await api.conversation(first)).queue.map(row => [row.id, row.state]),
      [[turnIds[0], 'running'], ['follow-up', 'pending']])
    const before = await status()
    assert.equal(before.activeWork, 4)
    writeFileSync(join(scratch.path, 'live-web.json'), JSON.stringify({ preparedSha256: digest('e'), webSha256: digest('d') }))
    assert.match(await (await fetch(origin + '/')).text(), /updated/)
    assert.equal(await (await fetch(origin + '/assets/updated-test.js')).text(), '/* updated */')
    assert.equal(await (await fetch(origin + '/assets/original-test.js')).text(), '/* original */')
    assert.deepEqual(await activeTurns(), turnIds)
    assert.deepEqual(await status(), before)
  } finally { await service.stop() }
})
