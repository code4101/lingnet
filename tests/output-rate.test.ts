import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ClaudeTranscriptOutput, TurnOutputRate } from '../server/output-rate.ts'
import { NativeAnswer } from '../server/harness.ts'

test('output rate counts Unicode deltas, calibrates on reported tokens, and expires while waiting', () => {
  let now = 0
  const rate = new TurnOutputRate(() => now)
  rate.append('🧪'.repeat(200))
  now = 4_000
  assert.equal(rate.rate(), 0)
  now = 5_000
  assert.equal(rate.rate(), 10)
  rate.reconcile(100)
  assert.equal(rate.rate(), 20)
  now = 10_000
  rate.append('字'.repeat(200))
  assert.equal(rate.rate(), 20)
  rate.reconcile(200)
  assert.equal(rate.rate(), 20)
  for (; now <= 70_000; now += 2_000) rate.rate()
  assert.equal(rate.rate(), 0)
  rate.reconcile(5)
  now += 5_000
  assert.equal(rate.rate(), 0)
})

test('Claude publishes cumulative main-loop usage and thinking without echoing background-agent output', () => {
  const usage: number[] = []
  const thinking: string[] = []
  const answer = new NativeAnswer({ ai: 'claude-code', prompt: '验收', signal: new AbortController().signal,
    delta() {}, outputThinking: text => thinking.push(text), outputTokens: amount => usage.push(amount) })
  const stream = (event: object, parent?: string) => answer.feed(JSON.stringify({ type: 'stream_event', event, parent_tool_use_id: parent }))
  stream({ type: 'message_start', message: { model: 'claude-fixture' } })
  stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '主线思考' } })
  stream({ type: 'message_delta', usage: { output_tokens: 25 } })
  stream({ type: 'message_delta', usage: { output_tokens: 999 } }, 'task-child')
  stream({ type: 'message_start', message: { model: 'claude-fixture' } })
  stream({ type: 'message_delta', usage: { output_tokens: 13 } })
  assert.deepEqual(usage, [25, 38])
  assert.deepEqual(thinking, ['主线思考'])
})

test('terminal rates include only recent active Claude agents and count each observed usage once', async () => {
  const temp = join(tmpdir(), 'codeyun')
  mkdirSync(temp, { recursive: true })
  const scratch = mkdtempDisposableSync(join(temp, 'lingnet-output-'))
  try {
    const transcript = join(scratch.path, 'thread.jsonl')
    const folder = join(scratch.path, 'thread', 'subagents')
    const agent = join(folder, 'agent-live.jsonl')
    const meta = join(folder, 'agent-live.meta.json')
    mkdirSync(folder, { recursive: true })
    const row = (id: string, output: number, isSidechain = false) => JSON.stringify({ type: 'assistant', isSidechain,
      message: { id, usage: { output_tokens: output } } })
    writeFileSync(transcript, row('historical', 5000) + '\n')
    writeFileSync(agent, '')
    writeFileSync(meta, '{"finished":false}')
    let now = Date.now()
    const rates = new ClaudeTranscriptOutput(() => now)
    assert.deepEqual(await rates.session(transcript), { agents: 2, outputRate: 0 })
    appendFileSync(transcript, [row('a', 40), row('a', 70), row('a', 70), row('side', 800, true)].join('\n') + '\n')
    appendFileSync(agent, row('b', 30))
    now += 5_000
    assert.deepEqual(await rates.session(transcript), { agents: 2, outputRate: 7 })
    appendFileSync(agent, '\n' + row('b', 30) + '\n')
    assert.deepEqual(await rates.session(transcript), { agents: 2, outputRate: 10 })
    writeFileSync(meta, '{"finished":true}')
    assert.deepEqual(await rates.session(transcript), { agents: 1, outputRate: 14 })
  } finally { scratch.remove() }
})
