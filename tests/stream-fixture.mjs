// 流式回合夹具：正文 → 工具 → 正文，用门控文件把每一步分开，
// 让浏览器测试能停在中间状态检查正文是否稳定留在页面上。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
assert.equal(prompt, '验证')

const gate = process.env.STREAM_GATE
assert.ok(gate)
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
const release = async path => {
  const deadline = Date.now() + 20000
  while (!existsSync(path) && Date.now() < deadline) await setTimeout(50)
  assert.ok(existsSync(path), `等待 ${path}`)
}

emit({ type: 'thread.started', thread_id: 'codex-thread' })
emit({ type: 'item.completed', item: { id: 'answer-1', type: 'agent_message', text: '初步回答内容' } })
await release(gate + '.tool')
emit({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', status: 'in_progress' } })
emit({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', status: 'completed', exit_code: 0 } })
await release(gate + '.more')
emit({ type: 'item.completed', item: { id: 'answer-2', type: 'agent_message', text: '继续回答内容' } })
await release(gate)
emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 4 } })
