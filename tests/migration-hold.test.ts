import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtempDisposable, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { backupWorkspace } from '../server/storage-snapshot.ts'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'

test('migration hold waits for a running turn and releases the surviving queue in order', async () => {
  await using fixture = await mkdtempDisposable(join(tmpdir(), 'lingnet-cutover-hold-'))
  const marker = join(fixture.path, 'hold')
  const allowResponse = join(fixture.path, 'allow-response')
  const proto = new URL('../server/harness.ts', import.meta.url).href
  // Use the real HTTP server and dispatcher, controlling only when the model returns.
  const harness = `import { DemoRunner } from ${JSON.stringify(proto)};
    import { existsSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    DemoRunner.prototype.run = async function (input) {
      while (!existsSync(${JSON.stringify(allowResponse)})) await setTimeout(15, undefined, { signal: input.signal });
      return { text: '正常结束', model: 'demo-standard' };
    }`
  const child = spawn(process.execPath, ['--import', 'data:text/javascript;base64,' + Buffer.from(harness).toString('base64'),
    'server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_DATA_DIR: fixture.path, LINGNET_MIGRATION_HOLD_FILE: marker,
      LINGNET_NATIVE: '0', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_MOUNT_PATH: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
    } })
  const closed = once(child, 'close')
  try {
    const origin = await listening(child)
    const api = createClient(origin + '/api')
    const target = { ai: 'codex', id: 'cutover-case' } as const
    const status = async () => {
      const result = await fetch(origin + '/api/runtime/migration-hold')
      assert.equal(result.status, 200)
      return result.json()
    }
    const waitForStatus = async (state: string) => {
      for (let i = 0; i < 75; i++) {
        const value = await status()
        if (value.state === state) return value
        await delay(30)
      }
      throw new Error('交接未进入 ' + state)
    }
    const instance = (await waitForStatus('open')).instance
    await api.send({ id: 'already-accepted', target: { draft: { ...target, folder: 'default', parent: null } }, text: '第一轮', files: [] })
    await api.send({ id: 'still-queued', target: { session: target }, text: '第二轮', files: [] })
    await writeFile(marker, 'a'.repeat(32))
    assert.equal((await waitForStatus('draining')).work.chat, 1)
    await assert.rejects(api.send({ id: 'while-held', target: { session: target }, text: '应重试', files: [] }), { status: 503 })
    await writeFile(allowResponse, 'ok')
    const held = await waitForStatus('held')
    assert.equal(held.instance, instance)
    assert.equal(held.holdId, 'a'.repeat(32))
    const partial = await api.conversation(target)
    assert.equal(partial.messages.at(-1)?.text, '正常结束')
    assert.deepEqual(partial.queue.map(row => row.id), ['still-queued'])
    const url = origin + '/api/runtime/migration-hold'
    const destination = join(fixture.path, 'held-copy')
    const execute = promisify(execFile)
    const { stdout } = await execute(process.execPath, ['server/recovery-cli.ts', 'backup', 'demo', fixture.path, destination,
      '--runtime-hold-url', url, '--runtime-hold-id', held.holdId], {
      windowsHide: true, timeout: 10_000, env: { ...process.env, LINGNET_RUNTIME_HOLD_TOKEN: '' },
    })
    assert.equal(JSON.parse(stdout).sourceRuntimeInstance, instance)
    const verified = await execute(process.execPath, ['server/recovery-cli.ts', 'verify', destination],
      { windowsHide: true, timeout: 10_000 })
    assert.equal(JSON.parse(verified.stdout).sourceRuntimeInstance, instance)
    const other = join(fixture.path, 'other')
    await mkdir(other)
    await writeFile(join(other, 'preview.sqlite'), '')
    const rejected = join(fixture.path, 'rejected')
    await assert.rejects(backupWorkspace('demo', other, rejected, { url, id: held.holdId }), /工作区、停写编号不匹配/)
    await assert.rejects(lstat(rejected), { code: 'ENOENT' })
    let checks = 0
    const restarted = createServer((_request, response) => response.end(JSON.stringify({
      ...held, instance: String(++checks).repeat(32),
    }))).listen(0, '127.0.0.1')
    try {
      await once(restarted, 'listening')
      const location = restarted.address()
      assert.ok(location && typeof location !== 'string')
      await assert.rejects(backupWorkspace('demo', fixture.path, rejected, {
        url: 'http://127.0.0.1:' + location.port + '/api/runtime/migration-hold', id: held.holdId,
      }), /运行实例或工作区在复制期间变化/)
      await assert.rejects(lstat(rejected), { code: 'ENOENT' })
    } finally { await new Promise<void>(done => restarted.close(() => done())) }
    await unlink(marker)
    for (let i = 0; i < 75; i++) {
      const final = await api.conversation(target)
      if (final.queue.length === 0 && !final.turn) {
        assert.deepEqual(final.messages.map(row => row.text), ['第一轮', '正常结束', '第二轮', '正常结束'])
        return
      }
      await delay(30)
    }
    throw new Error('解除停派后发件箱没有恢复')
  } finally { child.kill(); await closed }
})
