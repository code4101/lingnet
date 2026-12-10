import assert from 'node:assert/strict'

const args = process.argv.slice(2)
assert.equal(args[args.indexOf('-s') + 1], 'read-only')
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
const planning = prompt.startsWith('你只负责给发件箱排序')
if (planning) {
  const lines = prompt.trim().split('\n')
  const history = JSON.parse(lines[lines.indexOf('最近对话（按时间顺序）') + 1])
  assert.deepEqual(history, [{ role: 'user', text: '准备发件箱' }, { role: 'assistant', text: '准备完成' }])
}
const rows = planning ? JSON.parse(prompt.trim().split('\n').at(-1)) : []
const split = rows.length === 5 && rows[0].id === 'plan-three' ? ['plan-three', 'plan-two'] : []
const answer = planning ? JSON.stringify({
  order: rows.map(row => row.id).filter(id => !split.includes(id)).reverse(), summary: '优先级建议已生成', reasons: { [rows.at(-1).id]: '先准备依赖' },
  ...(split.length && { parallel: [{ ids: split, task: '合并执行任务 3 和任务 2' }] }),
}) : '准备完成'
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
emit({ type: 'thread.started', thread_id: planning ? 'queue-plan-fixture' : 'queue-chat-fixture' })
emit({ type: 'turn.started' })
emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } })
emit({ type: 'turn.completed' })
