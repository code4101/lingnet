import assert from 'node:assert/strict'
import test from 'node:test'
import { alignImageMarkers, imageAttachmentLabels, insertImageMarkers, removeImageMarker, runnerText, snapshotFiles, withoutImageMarkers } from '../src/attachments.ts'

test('pasted files are copied immediately instead of keeping the clipboard reference', async () => {
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
  let readable = true
  const source = new File([bytes], '4851795e3d26034161ed510f0c41078d9.png', { type: 'image/png' })
  const original = source.arrayBuffer.bind(source)
  Object.defineProperty(source, 'arrayBuffer', { value: async () => {
    // 模拟剪贴板在换会话后失效：原引用读不出来，副本仍可读。
    if (!readable) throw new DOMException('The requested file could not be read', 'NotReadableError')
    return original()
  } })

  const [copy] = await snapshotFiles([source])
  readable = false

  assert.notEqual(copy, source)
  assert.equal(copy!.name, source.name)
  assert.equal(copy!.type, 'image/png')
  assert.deepEqual(new Uint8Array(await copy!.arrayBuffer()), bytes)
})

test('image markers stay inline at the paste position and are removed with the image', () => {
  const first = new File([], 'a.png', { type: 'image/png' })
  const note = new File([], 'note.txt', { type: 'text/plain' })
  const second = new File([], 'b.webp', { type: 'image/webp' })
  const labels = imageAttachmentLabels([first, note, second])
  assert.deepEqual([...labels.values()], ['[Image #1]', '[Image #2]'])

  // 分两次粘贴：每次插在当前光标处，编号按图片顺序延续。
  const once = insertImageMarkers('前后', 1, 1, [labels.get(first)!])
  assert.equal(once, '前[Image #1]后')
  const twice = insertImageMarkers(once, once.length - 1, once.length - 1, [labels.get(second)!])
  assert.equal(twice, '前[Image #1][Image #2]后')

  // 删掉第一张：标识一起消失，剩下的标识重新编号。
  assert.equal(removeImageMarker(twice, '[Image #1]'), '前[Image #1]后')
  // 正文里没有的标识不误改其它文字。
  assert.equal(removeImageMarker('普通文本', '[Image #1]'), '普通文本')
  // 运行器正文不含占位标识。
  assert.equal(withoutImageMarkers(twice), '前后')
})

test('pasting before an existing image keeps attachments and markers in the same order', () => {
  const first = new File([], 'a.png', { type: 'image/png' })
  const note = new File([], 'note.txt', { type: 'text/plain' })
  const second = new File([], 'b.png', { type: 'image/png' })
  const files = [first, note, second]
  const labels = imageAttachmentLabels(files)
  // 第二张图插在第一张前面：正文先出现 #2，必须把第二张排到附件前面，显示才不会错位。
  const pasted = insertImageMarkers('[Image #1]后', 0, 0, [labels.get(second)!])
  const aligned = alignImageMarkers(pasted, files)
  assert.deepEqual(aligned.files, [second, note, first])
  assert.equal(aligned.text, '[Image #1][Image #2]后')
})

test('only Claude Code keeps the inline image markers in the runner prompt', () => {
  // 官方 Claude Code 正文里就是 [Image #n]，图片再作为内容块附上；对齐它才能引用到同一张图。
  assert.equal(runnerText('claude-code', '前[Image #1]后'), '前[Image #1]后')
  // 其他运行器不认这个标识，按原逻辑去掉，只把图片作为附件送达。
  assert.equal(runnerText('codex', '前[Image #1]后'), '前后')
  assert.equal(runnerText('dsh', '[Image #1][Image #2]'), '')
})
