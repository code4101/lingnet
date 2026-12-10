import { formatStamp, visibleSessionRows } from '../src/session-display.ts'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import test from 'node:test'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { counts, keyOf, sessionRows, type Session } from '../src/domain.ts'
import { readRoute } from '../src/router.ts'
import { Repository, ServiceError } from '../server/repository.ts'
import { ClaudeApiError, NativeAnswer, NativeRunner } from '../server/harness.ts'
import { catalogContextWindow } from '../server/request-usage.ts'
import { fileURLToPath } from 'node:url'
import { AgentLedger, claudeAgentEvidence, mergeAgentEvidence, type AgentActivity } from '../src/agents.ts'
import { sessionContextEvidence } from '../src/context-evidence.ts'
import { LegacyActivity } from '../server/legacy-activity.ts'
import { LegacyReader } from '../server/legacy-reader.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

const root = { ai: 'codex', id: 'workbench' } as const
const draft = { ai: 'codex', id: 'child', folder: 'product', parent: root } as const

test('count rules and navigation addresses match the session contract', () => {
  assert.deepEqual([[0, 0], [1, 0], [0, 2], [1, 2]].map(([x, y]) => counts(x, y)), ['', '1/0', '2', '1/2'])
  assert.deepEqual(readRoute('#sessions/codex/workbench'), { session: root })
  assert.deepEqual(readRoute('#sessions/codex/%'), {})
})

test('message stamps show only the clock on the current day and add the date for earlier days', () => {
  const now = Date.now()
  const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  assert.equal(formatStamp(now), clock(now))
  const yesterday = now - 24 * 60 * 60 * 1000
  assert.equal(formatStamp(yesterday), `${new Date(yesterday).toLocaleDateString([], {
    month: '2-digit', day: '2-digit',
  })} ${clock(yesterday)}`)
})

test('tree keeps harness identities distinct, respects folding, and exposes broken old data', () => {
  const item = (id: string, ai: Session['ai'], parent: Session['parent']): Session => ({
    id, ai, parent, folder: 'p', name: id, updatedAt: 0, status: 'idle', archived: false, memoCount: 0, queueCount: 0,
  })
  const first = item('same', 'codex', null)
  const second = item('same', 'claude-code', first)
  const broken = item('cyclic', 'codex', { ai: 'codex', id: 'cyclic' })
  assert.deepEqual(sessionRows([second, first, broken], new Set()).map(row => [keyOf(row.session), row.depth]),
    [['codex/same', 0], ['claude-code/same', 1], ['codex/cyclic', 0]])
  assert.deepEqual(sessionRows([second, first], new Set([keyOf(first)])).map(row => row.session), [first])
})

test('child goes into the parent group, and a lost receipt cannot create another queue entry', () => {
  const repo = new Repository(':memory:', true)
  try {
    const first = repo.submit('request-1', { draft }, '子会话', [])
    assert.deepEqual(first.parent, root)
    assert.equal(first.folder, 'product')
    assert.equal(repo.submit('request-1', { draft }, '子会话', []).id, first.id)
    assert.throws(() => repo.submit('request-1', { draft }, '不同的消息', []), (e: unknown) => e instanceof ServiceError && e.status === 409)
    assert.equal(repo.conversation(first).queue.length, 1)
    repo.archive(root)
    assert.equal(repo.conversation(first).session.parent, null)
    assert.throws(() => repo.submit('request-2', { draft: { ...draft, id: 'another' } }, '不能加入归档父会话', []), ServiceError)
  } finally { repo.close() }
})

test('one active run per session, blocked failure, and one echo after retry', () => {
  const repo = new Repository(':memory:', true)
  try {
    repo.submit('one', { session: root }, '第一条', [])
    repo.submit('two', { session: root }, '第二条', [])
    assert.equal(repo.claim()?.item.id, 'one')
    assert.equal(repo.claim(), undefined)
    repo.settle(root, 'one', { error: '临时失败', uncertain: false })
    assert.equal(repo.claim(), undefined)
    repo.retry(root, 'one')
    assert.equal(repo.claim()?.item.id, 'one')
    repo.settle(root, 'one', { text: '完成第一条', model: 'Demo' })
    assert.equal(repo.claim()?.item.id, 'two')
    assert.equal(repo.conversation(root).messages.filter(row => row.id === 'one').length, 1)
  } finally { repo.close() }
})

test('a file-only draft keeps its attachment title when a question preference is attached', () => {
  const repo = new Repository(':memory:', true)
  try {
    const text = '【本条偏好】\n模式：分析探讨。'
    const session = repo.submit('styled-file', { draft }, text, [
      { name: '验收原件.txt', type: 'text/plain', bytes: Buffer.from('source') },
    ])
    assert.equal(session.name, '验收原件.txt')
    assert.equal(repo.conversation(session).queue[0]?.text, text)
  } finally { repo.close() }
})

test('restart preserves attachments and leaves unconfirmed delivery for review', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lingnet-restart-'))
  const usage = { input: 150, cachedInput: 0, cacheWriteInput: 20, output: 10 }
  let repo = new Repository(join(dir, 'data.sqlite'), true)
  try {
    repo.submit('finished', { session: root }, '已完成', [])
    repo.claim()
    repo.settle(root, 'finished', { text: '完成', model: 'Codex', nativeId: 'finished-thread', usage, reportedUsage: usage })
    const dshFolder = repo.createFolder('DSH 用量', 'dsh')
    const dshTarget = repo.submit('dsh-finished', { draft: { id: 'dsh-context', ai: 'dsh', folder: dshFolder.id, parent: null } }, '上下文记录', [])
    const dshUsage = { context: { used: 17, size: 100 } }
    repo.claim()
    repo.settle(dshTarget, 'dsh-finished', { text: '完成', model: 'DSH', nativeId: 'dsh-thread', usage: dshUsage })
    repo.submit('inflight', { session: root }, '原件', [{ name: 'file.txt', type: 'text/plain', bytes: new Uint8Array([1, 2, 3]) }])
    repo.claim()
    repo.recordActivity(root, 'inflight', [{ id: 'item_0', name: '命令执行', status: 'running' }])
    repo.recordAgents(root, 'inflight', [{ id: 'child-proof', status: 'running', task: '核对样本', label: '审阅', model: 'fixture-model' }])
    repo.recordAgents(root, 'inflight', [{ id: 'child-proof', status: 'running' }])
    assert.equal(repo.conversation(root).messages.at(-1)?.activity?.[0]?.status, 'running')
    assert.equal(repo.conversation(root).agents?.[0]?.status, 'running')
    repo.close()
    repo = new Repository(join(dir, 'data.sqlite'))
    const view = repo.conversation(root)
    assert.deepEqual(view.messages.at(-2)?.usage, usage)
    assert.deepEqual(repo.conversation(dshTarget).messages.at(-1)?.usage, dshUsage)
    assert.deepEqual(repo.nativeThread(root), { nativeId: 'finished-thread', priorUsage: undefined })
    const row = view.queue[0]
    assert.equal(row.state, 'uncertain')
    assert.deepEqual(view.messages.at(-1)?.activity, [{ id: 'item_0', name: '命令执行', status: 'unknown' }])
    assert.equal(view.agents?.[0]?.status, 'unknown')
    assert.equal(view.agents?.[0]?.label, '审阅')
    assert.equal(view.agents?.[0]?.model, 'fixture-model')
    assert.deepEqual([...repo.attachment(row.attachments![0].id)!.bytes], [1, 2, 3])
    assert.equal(repo.claim(), undefined)
    assert.throws(() => repo.retry(root, 'inflight'), ServiceError)
  } finally {
    repo.close()
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name))
    rmdirSync(dir)
  }
})

test('both native adapters preserve continuation IDs and streamed output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lingnet-native-'))
  const fixture = fileURLToPath(new URL('./native-fixture.mjs', import.meta.url))
  process.env.UNSCOPED_TEST_TOKEN = 'outside'
  const runner = new NativeRunner(dir, {
    LINGNET_WORKDIR: dir, LINGNET_CODEX_MODEL: 'codex-fixture',
    LINGNET_CODEX_ENV_SCOPED_TEST_TOKEN: 'scoped', LINGNET_CLAUDE_ENV_SCOPED_TEST_TOKEN: 'scoped',
    LINGNET_CODEX_EXECUTABLE: fixture, LINGNET_CODEX_HOME: dir,
    LINGNET_CLAUDE_EXECUTABLE: fixture, LINGNET_CLAUDE_HOME: dir,
  })
  try {
    for (const [ai, expected] of [['codex', 'codex-thread'], ['claude-code', 'claude-thread']] as const) {
      const chunks: string[] = []
      const states: string[] = []
      const result = await runner.run({ ai, prompt: '验证', nativeId: expected, priorUsage: { input: 10, cachedInput: 0, output: 3 },
        signal: new AbortController().signal, delta: text => chunks.push(text), activity: rows => states.push(rows[0]!.status) })
      assert.deepEqual(states, ['running', ai === 'codex' ? 'failed' : 'completed'])
      assert.equal(result.nativeId, expected)
      assert.equal(result.text, 'session resumed')
      assert.equal(chunks.join(''), result.text)
      assert.equal(result.usage?.input, ai === 'codex' ? 110 : 100)
      assert.equal(result.usage?.cachedInput, ai === 'codex' ? 90 : 60)
      assert.equal(result.usage?.cacheWriteInput, ai === 'codex' ? undefined : 10)
      assert.equal(result.usage?.usd, undefined)
      assert.equal(result.model, ai === 'codex' ? 'codex-fixture' : 'claude-fixture')
    }
  } finally { delete process.env.UNSCOPED_TEST_TOKEN; rmdirSync(dir) }
})

test('native transport cannot pass a partial response off as a completed turn', () => {
  const answer = new NativeAnswer({ ai: 'codex', prompt: '', signal: new AbortController().signal, delta() {} })
  answer.feed(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } }))
  assert.throws(() => answer.finish(), /未返回完成/)
})

test('Claude removes an unsupported suggestion flag before delivering the prompt', async () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-claude-suggestion-'))
  const executable = join(scratch.path, 'cli.mjs')
  const calls = join(scratch.path, 'calls')
  writeFileSync(executable, `
import { appendFileSync } from 'node:fs'
const suggestions = process.argv.includes('--prompt-suggestions')
appendFileSync(process.env.CALLS, (suggestions ? 'probe' : 'run') + '\\n')
if (suggestions) {
  console.error("error: unknown option '--prompt-suggestions'")
  process.exit(1)
}
for await (const chunk of process.stdin) {}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-fallback-thread' }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: '答复正常' }))
`)
  const runner = new NativeRunner(scratch.path, { LINGNET_WORKDIR: scratch.path, LINGNET_CLAUDE_EXECUTABLE: executable,
    LINGNET_CLAUDE_HOME: scratch.path, LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_ENV_CALLS: calls })
  const input = { ai: 'claude-code' as const, prompt: '验收', promptSuggestions: true, signal: AbortSignal.timeout(5000), delta() {} }
  assert.equal((await runner.run(input)).text, '答复正常')
  assert.equal((await runner.run(input)).promptSuggestion, undefined)
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['probe', 'run', 'run'])
})

test('native transport settles a verified answer when the CLI ignores termination and leaves an inherited pipe', { timeout: 10_000 }, async t => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-native-final-exit-'))
  const executable = join(scratch.path, 'linger.mjs')
  writeFileSync(executable, `
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
for await (const chunk of process.stdin) { /* Consume the submitted request. */ }
// A child can inherit stdout and keep it open after the owned CLI exits.
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6500)'], {
  cwd: tmpdir(), windowsHide: true, stdio: ['ignore', process.stdout, 'ignore'],
}).unref()
for (const event of [
  { type: 'thread.started', thread_id: 'final-thread' },
  { type: 'item.completed', item: { type: 'agent_message', text: '已确认答复' } },
  { type: 'turn.completed' },
]) console.log(JSON.stringify(event))
setTimeout(() => {}, 7500)
`)
  const signals: Array<NodeJS.Signals | number | undefined> = []
  const kill = ChildProcess.prototype.kill
  t.mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal?: NodeJS.Signals | number) {
    if (this.spawnargs.includes(executable)) {
      signals.push(signal ?? 'SIGTERM')
      // Simulate a trapped SIGTERM on Windows too, where Node directly terminates the process.
      if (signal === undefined || signal === 'SIGTERM') return true
    }
    return kill.call(this, signal)
  })
  const runner = new NativeRunner(scratch.path, { LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_EXECUTABLE: executable,
    LINGNET_CODEX_HOME: scratch.path, LINGNET_CODEX_MODEL: 'fixture', LINGNET_CODEX_DISCOVER: '0' })
  const deadline = AbortSignal.timeout(8000)
  const result = await runner.run({ ai: 'codex', prompt: '隔离请求', signal: deadline, delta() {} })
  assert.equal(deadline.aborted, false)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(result.text, '已确认答复')
  assert.equal(result.nativeId, 'final-thread')
})

test('native completion rejects a different continuation and keeps Claude estimates on the initial reply', () => {
  const input = { ai: 'claude-code' as const, prompt: '', signal: new AbortController().signal, delta() {} }
  const result = { type: 'result', subtype: 'success', is_error: false, session_id: 'claude-thread', result: 'done',
    total_cost_usd: 0.001, usage: { input_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 20, output_tokens: 5 } }
  const initial = new NativeAnswer(input)
  initial.feed(JSON.stringify(result))
  assert.equal(initial.finish().usage?.usd, 0.001)
  assert.equal(initial.finish().usage?.cachedInput, 0)
  const resumed = new NativeAnswer({ ...input, nativeId: 'different-thread' })
  resumed.feed(JSON.stringify(result))
  assert.throws(() => resumed.finish(), /续接目标不一致/)
})

test('Claude uses the provider catalog window for custom gateway models', () => {
  const home = mkdtempSync(join(tmpdir(), 'lingnet-context-'))
  const previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = home
  try {
    mkdirSync(join(home, 'opencode'), { recursive: true })
    writeFileSync(join(home, 'opencode', 'models.json'), JSON.stringify({
      'opencode-go': { models: { 'deepseek-v4.1-flash': { limit: { context: 1_000_000 } } } },
      deepseek: { models: { 'deepseek-v4.1-flash': { limit: { context: 1_048_576 } } } },
    }))
    assert.equal(catalogContextWindow('deepseek-v4.1-flash', 'opencode-go'), 1_000_000)
    // 同一型号在不同供应容量不同，没有供应上下文时不替用户猜。
    assert.equal(catalogContextWindow('deepseek-v4.1-flash'), undefined)
    const reports: { used: number; size?: number }[] = []
    const answer = new NativeAnswer({ ai: 'claude-code', prompt: '', signal: new AbortController().signal,
      delta() {}, contextUsage: usage => reports.push(usage!) }, 'deepseek-v4.1-flash', 'opencode-go')
    answer.feed(JSON.stringify({ type: 'stream_event', event: { type: 'message_start',
      message: { model: 'deepseek-v4.1-flash', usage: { input_tokens: 400, cache_read_input_tokens: 70 } } } }))
    // 流式阶段 CLI 还没报告容量，也要按供应目录显示已知窗口。
    assert.deepEqual(reports.at(-1), { used: 470, size: 1_000_000 })
    answer.feed(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-thread',
      result: 'done', usage: { output_tokens: 5 },
      // CLI 对不认识的型号会给一个默认容量；供应的目录声明了真实窗口时不能被它盖掉。
      modelUsage: { 'deepseek-v4.1-flash': { contextWindow: 200_000 } } }))
    assert.deepEqual(reports.at(-1), { used: 470, size: 1_000_000 })
  } finally {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previous
    rmdirSync(home, { recursive: true })
  }
})

test('Claude recognises a main-thread API error without treating a side error as a stopped turn', () => {
  const input = { ai: 'claude-code' as const, prompt: 'test', signal: new AbortController().signal, delta() {} }
  const answer = new NativeAnswer(input)
  answer.feed(JSON.stringify({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: 'tool' }))
  assert.throws(() => answer.finish(), (error: unknown) => error instanceof Error && !(error instanceof ClaudeApiError))
  answer.feed(JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [] } }))
  assert.equal(answer.processedInput(), false)
  assert.throws(() => answer.finish(), ClaudeApiError)
  answer.feed(JSON.stringify({ type: 'assistant', message: { content: [] } }))
  assert.throws(() => answer.finish(), (error: unknown) => error instanceof Error && !(error instanceof ClaudeApiError))
})

test('native Claude correlates background agent lifecycle receipts and excludes unrelated jobs', () => {
  const updates: AgentActivity[][] = []
  const answer = new NativeAnswer({ ai: 'claude-code', prompt: '', signal: new AbortController().signal, delta() {},
    agents: rows => updates.push(rows) })
  const feed = (event: object) => answer.feed(JSON.stringify(event))
  const system = (subtype: string, fields: object) => feed({ type: 'system', subtype, session_id: 'claude-main', ...fields })
  system('init', {})
  system('task_started', { task_id: 'shell-task', task_type: 'local_bash', tool_use_id: 'shell-tool' })
  system('task_notification', { task_id: 'shell-task', status: 'completed' })
  feed({ type: 'assistant', parent_tool_use_id: 'nested', message: { content: [
    { type: 'tool_use', id: 'nested-agent', name: 'Agent', input: { description: '嵌套任务', prompt: '不可归到主会话' } },
  ] } })
  assert.equal(updates.length, 0)
  feed({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'agent-tool', name: 'Agent', input: { description: '做核对', prompt: '检查已读内容', model: 'haiku', run_in_background: true } },
  ] } })
  system('task_started', { task_id: 'agent-task', task_type: 'local_agent', tool_use_id: 'agent-tool' })
  feed({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'agent-tool', content: [{ type: 'text', text: '<status>async_launched</status>' }] },
  ] } })
  system('task_notification', { session_id: 'unrelated', task_id: 'agent-task', status: 'failed' })
  assert.equal(updates.at(-1)?.[0]?.status, 'running')
  system('task_updated', { task_id: 'agent-task', patch: { status: 'completed' }, summary: '已核对' })
  assert.deepEqual(updates.at(-1), [{ id: 'agent-tool', label: '做核对', task: '检查已读内容', model: 'haiku',
    status: 'completed', summary: '已核对' }])
})

test('native context references keep their observed status after other tool activity scrolls away', () => {
  const repo = new Repository(':memory:', true)
  const id = 'tool-context-proof'
  try {
    repo.submit(id, { session: root }, '正文提到 ONLY-MENTION/AGENTS.md', [])
    repo.claim()
    const capture = (ai: 'claude-code' | 'codex') => new NativeAnswer({ ai, prompt: '', signal: new AbortController().signal,
      delta() {}, activity: rows => repo.recordActivity(root, id, rows) })
    const claude = capture('claude-code')
    const claudeFeed = (event: object) => claude.feed(JSON.stringify(event))
    const tool = (id: string, name: string, input: object, type = 'tool_use') => ({ type, id, name, input })
    claudeFeed({ type: 'stream_event', event: { type: 'content_block_start', content_block: tool('read-instructions', 'Read', {}) } })
    claudeFeed({ type: 'assistant', message: { content: [
      tool('read-instructions', 'Read', { file_path: 'C:/试验📄/AGENTS.md', unrelated: 'not a reference' }),
      tool('folder-scan', 'Glob', { file_path: 'C:/SCAN/AGENTS.md' }),
    ] } })
    assert.deepEqual(sessionContextEvidence(repo.conversation(root).messages), [
      { kind: 'instruction', label: 'C:/试验📄/AGENTS.md', tool: 'Read', status: 'running' },
    ])
    claudeFeed({ type: 'assistant', message: { content: Array.from({ length: 30 }, (_, index) => tool('other-' + index, 'Bash', {})) } })
    claudeFeed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-instructions' }] } })
    claudeFeed({ type: 'result', session_id: 'context-thread', permission_denials: [
      { tool_name: 'Skill', tool_use_id: 'blocked-skill', tool_input: { skill: 'skill-proof', ignored: 'not a reference' } },
    ] })
    const conversation = repo.conversation(root)
    assert.deepEqual(sessionContextEvidence(conversation.messages), [
      { kind: 'instruction', label: 'C:/试验📄/AGENTS.md', tool: 'Read', status: 'completed' },
      { kind: 'skill', label: 'skill-proof', tool: 'Skill', status: 'denied' },
    ])
    assert.ok(JSON.stringify(conversation).includes('not a reference'), 'tool parameters stay visible like LingNet1')

    const codex = capture('codex')
    codex.feed(JSON.stringify({ type: 'item.started', item: { id: 'mcp-read', type: 'mcp_tool_call', server: 'filesystem',
      tool: 'read_text_file', arguments: { path: '/demo/SKILL.md', ignored: 'not a reference' } } }))
    codex.feed(JSON.stringify({ type: 'item.completed', item: { id: 'mcp-read', type: 'mcp_tool_call',
      result: { isError: true } } }))
    assert.deepEqual(sessionContextEvidence(repo.conversation(root).messages), [
      { kind: 'skill', label: '/demo/SKILL.md', tool: 'mcp__filesystem__read_text_file', status: 'failed' },
    ])
  } finally { repo.close() }
})

test('Claude context uses the last main request and its own model capacity', () => {
  const reports: unknown[] = []
  const answer = new NativeAnswer({ ai: 'claude-code', prompt: '', signal: new AbortController().signal, delta() {},
    contextUsage: usage => reports.push(usage) })
  const stream = (event: object, parent_tool_use_id?: string) =>
    answer.feed(JSON.stringify({ type: 'stream_event', event, parent_tool_use_id }))
  stream({ type: 'message_start', message: { model: 'claude-opus', usage: { input_tokens: 12 } } })
  stream({ type: 'message_start', message: { model: 'claude-sonnet', usage: {
    input_tokens: 22, cache_read_input_tokens: 100, cache_creation_input_tokens: 4 } } })
  stream({ type: 'message_start', message: { model: 'claude-haiku', usage: { input_tokens: 1234 } } }, 'subagent')
  stream({ type: 'message_delta', usage: { output_tokens: 7 } })
  answer.feed(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-context', result: '完成',
    usage: { input_tokens: 250, output_tokens: 31 }, modelUsage: {
      'claude-opus': { contextWindow: 20000 }, 'claude-sonnet': { contextWindow: 10000 } } }))
  assert.deepEqual(reports, [{ used: 12 }, { used: 126 }, { used: 133 }, { used: 133, size: 10000 }])
  assert.deepEqual(answer.finish().usage?.context, { used: 133, size: 10000 })
  assert.equal(answer.finish().usage?.input, 250)
})

test('history keeps complete turns and excludes messages already on the next page', () => {
  const repo = new Repository(':memory:', true)
  try {
    for (let i = 0; i < 32; i++) {
      const id = `history-${i}`
      repo.submit(id, { session: root }, `问题 ${i}`, [])
      assert.equal(repo.claim()?.item.id, id)
      repo.settle(root, id, { text: `回复 ${i}`, model: 'Demo' })
    }
    const latest = repo.conversation(root)
    assert.equal(latest.messages.length, 50)
    assert.equal(latest.messages[0]?.role, 'user')
    assert.ok(latest.nextBefore)
    const earlier = repo.history(root, latest.nextBefore)
    assert.equal(earlier.nextBefore, null)
    assert.equal(earlier.messages.at(-1)?.text, '回复 6')
    assert.equal(latest.messages[0]?.text, '问题 7')
    assert.equal(new Set([...earlier.messages, ...latest.messages].map(item => item.id)).size, earlier.messages.length + latest.messages.length)
    const original = earlier.messages[0]!
    const source = { role: original.role, createdAt: original.createdAt }
    assert.equal(latest.messages.some(message => message.id === original.id), false)
    assert.deepEqual(repo.saveExcerpt(root, original.id, '修改后的摘录').source, source)
    assert.deepEqual(repo.conversation(root).excerpts[0]?.source, source)
  } finally { repo.close() }
})

test('Claude Agent tool evidence ignores shell jobs and does not claim async completion', () => {
  const ledger = new AgentLedger()
  ledger.ingest({ kind: 'tool', id: 'shell', name: 'Bash', input: { prompt: 'shell' } }, true)
  ledger.ingest({ kind: 'subagent', agent_id: 'shell', status: 'running', requires_agent_tool: true }, true)
  ledger.ingest({ kind: 'tool', id: 'agent', name: 'Agent', input: { prompt: '整理索引', run_in_background: true } }, true)
  ledger.ingest({ kind: 'tool_result', tool_use_id: 'agent', content: '<status>async_launched</status>' }, true)
  assert.deepEqual(ledger.read(true).map(row => [row.id, row.status]), [['agent', 'running']])
  assert.equal(ledger.read(false)[0]?.status, 'unknown')
  ledger.ingest({ kind: 'subagent', agent_id: 'agent', status: 'completed', summary: '完成' }, true)
  assert.equal(ledger.read(false)[0]?.status, 'completed')
})

test('persisted Claude tool evidence restores migrated agent metadata without inventing statuses', () => {
  const input = (fields: object) => {
    const text = JSON.stringify(fields)
    return { text, length: Array.from(text).length }
  }
  const rows = claudeAgentEvidence([{ id: 'history-prompt', role: 'user', text: '审阅', createdAt: 1, activity: [
    { id: 'bash', name: 'Bash', input: input({ prompt: '假子代理' }), status: 'completed' },
    { id: '["old-source","old-agent"]', name: 'Task', status: 'failed',
      input: input({ description: '资料核对', prompt: '读取报告📄', model: 'old-model' }), output: { text: '读取失败', length: 4 } },
    { id: 'background', name: 'Agent', status: 'completed', input: input({ prompt: '后续核对', run_in_background: true }) },
    { id: 'truncated', name: 'Agent', status: 'completed', input: { text: '{"prompt":"片段"}', length: 250 } },
  ] }])
  assert.deepEqual(rows.map(({ id, status }) => [id, status]), [['background', 'unknown'], ['old-agent', 'failed']])
  const merged = mergeAgentEvidence([{ id: 'old-agent', status: 'completed', label: '后续重试' }], rows)
  assert.deepEqual(merged[0], { id: 'old-agent', status: 'completed', label: '后续重试', task: '读取报告📄',
    model: 'old-model', summary: undefined })
  assert.equal(merged[1]?.id, 'background')
})

test('old run stream reconciles partial replies with completed blocks and tracks Codex agent status', () => {
  const activity = new LegacyActivity('run')
  activity.ingest({ type: 'delta', kind: 'thinking', text: '隐藏过程' }, false)
  activity.ingest({ type: 'delta', kind: 'text', text: '第一段' }, false)
  activity.ingest({ type: 'items', items: [{ kind: 'text', text: '第一段' },
    { kind: 'subagent', agent_id: 'a', label: '核对', status: 'running' }] }, false)
  activity.ingest({ type: 'delta', kind: 'text', text: '第二段' }, false)
  activity.ingest({ type: 'items', items: [{ kind: 'text', text: '第二段' },
    { kind: 'subagent', agent_id: 'a', status: 'completed' }] }, false)
  assert.equal(activity.turn.text, '第一段\n\n第二段')
  assert.equal(activity.agents.read(false)[0]?.label, '核对')
  assert.equal(activity.agents.read(false)[0]?.status, 'completed')
})


test('legacy user files resolve through the session item and only the upload endpoint', async () => {
  const target = { ai: 'codex', id: 'work' } as const
  const file = { kind: 'user', mid: 'example', text: '请核对\n\n附件（已保存在本机）：\n- C:\\upload\\example.csv（会议，纪要.csv，4 字节）' }
  const requests: string[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '', 'http://127.0.0.1')
    requests.push(path.pathname)
    if (path.pathname.endsWith('/chat/uploads/file')) {
      assert.equal(path.searchParams.get('path'), 'C:\\upload\\example.csv')
      res.writeHead(200).end('x,y\n')
      return
    }
    let data: unknown = []
    if (path.pathname.endsWith('/sessions')) data = { web: [{ ...target, name: 'work', status: 'idle', updated_at: 0 }], auto: [], terminal: [] }
    if (path.pathname.endsWith('/messages')) data = { items: [file], start: 1000000010 }
    if (path.pathname.endsWith('/items/1000000010')) data = file
    if (path.pathname.endsWith('/items/1000000011')) data = { ...file, kind: 'text' }
    if (path.pathname.includes('/outbox/')) data = { items: [] }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const reader = new LegacyReader(`http://127.0.0.1:${address.port}`, '')
  try {
    const view = await reader.conversation(target)
    assert.equal(view.messages[0]?.text, '请核对')
    assert.deepEqual(view.messages[0]?.legacyFiles, [{ name: '会议，纪要.csv', url: '/api/sessions/codex/work/files/1000000010/0' }])
    const attachment = await reader.historicalFile(target, 1000000010, 0)
    assert.equal(await new Response(attachment.stream).text(), 'x,y\n')
    await assert.rejects(() => reader.historicalFile(target, 1000000010, 1), /没有这个附件/)
    await assert.rejects(() => reader.historicalFile(target, 1000000011, 0), /没有这个附件/)
    assert.equal(requests.filter(path => path.endsWith('/chat/uploads/file')).length, 1)
  } finally {
    reader.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('legacy archive keeps the raw pagination offset and resolves exact session IDs beyond the first page', async () => {
  const item = (id: string, ai = 'codex') => ({ ai, id, name: id, updated_at: 150, status: 'closed' })
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '', 'http://127.0.0.1')
    const query = path.searchParams
    let data: unknown
    if (path.pathname.endsWith('/sessions')) data = { web: [], auto: [], terminal: [] }
    else if (path.pathname.endsWith('/sessions/history')) {
      data = query.get('q') === '项目 & files' && query.get('ai') === 'claude-code,codex'
        ? { items: [{ ...item('filtered', 'claude-code'), cwd: 'C:/项目 & files' }], has_more: false }
        : query.has('q') ? { items: [item('deep-neighbor'), item('deep')], has_more: false }
        : query.get('offset') === '2' ? { items: [item('deep')], has_more: false }
        : { items: [item('old'), item('unsupported', 'different-cli')], has_more: true }
    } else if (path.pathname.endsWith('/messages')) data = { items: [], start: 0 }
    else if (path.pathname.endsWith('/outbox/codex/deep')) data = { items: [] }
    else data = []
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const reader = new LegacyReader(`http://127.0.0.1:${address.port}`, '')
  try {
    const overview = await reader.overview()
    assert.deepEqual(overview.sessions.map(session => session.id), ['old'])
    assert.equal(overview.nextArchiveOffset, 2)
    const catalog = await reader.archivePage(2)
    assert.deepEqual(catalog.sessions.map(session => session.id), ['deep'])
    assert.equal(catalog.nextOffset, null)
    const filtered = await reader.archivePage(0, { q: ' 项目 & files ', ais: ['claude-code', 'codex'] })
    assert.deepEqual(filtered.sessions.map(session => [session.id, session.cwd, session.ai]), [['filtered', 'C:/项目 & files', 'claude-code']])
    const view = await reader.conversation({ ai: 'codex', id: 'deep' })
    assert.equal(view.session.name, 'deep')
    assert.equal(view.session.archived, true)
  } finally {
    reader.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('legacy excerpt summaries preserve source metadata and the detail reads the complete original text', async () => {
  const full = { message_id: 'old/reply', role: 'assistant', ts: 1700000000, text: '保留正文'.repeat(85) }
  const target = { ai: 'codex', id: 'source' } as const
  let detailReads = 0
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '', 'http://127.0.0.1').pathname
    let data: unknown = []
    if (path.endsWith('/sessions')) data = { web: [{ ...target, name: 'source', status: 'idle', updated_at: 0 }], terminal: [], auto: [] }
    else if (path.endsWith('/messages')) data = { items: [], start: 0 }
    else if (path.includes('/outbox/')) data = { items: [] }
    else if (path.endsWith('/excerpts')) data = [{ ...full, text: full.text.slice(0, 240) }]
    else if (path.endsWith('/excerpts/old%2Freply')) { detailReads++; data = full }
    else if (path.endsWith('/excerpts/different')) data = full
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const reader = new LegacyReader(`http://127.0.0.1:${address.port}`, '')
  try {
    const { excerpts } = await reader.conversation(target)
    assert.equal(detailReads, 0)
    assert.equal(excerpts[0]?.text.length, 240)
    assert.equal(excerpts[0]?.summaryOnly, true)
    assert.deepEqual(excerpts[0]?.source, { role: 'assistant', createdAt: 1700000000000 })
    const detail = await reader.excerpt(target, full.message_id)
    assert.equal(detailReads, 1)
    assert.deepEqual(detail.source, excerpts[0]?.source)
    assert.equal(detail.text, full.text)
    assert.equal(detail.summaryOnly, undefined)
    await assert.rejects(() => reader.excerpt(target, 'different'), { status: 502 })
  } finally {
    reader.close(); server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})


test('session display limit keeps complete branches and the selected original session', () => {
  const rows = [{ id: 1, depth: 0 }, { id: 2, depth: 1 }, { id: 3, depth: 0 },
    { id: 4, depth: 1 }, { id: 5, depth: 0 }]
  assert.deepEqual(visibleSessionRows(rows, 1, () => false), { items: rows.slice(0, 2), remaining: 2 })
  assert.deepEqual(visibleSessionRows(rows, 1, row => row.id === 4), { items: rows.slice(0, 4), remaining: 1 })
  assert.deepEqual(visibleSessionRows(rows, 0, () => false), { items: rows, remaining: 0 })
})
