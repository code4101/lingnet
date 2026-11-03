import assert from 'node:assert/strict'
import test from 'node:test'
import { localPath, previewType } from '../lingnet/web/chat/localFiles.ts'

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
