import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '../src/client.ts'
import { fixtureInboxHeaders, fixtureToken } from './peer-fixture.ts'
import { startRestartFixture } from './service-restart-fixture.ts'

async function eventually<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let count = 0; count < 400; count++) {
    const value = await Promise.resolve().then(read).catch(() => undefined)
    if (value) return value
    await delay(25)
  }
  assert.fail('重启状态未按预期变化')
}

test('restart replaces the API immediately and resumes the same native turn', { timeout: 15_000 }, async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-workspace-restart-'))
  const journal = join(scratch.path, 'started.jsonl')
  const preload = `
    import { NativeRunner } from ${JSON.stringify(new URL('../server/harness.ts', import.meta.url).href)}
    import { appendFileSync } from 'node:fs'
    import { setTimeout as wait } from 'node:timers/promises'
    NativeRunner.prototype.run = async ({ prompt, signal, nativeId, checkpoint, delta }) => {
      appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ pid: process.pid, prompt, nativeId: nativeId ?? null }) + '\\n')
      if (!nativeId && prompt === '当前轮次') {
        checkpoint?.('restart-thread', true)
        while (true) await wait(25, undefined, { signal })
      }
      delta?.('续接完成')
      return { text: '续接完成', model: 'codex-test', nativeId }
    }
  `
  const service = await startRestartFixture(join(scratch.path, 'data'), {
    preload,
    settings: {
      LINGNET_NATIVE: '1',
      LINGNET_CODEX_EXECUTABLE: resolve('tests/native-fixture.mjs'),
      LINGNET_CODEX_HOME: join(scratch.path, 'codex'),
      LINGNET_CODEX_MODEL: 'codex-test',
      LINGNET_CODEX_DISCOVER: '0',
      LINGNET_CLAUDE_HOME: '',
      LINGNET_CLAUDE_EXECUTABLE: '',
    },
  })
  const api = createClient(service.origin + '/api')
  const device = api.peerDirectory(fixtureInboxHeaders.Authorization.slice(7))
  const ref = { ai: 'codex', id: 'restart-thread' } as const
  const independent = { ai: 'codex', id: 'independent-thread' } as const
  const readRuns = () => readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  try {
    const first = (await device.device()).service!
    assert.equal(first.restartRequestedAt, null)
    await assert.rejects(api.peerDirectory(fixtureToken).restartDevice(first.pid), { status: 403 })
    await api.send({ id: 'running-request', target: { draft: { ...ref, folder: 'default', parent: null } }, text: '当前轮次', files: [] })
    await eventually(() => readRuns().length === 1)
    const requested = (await device.restartDevice(first.pid)).service!
    assert.equal(requested.pid, first.pid)
    assert.ok(requested.restartRequestedAt)
    assert.ok(requested.activeWork > 0)
    assert.equal((await device.restartDevice(first.pid)).service?.restartRequestedAt, requested.restartRequestedAt)

    const next = await eventually(async () => {
      const state = (await device.device().catch(() => undefined))?.service
      return state && state.pid !== first.pid ? state : undefined
    })
    assert.equal(next.restartRequestedAt, null)
    await assert.rejects(device.restartDevice(next.pid), { status: 429 })
    assert.equal((await device.device()).service?.pid, next.pid)
    const final = await eventually(async () => {
      const current = await api.conversation(ref)
      return current.messages.some(row => row.text === '续接完成') && !current.queue.length ? current : undefined
    })
    assert.deepEqual(final.messages.filter(row => row.role === 'assistant').map(row => row.text), ['续接完成'])
    const runs = readRuns()
    assert.equal(runs.length, 2)
    assert.equal(runs[0].pid, first.pid)
    assert.equal(runs[0].prompt, '当前轮次')
    assert.equal(runs[1].pid, next.pid)
    assert.equal(runs[1].nativeId, 'restart-thread')
    assert.match(runs[1].prompt, /继续完成原始请求/)

    await api.send({ id: 'independent-request', target: { draft: { ...independent, folder: 'default', parent: null } },
      text: '另一个会话的新问题', files: [new File(['fixture'], 'proof.txt')] })
    const other = await eventually(async () => {
      const current = await api.conversation(independent)
      return current.messages.some(row => row.text === '续接完成') ? current : undefined
    })
    assert.equal(other.messages.find(row => row.text === '另一个会话的新问题')?.attachments?.[0]?.name, 'proof.txt')
  } finally {
    await service.stop()
  }
})
