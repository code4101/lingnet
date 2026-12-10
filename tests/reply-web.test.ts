import assert from 'node:assert/strict'
import test from 'node:test'
import { parseReplyWebRoutes, remapReplyWeb } from '../src/reply-web.ts'

const source = 'http://localhost:61951'
const rules = parseReplyWebRoutes(JSON.stringify([
  { source, from: '/reports', to: '/published', images: true },
  { source, from: '/reports/internal', to: '/review' },
  { source: 'http://[::1]:61952', from: '/notes' },
]))

test('assistant web links map on the host by exact origin and longest path prefix, preserving query and fragment', () => {
  assert.equal(remapReplyWeb(source + '/reports/报告%20a.html?q=1#top', rules, false),
    '/published/%E6%8A%A5%E5%91%8A%20a.html?q=1#top')
  assert.equal(remapReplyWeb(source + '/reports', rules, false), '/published')
  assert.equal(remapReplyWeb(source + '/reports/internal/a', rules, false), '/review/a')
  assert.equal(remapReplyWeb(source + '/reports/photo.png', rules, true), '/published/photo.png')
  assert.equal(remapReplyWeb('http://[::1]:61952/notes/welcome', rules, false), '/notes/welcome')
  assert.equal(remapReplyWeb('https://example.org/reports/a', rules, true), null)
  assert.equal(remapReplyWeb('/tmp/attachment.png', rules, true), null)
})

test('hosted replies leave unapproved loopback paths, ports and images inert', () => {
  for (const url of [source + '/reports-old/a', source + '/api', source + '/reports/a%2fb.png',
    source + '/reports/a%5cb', source + '/reports/a%252fb', source + '/reports/%00control',
    'http://localhost:61953/reports/a', 'http://127.2.3.4:61951/reports/a', 'http://[::ffff:127.0.0.1]:61951/reports/a',
    '//localhost:61951/reports/a', 'http:localhost:61951/reports/a', 'http://admin@localhost:61951/reports/a']) {
    assert.equal(remapReplyWeb(url, rules, false), undefined, url)
  }
  assert.equal(remapReplyWeb(source + '/reports/internal/private.png', rules, true), undefined)
  assert.equal(remapReplyWeb(source + '/reports/something.html', rules, true), undefined)
  assert.equal(remapReplyWeb(source + '/reports/photo.png', [], true), undefined)
})

test('host configuration cannot register a wildcard, API path, mount or an external source', () => {
  const bad = [{ from: '/' }, { to: '/api/private' }, { to: '/cluster' },
    { to: '/customer/preview/anything' }, { to: '/publish/../another' },
    { source: 'https://example.org:61951' }, { source: source + '/' }, { images: 'true' }]
  for (const options of bad) {
    assert.throws(() => parseReplyWebRoutes(JSON.stringify([{ source, from: '/reports', ...options }]), '/customer/preview'))
  }
  assert.throws(() => parseReplyWebRoutes(JSON.stringify([{ source, from: '/reports' }, { source, from: '/reports' }])), /重复/)
})
