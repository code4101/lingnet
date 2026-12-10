import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LegacyReader } from '../server/legacy-reader.ts'
import { stageLegacyBatch, verifyLegacyHistory } from '../server/legacy-stage.ts'
import { nativeRehearsalInput, stageLegacyAcl } from '../server/legacy-acl.ts'
import { Repository } from '../server/repository.ts'
import { legacyTerminalFixture, terminalFixtureSessions as sessions, terminalFixtureToken } from './legacy-terminal-fixture.ts'
import { listening } from './peer-fixture.ts'

test('legacy listing and sealed migration preserve terminal precedence, source categories and read-only permissions', async () => {
  const fixture = await legacyTerminalFixture()
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-stage-'))
  const batch = join(scratch.path, 'batch')
  const hosted = join(scratch.path, 'hosted')
  const binding = { issuer: 'codeyun' as const, origin: 'http://127.0.0.1:51001', verifier: 'http://127.0.0.1:51002/identity' }
  try {
    const API = new LegacyReader(fixture.origin, terminalFixtureToken)
    const listing = await API.overview()
    assert.equal(listing.sessions.length, 4)
    assert.deepEqual(listing.sessions.map(item => [item.id, item.name, item.folder]), [
      ['terminal-case', '终端标签', 'legacy-terminal-1'], ['web-case', '网页保留', 'terminal'],
      ['auto-case', '自动启动记录', 'automatic'], ['archived-case', '已归档记录', 'history'],
    ])
    assert.equal(listing.folders.find(folder => folder.source === 'terminal')?.harness, 'claude-code')
    await stageLegacyBatch(fixture.origin, terminalFixtureToken, Object.values(sessions), batch)
    const verified = await verifyLegacyHistory(batch)
    assert.ok('sessions' in verified && verified.sessions === 4)
    await stageLegacyAcl(batch, hosted, { target: binding, accounts: [{ source: 'legacy-owner', target: 'owner' }],
      superuserOnly: ['legacy-terminal-1', 'automatic', 'history'] })
    const supervisor = { id: 'admin', name: 'Admin', superuser: true }
    const owner = { id: 'owner', name: 'Owner', superuser: false }
    const repo = new Repository(join(hosted, 'preview.sqlite'), false, true, false, true, binding)
    try {
      const view = repo.overview(true, supervisor)
      assert.deepEqual(view.folders.map(folder => [folder.id, folder.source, folder.writable]), [
        ['terminal', undefined, true], ['legacy-terminal-1', 'terminal', false], ['automatic', 'automatic', false], ['history', 'archive', false],
      ])
      assert.deepEqual(repo.overview(true, owner).sessions.map(item => item.id), ['web-case'])
      assert.equal(repo.conversation(sessions.terminal, supervisor).messages[0]?.text, '隔离终端转录记录')
      assert.equal(repo.requireSessionRole(sessions.web, 'edit', owner), 'manage')
      for (const session of [sessions.terminal, sessions.auto, sessions.archive]) {
        assert.throws(() => repo.requireSessionRole(session, 'edit', supervisor), { status: 403 })
      }
    } finally { repo.close() }
    await assert.rejects(nativeRehearsalInput(hosted, sessions.terminal), /不能作为网页投递接管/)
    assert.ok(fixture.requests.every(record => record.method === 'GET'))
  } finally { await fixture.close(); scratch.remove() }
})

const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT

test('real legacy Python API exports Claude terminal transcripts into distinct read-only groups', {
  skip: !python || !legacyRoot, timeout: 22_000,
}, async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-real-terminal-'))
  const child = spawn(python!, ['tests/peer-legacy-fixture.py', 'serve-terminals'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, PYTHONPATH: legacyRoot, PYTHONUTF8: '1',
      LINGNET_FIXTURE_ADMIN_TOKEN: 'lna_isolated-claude-terminal-fixture' },
  })
  const end = once(child, 'close')
  try {
    const origin = await listening(child)
    const token = 'lna_isolated-claude-terminal-fixture'
    const reader = new LegacyReader(origin, token)
    const listing = await reader.overview()
    const selected = listing.sessions.filter(item => item.ai === 'claude-code' && ['terminal', 'automatic'].includes(item.folder))
    assert.deepEqual(selected.map(item => [item.name, item.folder]), [['真实目录终端', 'terminal'], ['真实目录自动', 'automatic']])
    const candidate = join(scratch.path, 'candidate')
    await stageLegacyBatch(origin, token, selected, candidate)
    const repo = new Repository(join(candidate, 'preview.sqlite'), false, true)
    try {
      for (const session of selected) {
        assert.deepEqual(repo.conversation(session).messages.map(item => item.text), ['旧终端提问', '旧终端答复'])
        assert.equal(repo.folderSource(session.folder), session.folder)
      }
    } finally { repo.close() }
  } finally {
    child.stdin.end()
    const watchdog = setTimeout(() => child.kill(), 4000).unref()
    await end
    clearTimeout(watchdog)
    scratch.remove()
  }
})
