import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolActivity } from '../src/domain.ts'
import { turnStatusLabel } from '../src/turn-status.ts'

function activity(name: string, status: ToolActivity['status'], input?: Record<string, unknown>): ToolActivity {
  const text = input ? JSON.stringify(input) : undefined
  return { id: `${name}-${status}`, name, status, input: text ? { text, length: text.length } : undefined }
}

test('turn status distinguishes thinking, replying and working', () => {
  assert.equal(turnStatusLabel({ phase: 'thinking' }), '思考中')
  assert.equal(turnStatusLabel({ phase: 'replying' }), '回复中')
  assert.equal(turnStatusLabel({ phase: 'working' }), '工作中')
})

test('a running tool keeps the concrete action and summary', () => {
  assert.equal(turnStatusLabel({ phase: 'working' }, [activity('Bash', 'running', { command: 'git pull' })]),
    '正在运行 git pull')
  assert.equal(turnStatusLabel({ phase: 'working' }, [activity('Read', 'running', { file_path: 'src/App.tsx' })]),
    '正在读取 src/App.tsx')
  assert.equal(turnStatusLabel({ phase: 'thinking' }, [activity('command_execution', 'running', { description: '跑测试' })]),
    '正在运行 跑测试')
})

test('finished tools fall back to working instead of a stale reply label', () => {
  assert.equal(turnStatusLabel({ phase: 'working' }, [activity('Bash', 'completed', { command: 'git pull' })]), '工作中')
})

test('old processes without the replying phase keep streamed text readable', () => {
  assert.equal(turnStatusLabel({ phase: 'working', text: '已输出一段' }), '回复中')
  assert.equal(turnStatusLabel({ phase: 'working', text: '已输出一段' },
    [activity('Bash', 'completed', { command: 'git pull' })]), '工作中')
})

test('approval and question states take precedence', () => {
  assert.equal(turnStatusLabel({ phase: 'replying', approvals: [{ id: 'a', tool: 'Bash', input: 'ls' }] }), '等待工具审批')
  assert.equal(turnStatusLabel({ phase: 'working', questionRequests: [{ id: 'q', questions: [] }] }), '等待回答')
})

test('long tool summaries are clipped like the Vue progress line', () => {
  const label = turnStatusLabel({ phase: 'working' }, [activity('Bash', 'running', { command: 'x'.repeat(80) })])
  assert.ok(label.startsWith('正在运行 '))
  assert.ok(label.endsWith('…'))
  assert.equal([...label].length, '正在运行 '.length + 41)
})
