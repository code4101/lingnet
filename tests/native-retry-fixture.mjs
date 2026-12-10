import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const log = process.env.RETRY_LOG
const index = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0
const resume = process.argv.indexOf('resume')
const previous = resume < 0 ? null : process.argv[resume + 1]
const thread = previous ?? `native-generation-${index}`
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk.toString()
appendFileSync(log, JSON.stringify({ previous, thread, prompt, at: Date.now() }) + '\n')
const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
emit({ type: 'thread.started', thread_id: thread })
emit({ type: 'turn.started' })
const failures = Number(process.env.RETRY_FAILURES ?? 16)
if (index < failures) {
  if (index === 0) emit({ type: 'item.completed', item: { type: 'agent_message', text: 'partial proof' } })
  emit({ type: 'turn.failed', error: { message: 'stream disconnected' } })
  process.exitCode = 1
} else {
  emit({ type: 'item.completed', item: { type: 'agent_message', text: index === failures ? 'recovered proof' : 'queued proof' } })
  emit({ type: 'turn.completed' })
}
