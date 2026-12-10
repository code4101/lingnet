import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
assert.equal(prompt, '验证')
assert.equal(process.env.UNSCOPED_TEST_TOKEN, undefined)
assert.equal(process.env.SCOPED_TEST_TOKEN, 'scoped')
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
const replyFiles = process.env.REPLY_FILES
if (process.argv.includes('exec') && replyFiles) {
  const { gate, text } = JSON.parse(replyFiles)
  const release = async path => {
    const deadline = Date.now() + 20000
    while (!existsSync(path) && Date.now() < deadline) await setTimeout(50)
    assert.ok(existsSync(path))
  }
  emit({ type: 'thread.started', thread_id: 'codex-thread' })
  emit({ type: 'item.completed', item: { id: 'reply-files', type: 'agent_message', text } })
  await release(gate + '.append')
  emit({ type: 'item.completed', item: { id: 'after-files', type: 'agent_message', text: '\n\n流式追加完成' } })
  await release(gate)
  emit({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 90, output_tokens: 8 } })
} else if (process.argv.includes('exec')) {
  const gate = process.env.ACTIVITY_GATE
  if (!gate) assert.ok(process.argv.includes('resume'))
  emit({ type: 'thread.started', thread_id: 'codex-thread' })
  if (gate) {
    // 先输出一大段思考再等测试放行，便于验证进行中的思考窗口高度。
    emit({ type: 'item.completed', item: { type: 'reasoning', text: '核对样本。'.repeat(280) } })
    const deadline = Date.now() + 12000
    while (!existsSync(gate + '.start') && Date.now() < deadline) await setTimeout(50)
    assert.ok(existsSync(gate + '.start'))
  }
  emit({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', status: 'in_progress' } })
  if (gate) {
    const agent = { type: 'collab_tool_call', status: 'completed', sender_thread_id: 'codex-thread', receiver_thread_ids: ['child-proof'] }
    emit({ type: 'item.completed', item: { ...agent, id: 'item_2', tool: 'spawn_agent', prompt: '核对样本', agents_states: {
      'child-proof': { status: 'running' },
    } } })
    const deadline = Date.now() + 12000
    while (!existsSync(gate) && Date.now() < deadline) await setTimeout(50)
    assert.ok(existsSync(gate))
    emit({ type: 'item.completed', item: { ...agent, id: 'item_3', tool: 'wait', agents_states: {
      'child-proof': { status: 'completed', message: '样本核对完成' },
    } } })
  }
  emit({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', status: 'failed', exit_code: 1 } })
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'session resumed' } })
  emit({ type: 'error', message: 'Temporary connection warning' })
  emit({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 90, output_tokens: 8 } })
} else {
  assert.ok(process.argv.includes('--resume'))
  emit({ type: 'system', subtype: 'init', session_id: 'claude-thread', model: 'claude-fixture' })
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'tool-1', input: { path: 'private.txt' } }] } })
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: false }] } })
  emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'session ' } } })
  emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'resumed' } } })
  emit({ type: 'result', session_id: 'claude-thread', subtype: 'success', is_error: false, result: 'session resumed', total_cost_usd: 0.3,
    usage: { input_tokens: 30, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 7 } })
}
