import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

test('host session retries transient handshakes and preserves the mounted frame only for the same identity', async t => {
  const { createHostPreview } = await import(new URL('../host-preview.js', import.meta.url).href)
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(import.meta.url) })
  t.after(() => {
    if (location) Object.defineProperty(globalThis, 'location', location)
    else Reflect.deleteProperty(globalThis, 'location')
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let status = 503
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
  const frames: string[] = []
  const bridge = createHostPreview((src: string, message: string) => frames.push(src ? 'mounted' : message || 'clear'))
  await bridge.update('first')
  assert.match(frames.at(-1)!, /正在重试/)
  status = 200
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(frames.at(-1), 'mounted')

  const count = frames.length
  status = 503
  t.mock.timers.tick(8 * 60_000)
  await setImmediate()
  status = 200
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 4)
  assert.equal(frames.length, count)

  status = 403
  await bridge.update('first')
  assert.match(frames.at(-1)!, /无权/)
  status = 200
  await bridge.update('first')
  assert.equal(frames.at(-1), 'mounted')
  status = 503
  await bridge.update('second')
  assert.deepEqual(frames.slice(-2), ['clear', '灵网暂时无法连接，正在重试'])
  await bridge.dispose()
  const disposed = fetch.mock.callCount()
  t.mock.timers.tick(8 * 60_000)
  await setImmediate()
  assert.equal(fetch.mock.callCount(), disposed)
})

test('concurrent updates share a pending login while switching accounts still starts a new login', async t => {
  const { createHostPreview } = await import(new URL('../host-preview.js', import.meta.url).href)
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(import.meta.url) })
  t.after(() => {
    if (location) Object.defineProperty(globalThis, 'location', location)
    else Reflect.deleteProperty(globalThis, 'location')
  })
  const credentials: string[] = []
  let finish!: () => void
  const first = new Promise<void>(resolve => { finish = resolve })
  t.mock.method(globalThis, 'fetch', async (_: URL, init: RequestInit) => {
    const credential = new Headers(init.headers).get('Authorization')
    if (credential) credentials.push(credential)
    if (credential === 'Bearer first') await first
    return new Response(null, { status: 200 })
  })
  const frames: string[] = []
  const bridge = createHostPreview((url: string) => frames.push(url))
  const pending = bridge.update('first')
  await setImmediate()
  assert.equal(bridge.update('first'), pending)
  const switched = bridge.update('second')
  assert.notEqual(switched, pending)
  assert.equal(bridge.update('second'), switched)
  finish()
  await switched
  assert.deepEqual(credentials, ['Bearer first', 'Bearer second'])
  assert.equal(frames.filter(Boolean).length, 1)
  await bridge.dispose()
})
