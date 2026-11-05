import assert from 'node:assert/strict'
import test from 'node:test'
import { fixCjkEmphasis } from '../lingnet/web/chat/cjkEmphasis.ts'

test('moves CJK punctuation out of bold so the closing ** counts', () => {
  assert.equal(fixCjkEmphasis('**本次实测：**本机 Codex'), '**本次实测**：本机 Codex')
  assert.equal(fixCjkEmphasis('看**「测试」**结果'), '看「**测试**」结果')
})

test('leaves already-valid bold and code alone', () => {
  for (const ok of ['**结论**：可以', '**结论：** 后面有空格', '句末**加粗。**', '`**代码：**内`', '```\n**块：**内\n```']) {
    assert.equal(fixCjkEmphasis(ok), ok)
  }
  assert.equal(fixCjkEmphasis('`**x：**y` 外面**本次：**本机'), '`**x：**y` 外面**本次**：本机')
})

test('pairs ** in order so a closing ** is never taken as an opener', () => {
  const ok = '2. **evaluator 函数**：看任务有没有完成。**134 个指的就是这类函数。**'
  assert.equal(fixCjkEmphasis(ok), ok)
  assert.equal(fixCjkEmphasis('**a**：b **c。**d'), '**a**：b **c**。d')
})
