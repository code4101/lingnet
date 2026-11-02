import assert from 'node:assert/strict'
import test from 'node:test'
import { splitFileNote } from '../lingnet/web/chat/display.ts'

test('file note at the end of a prompt becomes file refs', () => {
  const text = '看看这两个\n\n附件（已保存在本机）：\n- /n/uploads/2026-11-02/ab12cd34-a.txt（a.txt，12 字节）\n- /n/uploads/2026-11-02/ef56-报告，终版.docx（报告，终版.docx，3400 字节）'
  assert.deepEqual(splitFileNote(text), {
    text: '看看这两个',
    files: [
      { path: '/n/uploads/2026-11-02/ab12cd34-a.txt', name: 'a.txt', size: 12 },
      { path: '/n/uploads/2026-11-02/ef56-报告，终版.docx', name: '报告，终版.docx', size: 3400 },
    ],
  })
  // 只发文件时没有正文
  assert.deepEqual(splitFileNote('附件（已保存在本机）：\n- /x/b.pdf（b.pdf，1 字节）'), { text: '', files: [{ path: '/x/b.pdf', name: 'b.pdf', size: 1 }] })
  // 用户自己写的同名字样不误拆
  const typed = '附件（已保存在本机）：\n随便写的'
  assert.deepEqual(splitFileNote(typed), { text: typed, files: [] })
})

