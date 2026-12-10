import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
appendFileSync(process.env.SANDBOX_TEST_LOG, JSON.stringify(args) + '\n')
for await (const _chunk of process.stdin) {}
for (const event of [{ type: 'thread.started', thread_id: 'isolated-sandbox-thread' }, { type: 'turn.started' },
  { type: 'item.completed', item: { type: 'agent_message', text: '运行权限核验完成' } }, { type: 'turn.completed' }]) {
  process.stdout.write(JSON.stringify(event) + '\n')
}
