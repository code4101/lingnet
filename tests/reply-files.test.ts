import assert from 'node:assert/strict'
import test from 'node:test'
import { hasReplyFile, replyFilePath } from '../src/reply-files.ts'

test('local reply paths recognize Windows, escaped filenames and configured POSIX roots without capturing web URLs', () => {
  const roots = ['/exports']
  assert.equal(replyFilePath('file:///C:/My%20Folder/现%23场.png', roots), 'C:/My Folder/现#场.png')
  assert.equal(replyFilePath('c:\\exports\\proof.txt', roots), 'c:\\exports\\proof.txt')
  assert.equal(replyFilePath('/exports/report.txt#top', roots), '/exports/report.txt')
  assert.equal(replyFilePath('~/report.txt', roots), '~/report.txt')
  for (const url of ['/exports-other/report.txt', '/data-platform/note', 'https://example.com/exports/a.png',
    'file://remote/home/a.png', '//example.com/exports/a.png', '/exports/corrupt%zz.png', '/exports/null%00.png']) {
    assert.equal(replyFilePath(url, roots), undefined)
  }
})

test('reply authorization follows rendered Markdown rather than prose, fenced code, or unused definitions', () => {
  const roots = ['/exports']
  const payload = [
    '![屏幕][image]', '', '[image]: /exports/screenshot.png', '',
    '[文本](/exports/note.txt)', '', '`/exports/a#b.md`', '',
    '[wrapper `/exports/decoy.txt`](https://example.com/)', '',
    '```markdown', '[code sample](/exports/sample.txt)', '```', '',
    'Just /exports/mentioned.txt.',
    '', '[unused]: /exports/unused.txt', '',
    '[duplicate]: /exports/first.txt', '[duplicate]: /exports/second.txt', '', '[duplicate]',
  ].join('\n')
  assert.equal(hasReplyFile(payload, '/exports/screenshot.png', roots, true), true)
  assert.equal(hasReplyFile(payload, '/exports/note.txt', roots, false), true)
  assert.equal(hasReplyFile(payload, '/exports/note.txt', roots, true), false)
  assert.equal(hasReplyFile(payload, '/exports/a#b.md', roots, false), true)
  assert.equal(hasReplyFile(payload, '/exports/first.txt', roots, false), true)
  for (const suffix of ['decoy.txt', 'sample.txt', 'mentioned.txt', 'unused.txt', 'second.txt']) {
    assert.equal(hasReplyFile(payload, '/exports/' + suffix, roots, false), false)
  }
})
