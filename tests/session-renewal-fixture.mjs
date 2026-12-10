import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const threadId = randomUUID()
const turnId = randomUUID()
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
const lines = createInterface({ input: process.stdin })
function check(input) {
  if (!/^换新：/m.test(input)) return '原任务进展'
  assert.match(input, /会话交接\.md/)
  assert.match(input, /首条上下文/)
  assert.match(input, /原任务进展/)
  return input.includes('失败验收') ? undefined : '已读取新会话的交接记录'
}

if (process.argv[2] === 'app-server') {
  for await (const line of lines) {
    const { method, id, params } = JSON.parse(line)
    if (method === 'initialize') emit({ id, result: {} })
    if (method === 'thread/start') emit({ id, result: {
      thread: { id: threadId }, model: 'gpt-5.4', approvalPolicy: 'never', sandbox: { type: 'readOnly' },
    } })
    if (method === 'turn/start') {
      assert.equal(params.threadId, threadId)
      if (process.env.CODEX_QUEUE_TEST_LOG) {
        appendFileSync(process.env.CODEX_QUEUE_TEST_LOG, JSON.stringify({ cwd: params.cwd ?? process.cwd() }) + '\n')
      }
      const answer = check(params.input[0].text)
      if (!answer) {
        emit({ id, error: { code: -32000, message: 'invalid api key' } })
        continue
      }
      emit({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
      emit({ method: 'item/completed', params: { threadId, turnId, item: { id: 'answer', type: 'agentMessage', text: answer } } })
      emit({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } })
    }
  }
} else {
  let stdin = ''
  for await (const line of lines) stdin += line + '\n'
  const input = process.argv.includes('stream-json') && stdin.startsWith('{')
    ? JSON.parse(stdin.trim()).message.content.map(item => item.text ?? '').join('\n')
    : stdin.trim()
  const answer = check(input)
  if (!answer) {
    process.stderr.write('invalid api key\n')
    process.exitCode = 1
  } else {
    emit({ type: 'system', subtype: 'init', session_id: threadId, model: 'sonnet' })
    emit({ type: 'result', subtype: 'success', session_id: threadId, result: answer })
  }
}
