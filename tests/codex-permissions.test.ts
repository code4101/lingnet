import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { NativeRunner } from '../server/harness.ts'
import { afterFailure, initialAttempt, retryStatus } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'

test('workspace-write is opt-in and the selected sandbox reaches new and resumed CLI invocations', async () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-permissions-'))
  const log = join(scratch.path, 'argv.jsonl')
  const settings = { LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_HOME: join(scratch.path, 'codex'),
    LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'), LINGNET_CODEX_ENV_SANDBOX_TEST_LOG: log }
  try {
    const input = { ai: 'codex' as const, prompt: 'isolated permission proof', signal: new AbortController().signal, delta() {} }
    const standard = new NativeRunner(scratch.path, settings)
    const first = await standard.run(input)
    await assert.rejects(standard.run({ ...input, sandbox: 'workspace-write' }), /workspace permission:/)
    const elevated = new NativeRunner(scratch.path, { ...settings, LINGNET_CODEX_WORKSPACE_WRITE: '1' })
    await elevated.run({ ...input, nativeId: first.nativeId, sandbox: 'workspace-write' })
    await assert.rejects(elevated.run({ ...input, sandbox: 'workspace-write', peerReception: true }), /workspace permission:/)
    const peer = new NativeRunner(scratch.path, { ...settings, LINGNET_PEER_CODEX_WORKSPACE_WRITE: '1' })
    await assert.rejects(peer.run({ ...input, sandbox: 'workspace-write' }), /workspace permission:/)
    await peer.run({ ...input, sandbox: 'workspace-write', peerReception: true })
    const launches = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(launches.length, 3)
    assert.equal(launches[0]?.[launches[0].indexOf('-s') + 1], 'read-only')
    assert.equal(launches[1]?.[launches[1].indexOf('-s') + 1], 'workspace-write')
    assert.equal(launches[2]?.[launches[2].indexOf('-s') + 1], 'workspace-write')
    assert.ok(launches.every(args => args.includes('approval_policy="never"')))
    assert.ok(launches[1]?.includes('sandbox_workspace_write.network_access=false'))
    assert.ok(launches[1]?.includes('sandbox_workspace_write.writable_roots=[]'))
    assert.ok(launches[1]?.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'))
    assert.ok(launches[1]?.includes('sandbox_workspace_write.exclude_slash_tmp=true'))
    assert.equal(launches[1]?.includes('windows.sandbox="unelevated"'), process.platform === 'win32')
    assert.deepEqual(launches[1]?.slice(launches[1].indexOf('resume'), -1), ['resume', first.nativeId])
  } finally { scratch.remove() }
})

test('sandbox is immutable in queue deduplication and survives restart without changing the thread on policy withdrawal', () => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-sandbox-queue-'))
  const file = join(scratch.path, 'workspace.sqlite')
  const target = { ai: 'codex', id: 'permission-proof' } as const
  const draft = { draft: { ...target, folder: 'default', parent: null } }
  try {
    const initial = new Repository(file)
    try {
      initial.submit('write-turn', draft, 'record', [], undefined, { allowed: [], sandbox: 'workspace-write' })
      assert.throws(() => initial.submit('write-turn', draft, 'record', [], undefined, { allowed: [] }), { status: 409 })
      initial.submit('read-turn', { session: target }, 'inspect', [], undefined, { allowed: [] })
      initial.submit('plan-turn', { session: target }, 'plan', [], undefined, { allowed: [], codexPlan: true })
      assert.throws(() => initial.submit('plan-turn', { session: target }, 'plan', [], undefined, { allowed: [] }), { status: 409 })
      const { rows } = initial.captureQueuePlan(target)
      assert.deepEqual(initial.applyQueueBatch(target, rows, [], [{ ids: ['write-turn', 'read-turn'], task: 'combine' }]).branches, [])
      assert.deepEqual(initial.applyQueueBatch(target, rows, [], [{ ids: ['read-turn', 'plan-turn'], task: 'combine' }]).branches, [])
      assert.equal(initial.conversation(target).queue[0]?.sandbox, 'workspace-write')
    } finally { initial.close() }
    const restarted = new Repository(file)
    try {
      assert.equal(restarted.claim()?.item.sandbox, 'workspace-write')
      assert.equal(restarted.conversation(target).queue.find(item => item.id === 'plan-turn')?.codexPlan, true)
    } finally { restarted.close() }
    const attempt = { ...initialAttempt({ nativeId: 'saved-thread' }), retries: 3, accepted: true }
    const problem = 'workspace permission: unavailable'
    assert.deepEqual(afterFailure(attempt, problem, 0, 10, 3), { ...attempt, dueAt: 300_000, modelBlocked: undefined })
    assert.match(retryStatus(problem), /运行权限暂不可用/)
  } finally { scratch.remove() }
})
