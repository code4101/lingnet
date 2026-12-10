import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeThinking, type TraceItem } from '../src/traceSteps.ts'

const thinking = (key: string, text: string): TraceItem => ({ key, step: { kind: 'thinking', text, at: 1 } })
const text = (key: string, value: string): TraceItem => ({ key, step: { kind: 'text', text: value, at: 1 }, text: value })

test('adjacent thinking steps collapse into one row like official Claude Code', () => {
  const merged = mergeThinking([
    thinking('a', '先看代码'),
    thinking('b', '再核对测试'),
    text('c', '结论'),
    thinking('d', '补充一句'),
  ])
  assert.deepEqual(merged.map(item => [item.key, item.step.kind, item.step.text]), [
    ['a', 'thinking', '先看代码\n\n再核对测试'],
    ['c', 'text', '结论'],
    ['d', 'thinking', '补充一句'],
  ])
  // 合并不能改到传入的过程记录，否则实时重渲染会把同一段思考重复拼接。
  assert.equal(merged[0]!.step.text, '先看代码\n\n再核对测试')
})

test('thinking separated by tool work keeps its own row', () => {
  const merged = mergeThinking([
    thinking('a', '想'),
    { key: 't', step: { kind: 'tools', ids: ['1'], at: 1 }, tools: [{ id: '1' } as never] },
    thinking('b', '继续想'),
  ])
  assert.deepEqual(merged.map(item => item.step.kind), ['thinking', 'tools', 'thinking'])
})
