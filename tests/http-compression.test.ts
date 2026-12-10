import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { listening } from './peer-fixture.ts'
import { createClient } from '../src/client.ts'

function raw(origin: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    get(origin + path, { headers }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject)
  })
}

test('JSON and immutable assets honor the requested content encoding', async () => {
  await using fixture = await mkdtempDisposable(join(tmpdir(), 'lingnet-gzip-'))
  const web = join(fixture.path, 'static')
  await mkdir(join(web, 'assets'), { recursive: true })
  const asset = Buffer.from('/* fixture */\n'.repeat(300))
  await writeFile(join(web, 'assets', 'sample-test.js'), asset)
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_DATA_DIR: fixture.path, LINGNET_IN_MEMORY: '1',
    LINGNET_NATIVE: '0', LINGNET_LEGACY_URL: '', LINGNET_MOUNT_PATH: '',
    LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_WEB_DIST: web,
  } })
  const closed = once(child, 'close')
  try {
    const origin = await listening(child)
    const packed = await raw(origin, '/api/overview', { 'accept-encoding': 'gzip' })
    assert.equal(packed.status, 200)
    assert.equal(packed.headers['content-encoding'], 'gzip')
    assert.equal(packed.headers.vary, 'Accept-Encoding')
    const parsed = JSON.parse(gunzipSync(packed.body).toString())
    assert.ok(Array.isArray(parsed.sessions))

    const compact = await raw(origin, '/api/overview', { 'accept-encoding': 'gzip, br' })
    assert.equal(compact.headers['content-encoding'], 'br')
    assert.deepEqual(JSON.parse(brotliDecompressSync(compact.body).toString()), parsed)
    for (const [accept, encoding] of [
      ['gzip;q=0, br', 'br'], ['gzip, br;q=0.3', 'gzip'], ['br', 'br'],
      ['*;q=1, br;q=0', 'gzip'], ['identity, gzip;q=0.2', undefined], ['gzip;q=0, br;q=0', undefined],
    ] as const) {
      const response = await raw(origin, '/assets/sample-test.js', { 'accept-encoding': accept })
      assert.equal(response.headers['content-encoding'], encoding)
      assert.equal(Number(response.headers['content-length']), response.body.length)
      const decode = encoding === 'br' ? brotliDecompressSync : encoding === 'gzip' ? gunzipSync : Buffer.from
      assert.deepEqual(decode(response.body), asset)
    }

    // 不支持压缩的客户端仍拿到完整 JSON，代理或脚本不必理解编码。
    const plain = await raw(origin, '/api/overview', { 'accept-encoding': 'identity' })
    assert.equal(plain.headers['content-encoding'], undefined)
    assert.deepEqual(JSON.parse(plain.body.toString()), parsed)

    const api = createClient(origin + '/api')
    const target = (await api.overview()).sessions.find(session => session.status === 'idle' && !session.liveTerminal)!
    const path = '/api/sessions/' + target.ai + '/' + encodeURIComponent(target.id)
    const first = await raw(origin, path)
    const tag = first.headers.etag
    assert.equal(typeof tag, 'string')
    const headers = { 'If-None-Match': String(tag) }
    const same = await raw(origin, path, headers)
    assert.equal(same.status, 304)
    assert.equal(same.body.length, 0)
    assert.equal(same.headers['cache-control'], 'no-store')
    assert.equal((await raw(origin, path + '-absent', headers)).status, 404)
    const prior = await api.conversation(target)
    assert.equal(await api.conversation(target, undefined, undefined, prior), prior)
    await api.rename(target, 'Snapshot changed')
    const changed = await api.conversation(target, undefined, undefined, prior)
    assert.notEqual(changed, prior)
    assert.equal(changed.session.name, 'Snapshot changed')
  } finally {
    child.kill()
    await closed
  }
})
