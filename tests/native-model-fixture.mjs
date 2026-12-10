import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { serveCatalog } from './codex-catalog-fixture.mjs'

const args = process.argv.slice(2)
if (args[0] === 'app-server') {
  if (process.env.MODEL_TEST_LEGACY_THREAD) {
    const thread = JSON.parse(process.env.MODEL_TEST_LEGACY_THREAD)
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line)
      if (message.method === 'initialize') process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n')
      if (message.method === 'thread/read') process.stdout.write(JSON.stringify({ id: message.id,
        result: { thread: message.params.threadId === thread.id ? thread : null } }) + '\n')
    }
  } else await serveCatalog(args)
  process.exit(0)
}
const model = args[args.indexOf('--model') + 1]
const resumed = args.includes('resume')
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
const supplier = process.env.SUPPLIER_TEST_PROFILE
const sandboxIndex = args.indexOf('-s')
const sandbox = sandboxIndex === -1 ? undefined : args[sandboxIndex + 1]
appendFileSync(process.env.MODEL_TEST_LOG, JSON.stringify({ model, resumed, prompt, cwd: process.cwd(), supplier, sandbox }) + '\n')
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
emit({ type: 'thread.started', thread_id: resumed ? args[args.indexOf('resume') + 1] : 'model-fixture-thread' })
if (prompt.includes('模拟组合限流')) {
  emit({ type: 'turn.failed', error: { message: 'HTTP 429 Too Many Requests' } })
  process.exitCode = 1
} else if (!supplier && prompt.includes('模拟供应额度') && !existsSync(process.env.QUOTA_RECOVERY_FIXTURE ?? '')) {
  if (prompt.includes('运行中安排下一轮')) await new Promise(resolve => setTimeout(resolve, 1600))
  emit({ type: 'turn.failed', error: { message: 'Provider quota exhausted' } })
  process.exitCode = 1
} else if (model !== 'fixture-fast') {
  emit({ type: 'turn.failed', error: { message: `The model '${model}' does not exist` } })
  process.exitCode = 1
} else {
  emit({ type: 'turn.started' })
  emit({ type: 'item.completed', item: { type: 'agent_message', text: '模型更换后完成' } })
  emit({ type: 'turn.completed' })
}
