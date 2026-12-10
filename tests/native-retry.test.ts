import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ClaudeApiError, NativeAnswer } from '../server/harness.ts'
import { afterFailure, attemptPrompt, claudeIncompleteReply, codexLoginExpired, initialAttempt, retryStatus } from '../server/native-recovery.ts'
import { Repository } from '../server/repository.ts'

test('Claude stream records delivery before a mid-answer disconnect', () => {
  const checkpoints: [string, boolean][] = []
  const parser = new NativeAnswer({ ai: 'claude-code', prompt: 'original', signal: new AbortController().signal,
    delta() {}, checkpoint: (id, accepted) => checkpoints.push([id, accepted]) })
  parser.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-native' }))
  assert.deepEqual(checkpoints, [['claude-native', false]])
  parser.feed(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }))
  assert.deepEqual(checkpoints, [['claude-native', false], ['claude-native', true]])
  assert.equal(parser.hasFinalAnswer(), false)
})

const zeroClaudeResult = { type: 'result', subtype: 'success', session_id: 'claude-native', result: '五',
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: 0 }

test('Claude uses the confirmed main reply when the result reports zero usage and fragment text', () => {
  const finals: string[] = []
  const parser = new NativeAnswer({ ai: 'claude-code', prompt: 'original', signal: new AbortController().signal,
    delta() {}, final: answer => finals.push(answer.text) })
  const feed = (event: object) => parser.feed(JSON.stringify(event))
  feed({ type: 'system', subtype: 'init', session_id: 'claude-native' })
  feed({ type: 'stream_event', event: { type: 'message_start', message: { id: 'main-response' } } })
  feed({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '工作已核对，测试通过。' } } })
  feed({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } })
  feed({ type: 'assistant', message: { id: 'main-response', content: [{ type: 'text', text: '工作已核对，测试通过。' }] } })
  feed({ ...zeroClaudeResult, parent_tool_use_id: 'background-agent' })
  assert.equal(parser.hasFinalAnswer(), false)
  feed(zeroClaudeResult)
  assert.deepEqual(finals, ['工作已核对，测试通过。'])
  assert.equal(parser.finish().text, finals[0])
  assert.equal(parser.finish().usage?.incomplete, true)
  assert.equal(parser.finish().usage?.usd, undefined)
})

test('Claude keeps the accepted turn for same-thread continuation when zero usage follows a tool call', () => {
  let current = initialAttempt({ nativeId: 'claude-native' })
  const parser = new NativeAnswer({ ai: 'claude-code', prompt: 'original', signal: new AbortController().signal,
    delta() {}, checkpoint: (nativeId, accepted) => { current = { ...current, nativeId, accepted } },
    final: () => assert.fail('the outbox must retain the incomplete turn') })
  const feed = (event: object) => parser.feed(JSON.stringify(event))
  feed({ type: 'assistant', message: { id: 'part-1', stop_reason: 'end_turn', content: [{ type: 'text', text: '较早的答复' }] } })
  feed({ type: 'assistant', message: { id: 'part-2', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'tool-1', name: 'Read' }] } })
  feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: false }] } })
  feed(zeroClaudeResult)
  assert.equal(parser.hasFinalAnswer(), false)
  assert.throws(() => parser.finish(), error => error instanceof ClaudeApiError && error.message === claudeIncompleteReply)
  const retry = afterFailure(current, claudeIncompleteReply, 100, 60, 3)
  assert.equal(retry.nativeId, 'claude-native')
  assert.equal(retry.accepted, true)
  assert.equal(attemptPrompt(retry, 'original').attach, false)
  assert.match(retryStatus(claudeIncompleteReply), /未确认最终答复/)
})

test('Claude keeps a genuine one-character reply with measured output', () => {
  const parser = new NativeAnswer({ ai: 'claude-code', prompt: '只回一个字', signal: new AbortController().signal, delta() {} })
  parser.feed(JSON.stringify({ ...zeroClaudeResult, usage: { input_tokens: 9, output_tokens: 1 } }))
  assert.equal(parser.finish().text, '五')
})

test('unconfirmed delivery reuses original inputs; only confirmed threads receive continuation', () => {
  const pending = initialAttempt({ nativeId: 'original-thread' })
  assert.deepEqual(attemptPrompt(pending, 'original'), { prompt: 'original', attach: true })
  const accepted = { ...pending, accepted: true }
  assert.equal(attemptPrompt(accepted, 'original').attach, false)
  const dependency = afterFailure(accepted, 'quota', 100, 60, 3)
  assert.equal(dependency.nativeId, accepted.nativeId)
  assert.equal(dependency.retries, 0)
  assert.equal(dependency.dueAt, 300_100)
  const handoff = afterFailure(accepted, 'session not found', 100, 60, 3)
  assert.equal(handoff.nativeId, undefined)
  assert.equal(handoff.generation, 1)
  assert.equal(attemptPrompt(handoff, 'original').attach, true)
  assert.match(attemptPrompt(handoff, 'original').prompt, /original$/)
})

test('expired Codex login holds the original message and its native checkpoint for an explicit retry', () => {
  const parser = new NativeAnswer({ ai: 'codex', prompt: 'original', signal: new AbortController().signal, delta() {} })
  parser.feed(JSON.stringify({ type: 'turn.failed', error: { code: 'unauthorized',
    message: 'Your access token could not be refreshed. Please log out and sign in again.' } }))
  assert.equal(parser.failure(), codexLoginExpired)

  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'expired-login' } as const
  try {
    repo.submit('original', { draft: { ...target, folder: 'default', parent: null } }, 'continue',
      [{ name: 'original.txt', type: 'text/plain', bytes: new Uint8Array([123]) }])
    const work = repo.claim()!
    const attempt = { ...work.attempt!, nativeId: 'retained-thread', accepted: true, dueAt: 1000 }
    repo.blockNativeAttempt('original', attempt, codexLoginExpired)
    const failed = repo.conversation(target)
    assert.equal(failed.queue[0]?.state, 'failed')
    assert.equal(failed.queue[0]?.error, codexLoginExpired)
    assert.equal(failed.messages[0]?.attachments?.[0]?.name, 'original.txt')
    assert.equal(repo.claim(), undefined)

    repo.retry(target, 'original')
    const resumed = repo.claim()!
    assert.equal(resumed.item.id, 'original')
    assert.deepEqual(resumed.attempt, { ...attempt, dueAt: 0 })
    assert.equal(attemptPrompt(resumed.attempt!, 'continue').attach, false)
    assert.equal(repo.conversation(target).messages.length, 1)
  } finally { repo.close() }
})

test('expired Codex login can switch the session supplier and recover the blocked queue', () => {
  const repo = new Repository(':memory:', false, false, true)
  const target = { ai: 'codex', id: 'login-switch' } as const
  const allowed = ['gpt-6.2-astra', 'deepseek-v4.1-flash']
  try {
    repo.submit('original', { draft: { ...target, folder: 'default', parent: null } }, 'question', [], undefined,
      { requested: 'gpt-6.2-astra', allowed, supplier: 'official' })
    const work = repo.claim()!
    repo.blockNativeAttempt('original', { ...work.attempt!, nativeId: 'retained-thread', accepted: true }, codexLoginExpired)
    repo.submit('follow-up', { session: target }, 'later', [], undefined, { allowed })
    assert.equal(repo.conversation(target).queue[0]?.modelBlocked, 'login')

    repo.changeBlockedModel(target, 'original', 'deepseek-v4.1-flash', undefined, false, 'opencode')
    const recovered = repo.conversation(target)
    assert.equal(recovered.queue[0]?.state, 'pending')
    assert.equal(recovered.queue[0]?.error, undefined)
    assert.equal(recovered.queue[0]?.modelBlocked, undefined)
    assert.equal(recovered.queue[0]?.supplier, 'opencode')
    assert.equal(recovered.queue[0]?.model, 'deepseek-v4.1-flash')
    // 登录失效是会话级问题，后续尚未投递的同供应消息也不能继续撞旧账号。
    assert.equal(recovered.queue[1]?.supplier, 'opencode')
    assert.equal(recovered.queue[1]?.model, 'deepseek-v4.1-flash')
    assert.equal(recovered.session.supplier, 'opencode')

    const claimed = repo.claim()!
    assert.equal(claimed.item.id, 'original')
    assert.equal(claimed.attempt?.phase, 'supplier')
    assert.equal(claimed.attempt?.nativeId, undefined)
    assert.equal(claimed.attempt?.modelBlocked, undefined)
  } finally { repo.close() }
})

test('zero continues hands off on the first confirmed failure and spaces repeated replacements', () => {
  const initial = { ...initialAttempt({ nativeId: 'before-handoff' }), accepted: true }
  const first = afterFailure(initial, 'stream disconnected', 1_000, 500, 0)
  assert.equal(first.phase, 'handoff')
  assert.equal(first.dueAt, 1_000)
  const repeated = afterFailure({ ...first, nativeId: 'after-handoff', accepted: true }, 'stream disconnected', 2_000, 500, 0)
  assert.equal(repeated.generation, 2)
  assert.equal(repeated.dueAt, 2_500)
  const dependency = afterFailure(initial, 'quota', 2_000, 500, 0)
  assert.equal(dependency.nativeId, 'before-handoff')
  assert.equal(dependency.dueAt, 302_000)
})

test('retry settings persist independently and reject stale or invalid patches', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-retry-settings-'))
  const file = join(root, 'native.sqlite')
  const defaults = { limit: 3, delayMs: 60_000 }
  let repo = new Repository(file)
  try {
    assert.deepEqual(repo.chatRetrySettings(defaults), { ...defaults, revision: 0 })
    assert.throws(() => repo.saveChatRetrySettings(defaults, { expectedRevision: 0, changes: { delayMs: 800 } }), { status: 422 })
    assert.throws(() => repo.saveChatRetrySettings(defaults, { expectedRevision: 0, changes: { limit: 21 } }), { status: 422 })
    assert.deepEqual(repo.saveChatRetrySettings(defaults, { expectedRevision: 0, changes: { limit: 0 } }),
      { limit: 0, delayMs: 60_000, revision: 1 })
    assert.throws(() => repo.saveChatRetrySettings(defaults, { expectedRevision: 0, changes: { delayMs: 2_000 } }), { status: 409 })
    repo.close()
    repo = new Repository(file)
    assert.deepEqual(repo.chatRetrySettings({ ...defaults, delayMs: 15_000 }), { limit: 0, delayMs: 15_000, revision: 1 })
    assert.deepEqual(repo.saveChatRetrySettings(defaults, { expectedRevision: 1, changes: { delayMs: 2_000 } }),
      { limit: 0, delayMs: 2_000, revision: 2 })
  } finally {
    repo.close()
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})

test('native restart retains retry checkpoint, preserves FIFO and completes a recorded final only once', () => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-retry-'))
  const file = join(root, 'native.sqlite')
  let repo = new Repository(file, false, false, true)
  const target = { ai: 'codex', id: 'native-restart' } as const
  try {
    repo.submit('initial', { draft: { ...target, folder: 'default', parent: null } }, 'continue me', [])
    repo.submit('next', { session: target }, 'later', [])
    const attempt = { ...repo.claim(100)!.attempt!, nativeId: 'restart-thread', accepted: true, retries: 2 }
    assert.throws(() => new Repository(file, false, false, true), /已有 LingNet 原生运行器/)
    assert.equal(repo.conversation(target).queue[0]?.state, 'running')
    repo.deferNativeAttempt('initial', { ...attempt, dueAt: 200 }, 'waiting')
    assert.equal(repo.conversation(target).queue[0]?.retryAt, 200)
    assert.equal(repo.claim(199), undefined)
    assert.equal(repo.nextAttemptAt(), 200)
    assert.equal(repo.claim(200)?.item.id, 'initial')
    const final = { model: 'Codex', nativeId: 'restart-thread', text: 'confirmed final' }
    repo.saveNativeAttempt('initial', { ...attempt, dueAt: 200, final })
    repo.close()
    repo = new Repository(file, false, false, true)
    const recovered = repo.claim(200)!
    assert.equal(recovered.attempt?.nativeId, 'restart-thread')
    assert.equal(recovered.attempt?.retries, 2)
    assert.deepEqual(recovered.attempt?.final, final)
    repo.settle(target, 'initial', recovered.attempt!.final!)
    repo.settle(target, 'initial', final)
    assert.equal(repo.claim(200)?.item.id, 'next')
    assert.deepEqual(repo.conversation(target).messages.map(message => message.text), ['continue me', 'confirmed final', 'later'])
    repo.settle(target, 'next', final)
    assert.deepEqual(repo.nativeThreadPredecessors(target), [])
    for (const number of [1, 2, 3, 4]) {
      const id = 'handoff-' + number
      repo.submit(id, { session: target }, 'next task ' + number, [])
      assert.equal(repo.claim()?.item.id, id)
      repo.settle(target, id, { ...final, nativeId: id })
    }
    repo.close()
    repo = new Repository(file, false, false, true)
    assert.equal(repo.nativeThread(target)?.nativeId, 'handoff-4')
    assert.deepEqual(repo.nativeThreadPredecessors(target).map(thread => thread.nativeId),
      ['restart-thread', 'handoff-1', 'handoff-2', 'handoff-3'])
  } finally {
    repo.close()
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})

test('an adopted delivery keeps its proof and original receipt across repeated thread handoffs', () => {
  const proof = { home: 'isolated-runner', user: 'imported-user' }
  let attempt = { ...initialAttempt({ nativeId: 'old-thread' }), accepted: true, hostedCheckpoint: proof }
  assert.doesNotMatch(attemptPrompt(attempt, 'old prompt').prompt, /old prompt/)
  for (let generation = 1; generation <= 3; generation++) {
    const next = afterFailure({ ...attempt, retries: 3 }, 'HTTP 500', generation * 1000, 60, 3)
    assert.equal(next.generation, generation)
    assert.equal(next.nativeId, undefined)
    assert.deepEqual(next.hostedCheckpoint, proof)
    assert.equal(attemptPrompt(next, 'old prompt').attach, false)
    assert.match(attemptPrompt(next, 'old prompt').prompt, /已送达的原请求，仅供核对/)
    attempt = { ...next, nativeId: 'next-thread-' + generation, accepted: true, hostedCheckpoint: proof }
  }
})

test('Claude does not settle a non-error result that carries an API failure', () => {
  const finals: string[] = []
  const make = () => new NativeAnswer({ ai: 'claude-code', prompt: 'q', signal: new AbortController().signal,
    delta() {}, final: answer => finals.push(answer.text) })
  const usage = { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  // The result text itself reports the failure, even with measured usage.
  const text = make()
  text.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-native' }))
  text.feed(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-native', usage,
    result: 'API Error: 499 {"error":"client closed"}' }))
  assert.equal(text.hasFinalAnswer(), false)
  assert.throws(() => text.finish(), error => error instanceof ClaudeApiError)
  // The last main-thread assistant message was a synthetic API error.
  const flagged = make()
  flagged.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-native' }))
  flagged.feed(JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } }))
  flagged.feed(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-native', usage, result: 'API Error: 529 overloaded' }))
  assert.equal(flagged.hasFinalAnswer(), false)
  assert.throws(() => flagged.finish(), error => error instanceof ClaudeApiError)
  // A later normal assistant message clears the failure, so ordinary answers still settle.
  const recovered = make()
  recovered.feed(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-native' }))
  recovered.feed(JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { content: [] } }))
  recovered.feed(JSON.stringify({ type: 'assistant', message: { id: 'ok', stop_reason: 'end_turn', content: [{ type: 'text', text: '完成' }] } }))
  recovered.feed(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-native', usage, result: '完成' }))
  assert.equal(recovered.finish().text, '完成')
  assert.deepEqual(finals, ['完成'])
  // Failure is retried on the same accepted thread, never treated as completed.
  const retry = afterFailure({ ...initialAttempt({ nativeId: 'claude-native' }), accepted: true }, 'API Error: 499', 100, 60, 3)
  assert.equal(retry.nativeId, 'claude-native')
  assert.equal(retry.retries, 1)
})
