import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

assert.deepEqual(process.argv.slice(2), ['--profile', 'acp'])
assert.equal(process.env.DSH_PERMISSION_MODE, 'read-only')
assert.equal(process.env.UNSCOPED_TEST_TOKEN, undefined)
const mode = process.env.DSH_FIXTURE_CASE ?? ''
const log = process.env.DSH_FIXTURE_LOG
if (mode === 'stuck') {
  process.on('SIGTERM', () => {})
  setTimeout(() => process.exit(1), 10_000)
}
const originalThread = 'dsh-fixture-thread'
const replacementThread = 'dsh-fixture-handoff'
let thread = originalThread
const route = JSON.stringify(['fixture', 'fixture-dsh'])
const fastRoute = JSON.stringify(['fixture', 'fixture-fast'])
const otherRoute = JSON.stringify(['other-provider', 'fixture-dsh'])
let effort = 'low'
const options = current => [{ id: 'model', currentValue: current,
  options: [{ options: [{ value: route }, { value: fastRoute }, ...(mode === 'ambiguous' ? [{ value: otherRoute }] : [])] }] },
  ...(current === route ? [{ id: 'reasoning_effort', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] }]
    : current === fastRoute ? [{ id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'medium' }] }] : [])]
const reply = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const update = value => reply({ method: 'session/update', params: { sessionId: thread, update: value } })
let waiting
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(line)
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    reply({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: mode !== 'no-images' } } } })
  } else if (method === 'session/new' || method === 'session/resume') {
    assert.equal(params.cwd, process.cwd())
    assert.deepEqual(params.mcpServers, [])
    if (method === 'session/resume') {
      assert.equal(params.sessionId, originalThread)
    } else if (mode === 'rollover' && existsSync(log) && readFileSync(log, 'utf8').includes('session/resume')) {
      thread = replacementThread
    }
    if (log) appendFileSync(log, JSON.stringify({ method, sessionId: thread }) + '\n')
    reply({ id, result: { ...(method === 'session/new' ? { sessionId: thread } : {}), configOptions: options('initial') } })
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'reasoning_effort') {
      assert.equal(params.value, 'high')
      if (mode !== 'effort-mismatch') effort = params.value
      reply({ id, result: { configOptions: options(route) } })
    } else {
      assert.ok([route, fastRoute].includes(params.value))
      reply({ id, result: { configOptions: options(mode === 'mismatch' ? otherRoute : params.value) } })
    }
  } else if (method === 'session/prompt') {
    assert.notEqual(mode, 'discovery-only')
    assert.equal(params.sessionId, thread)
    const text = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')
    if (/expect high|DSH 首轮|触发换线程|继续完成原始请求/.test(text)) assert.equal(effort, 'high')
    if (mode === 'reject') {
      reply({ id, error: { code: -32000, message: 'model not found secret-fixture' } })
      continue
    }
    if (mode === 'quota' || mode === 'auth') {
      reply({ id, error: { code: mode === 'quota' ? 429 : 403, message: 'secret-fixture' } })
      continue
    }
    if (text.includes('with files')) {
      assert.match(text, /notes.txt/)
      assert.match(text, /attachment evidence/)
      const pdf = /文件附件 "[^"]+\.pdf" 的本机文件（sha256 ([a-f0-9]{64})）：\n("[^\r\n]+")/.exec(text)
      assert.ok(pdf)
      const document = readFileSync(JSON.parse(pdf[2]))
      assert.match(document.toString('utf8'), /^%PDF-/)
      assert.equal(createHash('sha256').update(document).digest('hex'), pdf[1])
      if (mode === 'route-no-images' && params.prompt.some(block => block.type === 'image')) {
        reply({ id, error: { code: -32602, message: 'Invalid params',
          data: { details: 'model "fixture-dsh" does not declare image input' } } })
        continue
      }
      if (mode === 'no-images' || mode === 'route-no-images') {
        assert.equal(params.prompt.length, 1)
        const ref = /图片附件 "image\.png" 的本机文件（sha256 ([a-f0-9]{64})）：\n("[^\r\n]+")/.exec(text)
        assert.ok(ref)
        const bytes = readFileSync(JSON.parse(ref[2]))
        assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
        assert.equal(createHash('sha256').update(bytes).digest('hex'), ref[1])
      } else {
        assert.ok(params.prompt.some(block => block.type === 'image' && block.mimeType === 'image/png'))
      }
    }
    if (mode === 'disconnect' || mode === 'disconnect-pipe') {
      if (mode === 'disconnect-pipe') {
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], {
          windowsHide: true, stdio: ['ignore', process.stdout, 'ignore'],
        }).unref()
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
      process.exit(1)
    }
    if (mode === 'rollover' && thread === originalThread && /触发换线程|继续完成原始请求/.test(text)) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '换线程前的进度' } })
      process.exit(1)
    }
    if (thread === replacementThread) {
      assert.match(text, /触发换线程/)
      assert.match(text, /换线程前的进度/)
    }
    if (mode === 'hold' || mode === 'stuck') {
      waiting = id
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'holding' } })
      continue
    }
    waiting = id
    const approval = mode.startsWith('approval')
    if (approval) update({ sessionUpdate: 'tool_call', toolCallId: 'tool-proof', title: 'write', kind: 'other', rawInput: {
      file_path: mode === 'approval-outside' ? join(process.cwd(), '..', 'outside.txt') : 'inside.txt',
      content: 'synthetic', sandbox_permissions: mode === 'approval-full' ? 'danger-full-access' : 'workspace-write',
    } })
    reply({ id: 'approve-test', method: 'session/request_permission', params: { sessionId: thread,
      ...(approval ? { toolCall: { toolCallId: 'tool-proof' } } : {}),
      options: [{ kind: mode === 'approval-forever' || mode === 'legacy-full' ? 'allow_always' : 'allow_once', optionId: 'allow' },
        { kind: 'reject_once', optionId: 'reject' }] } })
  } else if (id === 'approve-test') {
    if (mode === 'approval-cancel') {
      assert.equal(result.outcome.outcome, 'cancelled')
      continue
    }
    assert.equal(result.outcome.optionId, mode === 'approval' || mode === 'legacy-full' ? 'allow' : 'reject')
    update({ sessionUpdate: 'tool_call', toolCallId: 'activity-one', kind: 'read' })
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'activity-one', status: 'completed' })
    update({ sessionUpdate: 'usage_update', used: 17, size: 100 })
    update({ sessionUpdate: 'usage_update', used: null, size: 100 })
    if (mode === 'rollover') await new Promise(resolve => setTimeout(resolve, 1200))
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH 回复' } })
    reply({ id: waiting, result: { stopReason: 'end_turn' } })
  } else if (method === 'session/cancel') {
    assert.equal(params.sessionId, thread)
    if (mode !== 'stuck' && waiting !== undefined) reply({ id: waiting, result: { stopReason: 'cancelled' } })
  } else if (method === 'session/close') {
    if (mode !== 'stuck') reply({ id, result: {} })
  } else throw new Error('unexpected fixture message')
}
