import assert from 'node:assert/strict'
import test from 'node:test'
import { localPath, sameSite } from '../lingnet/web/chat/localFiles.ts'

const at = (url: string) => { const u = new URL(url); return { hostname: u.hostname, origin: u.origin, href: u.href } }

test('localhost links follow the domain the page is opened on', () => {
  const pub = at('https://code4101.com/cluster/lingnet')
  assert.equal(sameSite('http://localhost:5173/data-platform/x?a=1#b', pub), 'https://code4101.com/data-platform/x?a=1#b')
  assert.equal(sameSite('http://127.0.0.1:8000/api/y.png', pub), 'https://code4101.com/api/y.png')
  assert.equal(sameSite('https://example.com/z', pub), '') // 不是 localhost：不动
  assert.equal(sameSite('/site/path', pub), '')
  assert.equal(sameSite('http://localhost:5173/x', at('http://localhost:5173/cluster/lingnet')), '') // 本机打开：照用
})

test('local paths in inline code are recognized', () => {
  assert.equal(localPath('/tmp/shot.png'), '/tmp/shot.png')
  assert.equal(localPath('/data-platform/reports'), undefined)
})
