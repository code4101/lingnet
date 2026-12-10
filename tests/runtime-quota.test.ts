import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { quotaObservation, RuntimeQuota } from '../server/runtime-quota.ts'
import { hahaModelDates } from '../src/quota.ts'

test('quota observations distinguish fresh balance, windows and unverified evidence', () => {
  const now = Date.parse('2026-11-26T02:00:00Z')
  const resource = 'fixture'
  const observe = (data: object, stale = false) =>
    quotaObservation({ resource, stale, data: { observed_at: now / 1000, ...data } }, resource, now)
  assert.equal(observe({ balance: 0.01 }).state, 'available')
  assert.equal(observe({ balances: [{ total_balance: '0' }, { total_balance: '1' }] }).state, 'available')
  assert.equal(observe({ windows: [{ remaining_percent: 0, reset_at: now / 1000 - 10 }] }).state, 'unknown')
  assert.equal(observe({ groups: [{ windows: [{ remaining_percent: 0, reset_at: now / 1000 + 60 }] }] }).state, 'exhausted')
  assert.equal(observe({ is_available: false }).state, 'exhausted')
  assert.equal(observe({ balance: 0 }, true).state, 'unknown')
  assert.equal(observe({ balance: 0, error: 'offline' }).state, 'unknown')
  assert.equal(observe({ balance: 1, observed_at: now / 1000 + 3600 }).state, 'unknown')
  assert.equal(quotaObservation({ resource: 'other', data: { balance: 0, observed_at: now / 1000 } }, resource, now).state, 'unknown')
})

test('quota source restricts the template to the configured loopback resource endpoint', () => {
  const mapping = '{"codex":{"default":"account:codex"}}'
  for (const url of ['http://10.0.0.1/quota/{resource}', 'http://127.0.0.1/quota?resource={resource}',
    'http://127.0.0.1/quota/{resource}/suffix/{resource}', 'http://user@127.0.0.1/{resource}/quota']) {
    assert.throws(() => new RuntimeQuota(url, 'fixture-token', mapping), /本机 HTTP/)
  }
  assert.doesNotThrow(() => new RuntimeQuota('http://127.0.0.1:8010/channels/{resource}/quota', 'fixture-token', mapping))
})

test('a superseded or unavailable feed response leaves the latest confirmed snapshot in force', async () => {
  const base = (Date.now() - 10_000) / 1000
  let sample = { resource: 'fixture', data: { observed_at: base, balance: 0 }, stale: false }
  let status = 200
  const server = createServer((_request, response) => response.writeHead(status).end(JSON.stringify(sample)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const feed = new RuntimeQuota(`http://127.0.0.1:${address.port}/quota/{resource}`, 'fixture',
      '{"codex":{"default":"fixture"}}', 0)
    const read = async () => {
      await feed.refresh('codex', [null], new AbortController().signal)
      return feed.observation('codex', null)?.state
    }
    assert.equal(await read(), 'exhausted')
    sample = { ...sample, data: { observed_at: base - 1, balance: 10 } }
    assert.equal(await read(), 'exhausted')
    sample = { ...sample, data: { observed_at: base + 1, balance: 10 }, stale: true }
    assert.equal(await read(), 'exhausted')
    sample = { ...sample, stale: false }
    assert.equal(await read(), 'available')
    status = 503
    assert.equal(await read(), 'available')
    assert.ok(feed.details('codex', null))
    status = 410
    assert.equal(await read(), 'unknown')
    assert.equal(feed.details('codex', null), undefined)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('credit grants project their original pace, while unmetered balances have no reset or pace', async () => {
  const now = Date.now()
  const start = now - 60_000
  const end = now + 60_000
  const at = (value: number) => new Date(value).toISOString()
  const points = [{ at: at(now - 20_000), value: 6 }, { at: at(now - 10_000), value: 10 }, { at: at(now), value: 8 }]
  let sample: object = { resource: 'fixture', provider: 'openai', data: {
    observed_at: now / 1000, available: true, window_start: at(start), window_end: at(end),
    grant_start: at(start - 60_000), grant_amount: 12, balance: 8, points,
  } }
  const server = createServer((_request, response) => response.end(JSON.stringify(sample)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const quota = new RuntimeQuota(`http://127.0.0.1:${address.port}/quota/{resource}`, 'fixture',
      '{"codex":{"default":"fixture"}}', 0)
    const refresh = () => quota.refresh('codex', [null], new AbortController().signal)
    await refresh()
    const credit = quota.details('codex', null)?.chart
    assert.equal(credit?.resetAt, at(end))
    assert.deepEqual(credit?.paces, [{ startAt: at(start - 60_000), endAt: at(end), startValue: 12, endValue: 0,
      label: '本期额度匀速消耗基准：本期额度 → $0' }])
    assert.deepEqual(credit?.points.map(point => point.value), [6, null, 10, 8])
    sample = { resource: 'fixture', provider: 'deepseek', data: { observed_at: now / 1000, total_window: {
      window_start: at(start), window_end: at(end), points,
    } } }
    await refresh()
    const balance = quota.details('codex', null)?.chart
    assert.equal(balance?.unit, '¥')
    assert.equal(balance?.resetAt, undefined)
    assert.deepEqual(balance?.paces, [])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('HahaModel retains measured zeros and bounded daily records without exposing its account metadata', async () => {
  assert.equal(hahaModelDates(Date.parse('2026-11-28T15:59:59Z')).at(-1), '2026-11-28')
  assert.equal(hahaModelDates(Date.parse('2026-11-28T16:00:00Z')).at(-1), '2026-11-29')
  const now = Date.now()
  const [earlier, gap, today] = hahaModelDates(now).slice(-3)
  const data = { observed_at: now / 1000, balance: 12, used_total: 5.25, active_key: 'sensitive-fixture-value',
    daily_usage: [
      { date: today, values: { claude: 2, gpt: 1.5, gemini: -1, ignored: 25 } },
      { date: earlier, values: { claude: 0 } }, { date: '2099-01-01', values: { claude: 99 } },
      { date: '2026-02-31', values: { qwen: 400 } },
    ],
    codehub_errors: [
      { date: earlier, error_total: 3, error_categories: { timeout: 1, http_429: 1, unrecognized: 1, invalid: -2 } },
      { date: gap, error_total: null, error_categories: { rate_limit: 2 } }, { date: today, error_total: 0 },
    ],
  }
  let response: object = { resource: 'fixture', provider: 'hahamodel', stale: true, data }
  const server = createServer((_request, res) => res.end(JSON.stringify(response)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const quota = new RuntimeQuota(`http://127.0.0.1:${address.port}/quota/{resource}`, 'fixture',
      '{"codex":{"default":"fixture"}}', 0)
    const refresh = () => quota.refresh('codex', [null], new AbortController().signal)
    await refresh()
    const detail = quota.details('codex', null)
    assert.equal(detail?.stale, true)
    assert.ok(detail?.readings.some(row => row.label === '累计已用' && row.text === '$5.25'))
    assert.deepEqual(detail?.hahaModel, {
      days: [{ date: today, values: { claude: 2, gpt: 1.5, ignored: 25 } }, { date: earlier, values: { claude: 0 } }],
      errors: [
        { date: earlier, final_errors: 0, retries: 0, by_status: {}, by_kind: {},
          error_total: 3, error_categories: { timeout: 1, http_429: 1, unrecognized: 1 } },
        { date: today, final_errors: 0, retries: 0, by_status: {}, by_kind: {}, error_total: 0, error_categories: {} },
      ],
    })
    assert.equal(JSON.stringify(detail).includes(data.active_key), false)
    assert.equal(quota.observation('codex', null)?.state, 'unknown')
    response = { resource: 'fixture', provider: 'hahamodel', data: { observed_at: now / 1000 } }
    await refresh()
    assert.equal(quota.details('codex', null)?.hahaModel, undefined)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
