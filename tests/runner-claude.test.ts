import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { LegacyCliPermission } from '../server/legacy-native-permissions.ts'
import {
  claudeCliGap, claudeInstructionArgs, claudeTurnArgs, claudeTurnFlags, promptSuggestionFlag, runClaudeTurn,
  UnsupportedPromptSuggestions,
} from '../server/runner-claude.ts'

const base = {
  promptSuggestions: false, approve: false, hostedTools: false, steer: false, side: false,
  sharedSettings: [], instructionArgs: [], model: [], effort: [], preparedArgs: [],
}

test('Claude 默认回合保持既有参数顺序', () => {
  assert.deepEqual(claudeTurnArgs(base), [
    '-p', '--verbose', '--output-format', 'stream-json', '--include-partial-messages',
    '--permission-mode', 'default', '--tools', '',
  ])
})

test('Claude 旧版权限、旁问与恢复参数按原顺序拼接', () => {
  const mcp = { mcpServers: { lingnet: { command: 'node', args: ['mcp.ts'] } } }
  const permission: LegacyCliPermission = { ai: 'claude-code', mode: 'acceptEdits' }
  assert.deepEqual(claudeTurnArgs({
    ...base, promptSuggestions: true, legacyPermission: permission, ownerNativePermission: true, lingnetMcp: mcp,
    approve: true, hostedTools: true, steer: true, side: true,
    sharedSettings: ['--settings', '{"a":1}'], instructionArgs: ['--append-system-prompt', '规则'],
    model: ['--model', 'sonnet'], effort: ['--effort', 'high'],
    preparedArgs: ['--input-format', 'stream-json'], nativeId: 'native-1',
  }), [
    '-p', '--verbose', '--output-format', 'stream-json', '--include-partial-messages', promptSuggestionFlag,
    '--permission-mode', 'acceptEdits', '--setting-sources', 'user,project,local', '--mcp-config', JSON.stringify(mcp),
    '--replay-user-messages', '--fork-session', '--no-session-persistence', '--strict-mcp-config',
    '--settings', '{"a":1}', '--append-system-prompt', '规则', '--model', 'sonnet', '--effort', 'high',
    '--input-format', 'stream-json', '--resume', 'native-1',
  ])
})

test('Claude 受控审批沿用 claudeApprovalArgs', () => {
  assert.equal(promptSuggestionFlag, '--prompt-suggestions')
  const args = claudeTurnArgs({ ...base, approve: true })
  const approval = args.indexOf('--safe-mode')
  assert.ok(approval > 0)
  assert.deepEqual(args.slice(approval), [
    '--safe-mode', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio',
    '--tools', 'Read,Glob,Grep,Edit,Write',
  ])
})

test('旧版 CLI 拒绝建议参数时去掉标记重试，其余输入不变', async () => {
  const calls: { args: string[]; stdin: string; call: { promptSuggestions: boolean; steer: boolean; model?: string } }[] = []
  let reported = 0
  const result = await runClaudeTurn({ ...base, promptSuggestions: true, steer: true, stdin: 'prompt',
    selected: 'sonnet', provider: 'p' }, {
    execute: async (args, stdin, call) => {
      calls.push({ args, stdin, call })
      if (calls.length === 1) throw new UnsupportedPromptSuggestions()
      return { text: 'ok', model: 'sonnet' }
    },
    unsupportedPromptSuggestions: () => { reported++ },
  })
  assert.equal(reported, 1)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0]!.args.filter(arg => arg === promptSuggestionFlag), [promptSuggestionFlag])
  assert.deepEqual(calls[1]!.args.filter(arg => arg === promptSuggestionFlag), [])
  assert.equal(calls[1]!.call.promptSuggestions, false)
  assert.equal(calls[1]!.call.steer, true)
  assert.equal(calls[0]!.stdin, 'prompt')
  assert.equal(calls[1]!.stdin, 'prompt')
  assert.deepEqual(result, { text: 'ok', model: 'sonnet' })
})

test('执行错误原样透传，不触发建议重试', async () => {
  await assert.rejects(runClaudeTurn({ ...base, stdin: '' }, {
    execute: async () => { throw new Error('boom') },
    unsupportedPromptSuggestions: () => assert.fail('不应回执'),
  }), /boom/)
})

test('旧版参数缺口按既有顺序识别', () => {
  const gap = (options: Partial<Parameters<typeof claudeCliGap>[0]> = {}) => claudeCliGap({
    diagnostic: '', promptSuggestions: false, processedInput: false, steer: false, approve: false, ...options,
  })
  assert.equal(gap({ promptSuggestions: true, diagnostic: "error: unknown option '--prompt-suggestions'" }), 'prompt-suggestions')
  assert.equal(gap({ promptSuggestions: true, processedInput: true,
    diagnostic: "error: unknown option '--prompt-suggestions'" }), undefined)
  assert.equal(gap({ steer: true, diagnostic: 'error: unrecognized option --replay-user-messages' }), 'steering')
  assert.equal(gap({ steer: false, diagnostic: 'error: unrecognized option --replay-user-messages' }), undefined)
  assert.equal(gap({ approve: true, diagnostic: 'error: unknown option --safe-mode' }), 'approval')
  assert.equal(gap({ approve: true, diagnostic: "error: invalid choice 'manual'" }), 'approval')
  assert.equal(gap({ diagnostic: 'error: something else' }), undefined)
  assert.equal(gap({
    promptSuggestions: true, steer: true, approve: true,
    diagnostic: "unknown option '--prompt-suggestions' and --replay-user-messages and --safe-mode",
  }), 'prompt-suggestions')
})

const flags = (options: Partial<Parameters<typeof claudeTurnFlags>[0]> = {}) => claudeTurnFlags({
  ai: 'claude-code', steeringEnabled: true, unsupportedExecutable: false, env: {}, ...options,
})

test('引导与建议只对 Claude 主回合开放', () => {
  assert.deepEqual(flags({ ai: 'codex', promptSuggestions: true }), { steer: false, promptSuggestions: false })
  assert.deepEqual(flags({ steeringEnabled: false, promptSuggestions: true }), { steer: false, promptSuggestions: true })
  assert.deepEqual(flags({ side: true, promptSuggestions: true }), { steer: false, promptSuggestions: false })
  assert.deepEqual(flags({ peerReception: true, promptSuggestions: true }), { steer: true, promptSuggestions: false })
})

test('引导在旧版权限下关闭，原生权限可重新打开', () => {
  const permission: LegacyCliPermission = { ai: 'claude-code', mode: 'acceptEdits' }
  assert.equal(flags().steer, true)
  assert.equal(flags({ legacyPermission: permission }).steer, false)
  assert.equal(flags({ legacyPermission: permission, ownerNativePermission: true }).steer, true)
})

test('旧版 CLI 或环境显式关闭时不请求下一句建议', () => {
  assert.equal(flags({ promptSuggestions: true, unsupportedExecutable: true }).promptSuggestions, false)
  assert.equal(flags({ promptSuggestions: true, env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false' } }).promptSuggestions, false)
  assert.equal(flags({ promptSuggestions: true, env: { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0' } }).promptSuggestions, false)
})

test('无开发指令时只按文本模式补提示', async () => {
  assert.deepEqual(await claudeInstructionArgs(undefined, false), { args: [] })
  const textOnly = await claudeInstructionArgs(undefined, true)
  assert.equal(textOnly.dispose, undefined)
  assert.deepEqual(textOnly.args.slice(0, 1), ['--append-system-prompt'])
  assert.match(textOnly.args[1]!, /本轮未启用工具/)
})

test('开发指令写入临时文件，文本模式在文件内追加提示', async () => {
  const writeOnly = await claudeInstructionArgs('角色规则', false)
  const path = writeOnly.args[1]!
  assert.deepEqual(writeOnly.args.slice(0, 1), ['--append-system-prompt-file'])
  assert.equal(await readFile(path, 'utf8'), '角色规则')
  await writeOnly.dispose?.()
  await assert.rejects(access(path))

  const textOnly = await claudeInstructionArgs('角色规则', true)
  const textPath = textOnly.args[1]!
  const content = await readFile(textPath, 'utf8')
  assert.ok(content.startsWith('角色规则\n\n'))
  assert.match(content, /本轮未启用工具/)
  await textOnly.dispose?.()
  await assert.rejects(access(textPath))
})
