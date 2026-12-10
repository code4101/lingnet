import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'

const args = process.argv.slice(2)
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
async function finish(session, text) {
  emit({ type: 'system', subtype: 'init', session_id: session, model: 'fixture-haiku' })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text })
  if (!args.includes('--prompt-suggestions')) return
  emit({ type: 'prompt_suggestion', session_id: 'old-unrelated-session', suggestion: '来自其他会话' })
  const gate = process.env.SUGGESTION_GATE
  for (let count = 0; gate && !existsSync(gate) && count < 150; count++) await wait(40)
  emit({ type: 'prompt_suggestion', session_id: session, suggestion: '请展开下一步的做法' })
}
if (process.env.CATALOG_TEST_MODE === 'owner-native') {
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions')
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user,project,local')
  assert.equal(args.includes('--tools'), false)
  for await (const text of createInterface({ input: process.stdin })) {
    const input = JSON.parse(text)
    assert.equal(input.type, 'user')
    assert.match(JSON.stringify(input.message.content), /续问权限验收/)
    await finish('claude-original-policy', 'Claude 原生权限已验证')
    break
  }
} else if (process.env.CATALOG_TEST_MODE === 'continuation' && args.includes('--permission-prompt-tool')) {
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'manual')
  assert.match(args[args.indexOf('--tools') + 1], /\bRead\b/)
  for await (const text of createInterface({ input: process.stdin })) {
    const input = JSON.parse(text)
    assert.equal(input.type, 'user')
    const content = JSON.stringify(input.message.content)
    assert.match(content, /续问权限验收/)
    await finish('claude-approval-thread', /旧会话/.test(content) ? 'Claude 旧会话工具审批已验证' : 'Claude 运行权限已验证')
    break
  }
} else if (args.includes('--input-format') && args.includes('--no-session-persistence')) {
  for (const flag of ['--bare', '--no-session-persistence', '--strict-mcp-config', '--no-chrome']) assert.ok(args.includes(flag))
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.equal(args[args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.equal(process.env.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  const mode = process.env.CATALOG_TEST_MODE
  for await (const text of createInterface({ input: process.stdin })) {
    const input = JSON.parse(text)
    assert.equal(input.type, 'control_request')
    assert.deepEqual(input.request, { subtype: 'initialize', hooks: null })
    if (mode === 'hang') continue
    emit({ type: 'control_response', response: { request_id: 'unrelated', subtype: 'error' } })
    const models = [
      { value: 'sonnet', resolvedModel: 'fixture-sonnet', supportsEffort: true, supportedEffortLevels: ['high', 'max', 'medium', 'future'] },
      { value: 'default', resolvedModel: 'fixture-sonnet', supportsEffort: true, supportedEffortLevels: ['medium', 'high', 'max'] },
      { value: 'haiku', resolvedModel: 'fixture-haiku', supportsEffort: true, supportedEffortLevels: ['low'] },
      { value: 'plain', supportsEffort: false, supportedEffortLevels: ['high'] },
      { value: 'unknown', supportsEffort: true },
      { value: 'unconfigured', supportedEffortLevels: ['low'] },
    ]
    if (mode === 'conflict') models.push({ value: 'sonnet', resolvedModel: 'other-sonnet', supportedEffortLevels: ['low'] })
    emit({ type: 'control_response', response: { request_id: input.request_id, subtype: mode === 'error' ? 'error' : 'success',
      error: mode === 'error' ? 'private fixture credential' : undefined, response: { models } } })
  }
} else if (process.env.CATALOG_TEST_MODE === 'continuation') {
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default')
  assert.ok(args.includes('--tools'))
  assert.equal(args[args.indexOf('--tools') + 1], '')
  let prompt = ''
  if (args.includes('--input-format')) {
    for await (const line of createInterface({ input: process.stdin })) { prompt = line; break }
  } else for await (const chunk of process.stdin) prompt += chunk
  assert.match(prompt, /续问权限验收/)
  await finish('claude-continuation-thread', 'Claude 运行权限已验证')
} else {
  assert.equal(args[args.indexOf('--model') + 1], 'haiku')
  assert.equal(args[args.indexOf('--effort') + 1], 'low')
  let prompt = ''
  for await (const chunk of process.stdin) prompt += chunk
  assert.match(prompt, /Claude 档位验收/)
  emit({ type: 'system', subtype: 'init', session_id: 'claude-catalog-thread', model: 'fixture-haiku' })
  emit({ type: 'result', subtype: 'success', result: 'Claude 档位已验证' })
}
