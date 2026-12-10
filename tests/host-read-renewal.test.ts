import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createClient, RequestError } from '../src/client.ts'

test('hosted snapshots recover from a short gateway outage without replaying writes or cancelled reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  let status = 503
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url)
    return Response.json({ snapshot: 'restored' }, { status })
  })
  const client = createClient('/lingnet/api')
  const ref = { ai: 'codex' as const, id: 'existing' }
  const snapshot = client.conversation(ref)
  const abort = new AbortController()
  const cancelled = assert.rejects(client.sidebarOutput(abort.signal), { name: 'AbortError' })
  const unavailable = (e: unknown) => e instanceof RequestError && e.status === 503
  await assert.rejects(client.markSessionRead(ref, 'original'), unavailable)
  await assert.rejects(client.suppliers(), unavailable)
  await setImmediate()
  abort.abort()
  await cancelled
  assert.equal(calls.length, 4)
  t.mock.timers.tick(1000)
  await setImmediate()
  assert.equal(calls.length, 5)
  t.mock.timers.tick(4000)
  await setImmediate()
  assert.equal(calls.length, 6)
  // The 11-second host startup observed in production outlasts both early attempts.
  t.mock.timers.tick(6000)
  status = 200
  t.mock.timers.tick(2000)
  assert.deepEqual(await snapshot, { snapshot: 'restored' })
  assert.deepEqual(calls.slice(4), Array(3).fill('GET /lingnet/api/sessions/codex/existing'))
})

test('composer preferences survive a native reload without repeating a preference change', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  let status = 503
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET')
    return Response.json({ model: 'remembered' }, { status })
  })
  const client = createClient('/lingnet/api')
  const read = client.runtimePreferences('codex')
  await assert.rejects(client.rememberRuntimeChoice('codex', { supplier: null, model: null, effort: null }),
    (error: unknown) => error instanceof RequestError && error.status === 503)
  await setImmediate()
  status = 200
  t.mock.timers.tick(1000)
  assert.deepEqual(await read, { model: 'remembered' })
  assert.deepEqual(calls, ['GET', 'PUT', 'GET'])
})

test('reconnecting the event stream shares a single cookie probe and cancels it when events return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  class FakeEvents {
    static CLOSED = 2
    readyState = 2
    onerror: (() => void) | null = null
    onopen: (() => void) | null = null
    constructor() { streams.push(this) }
    close() {}
  }
  const streams: FakeEvents[] = []
  const win = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const events = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { parent: {} } })
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: FakeEvents })
  t.after(() => {
    if (win) Object.defineProperty(globalThis, 'window', win)
    else Reflect.deleteProperty(globalThis, 'window')
    if (events) Object.defineProperty(globalThis, 'EventSource', events)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  let probes = 0
  t.mock.method(globalThis, 'fetch', async () => { probes++; return Response.json({}, { status: 502 }) })
  const online: boolean[] = []
  const stop = createClient('/lingnet/api').subscribe(() => {}, value => online.push(value))
  t.after(stop)
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate() }
  streams[0]!.onerror!()
  await setImmediate()
  await tick(1000)
  await tick(500)
  assert.equal(streams.length, 2)
  streams[1]!.onerror!()
  await tick(1500)
  assert.equal(probes, 2)
  assert.equal(streams.length, 3)
  streams[2]!.onopen!()
  await tick(12000)
  assert.deepEqual(online, [false, false, true])
  assert.equal(probes, 2)
  streams[2]!.onerror!()
  await setImmediate()
  assert.equal(probes, 3)
  stop()
  await tick(12000)
  assert.equal(probes, 3)
  assert.equal(streams.length, 3)
})

test('expired cookie reads share a host renewal and retry once, without replaying submissions', async t => {
  const origin = 'https://host.example'
  const requests: string[] = []
  const parent = { postMessage(message: { type: string }, target: string) {
    assert.equal(target, origin)
    requests.push(message.type)
  } }
  const frame = Object.assign(new EventTarget(), { location: { origin }, parent })
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: frame })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const ack = (source: object, sender: string) => frame.dispatchEvent(Object.assign(new Event('message'), {
    source, origin: sender, data: { type: 'lingnet:reconnect' },
  }))
  let renewed = false
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url)
    return Response.json({}, { status: renewed && !url.endsWith('/suppliers') ? 200 : 401 })
  })
  const client = createClient('/lingnet/api')
  const unauthorized = (error: unknown) => error instanceof RequestError && error.status === 401
  await assert.rejects(client.overview(undefined, 'explicit-token'), unauthorized)
  await assert.rejects(createClient('/api').overview(), unauthorized)
  assert.equal(requests.length, 0)
  const overview = client.overview()
  const conversation = client.conversation({ ai: 'claude-code', id: 'existing' })
  const rejected = assert.rejects(client.suppliers(), unauthorized)
  const controller = new AbortController()
  const abandoned = assert.rejects(client.directories('', '', controller.signal), { name: 'AbortError' })
  await assert.rejects(client.refreshModels('claude-code', null), unauthorized)
  controller.abort()
  await abandoned
  assert.deepEqual(requests, ['lingnet:reconnect-request'])
  const before = calls.length
  ack({}, origin)
  ack(parent, 'https://other.example')
  await setImmediate()
  assert.equal(calls.length, before)
  renewed = true
  ack(parent, origin)
  await Promise.all([overview, conversation, rejected])
  assert.deepEqual(calls.slice(before).sort(), [
    'GET /lingnet/api/overview', 'GET /lingnet/api/sessions/claude-code/existing', 'GET /lingnet/api/suppliers',
  ])
  assert.equal(calls.filter(call => call.startsWith('POST')).length, 1)
  assert.equal(requests.length, 1)
})
