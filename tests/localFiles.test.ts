import assert from 'node:assert/strict'
import test from 'node:test'
import { localPath, previewType, sameSite } from '../lingnet/web/chat/localFiles.ts'

test('local paths in AI replies are recognised, site links are not', () => {
  assert.equal(localPath('/Users/kunze/a b.png'), '/Users/kunze/a b.png')
  assert.equal(localPath('/Users/kunze/a%20b.png'), '/Users/kunze/a b.png')
  assert.equal(localPath('file:///tmp/x.pdf'), '/tmp/x.pdf')
  assert.equal(localPath('/private/tmp/shot.png#L2'), '/private/tmp/shot.png')
  assert.equal(localPath('D:\\home\\a.docx'), 'D:\\home\\a.docx')
  for (const href of ['/data-platform/computer-use/spec', 'https://data.code4101.com/x.png', 'a.png', '#h', undefined])
    assert.equal(localPath(href), undefined)
})

test('preview types never let html or svg run', () => {
  assert.equal(previewType('a.html'), 'text/plain;charset=utf-8')
  assert.equal(previewType('a.svg'), 'text/plain;charset=utf-8')
  assert.equal(previewType('a.pdf'), 'application/pdf')
  assert.equal(previewType('a.docx'), undefined)
})

const at = (url: string) => { const u = new URL(url); return { hostname: u.hostname, origin: u.origin, href: u.href } }

test('localhost links follow the domain the page is opened on', () => {
  const pub = at('https://code4101.com/cluster/lingnet')
  assert.equal(sameSite('http://localhost:5173/data-platform/x?a=1#b', pub), 'https://code4101.com/data-platform/x?a=1#b')
  assert.equal(sameSite('http://127.0.0.1:8000/api/y.png', pub), 'https://code4101.com/api/y.png')
  assert.equal(sameSite('https://example.com/z', pub), '') // 不是 localhost：不动
  assert.equal(sameSite('/site/path', pub), '')
  assert.equal(sameSite('http://localhost:5173/x', at('http://localhost:5173/cluster/lingnet')), '') // 本机打开：照用
})
