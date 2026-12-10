import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { codexRuntimeConfig, normalizedSkillPath, runtimeSettings, sameNativeOwner, toolConfig } from '../server/host-tools.ts'

test('only the matching superuser counts as the native owner', () => {
  assert.equal(sameNativeOwner({ id: '7', name: '管理员', superuser: true }, '7'), true)
  assert.equal(sameNativeOwner({ id: '7', name: '管理员', superuser: false }, '7'), false)
  assert.equal(sameNativeOwner({ id: '8', name: '管理员', superuser: true }, '7'), false)
  assert.equal(sameNativeOwner(undefined, '7'), false)
})

test('codex config keeps only the switches the runner needs', () => {
  const { values, skills } = codexRuntimeConfig([
    '[features]',
    'memories = true',
    '# plugin = false',
    '[memories]',
    'use_memories = false',
    'generate_memories = true',
    '[[skills.config]]',
    'path = "~/skills/demo"',
    'enabled = false',
    '[[skills.config]]',
    'enabled = true',
    'path = "C:/skills/on"',
    '[env]',
    'DEMO_KEY = "discarded-secret"',
  ].join('\n'))
  assert.equal(values.get('features.memories'), true)
  assert.equal(values.get('memories.use_memories'), false)
  assert.equal(values.get('memories.generate_memories'), true)
  assert.equal(values.get('env.DEMO_KEY'), undefined)
  assert.deepEqual(skills, [{ path: '~/skills/demo', enabled: false }, { path: 'C:/skills/on', enabled: true }])
})

test('runtime switches mirror the shared agent home without leaking its secrets', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-runtime-settings-'))
  const codex = join(temp.path, '.codex')
  mkdirSync(codex)
  const disabled = join(codex, 'skills', 'test', 'SKILL.md')
  writeFileSync(join(codex, 'config.toml'), [
    '[features]', 'memories = true',
    '[memories]', 'generate_memories = false',
    '[[skills.config]]', `path = ${JSON.stringify(disabled)}`, 'enabled = false',
    '[env]', 'DEMO_KEY = "discarded-Codex-secret"',
  ].join('\n'))
  const claude = join(temp.path, '.claude')
  mkdirSync(claude)
  writeFileSync(join(claude, 'settings.json'), JSON.stringify({
    autoMemoryEnabled: false, skillOverrides: { test: 'off' }, env: { DEMO_KEY: 'discarded-Claude-secret' },
  }))
  assert.deepEqual(await runtimeSettings(temp.path, 'codex'), {
    disabledSkills: [normalizedSkillPath(disabled)],
    memory: { 'features.memories': true, 'memories.use_memories': true, 'memories.generate_memories': false },
  })
  assert.deepEqual(await runtimeSettings(temp.path, 'claude-code'), {
    memory: { autoMemoryEnabled: false }, skillOverrides: { test: 'off' },
  })
})

test('runtime switches default when the agent has no settings yet', async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'lingnet-runtime-defaults-'))
  assert.deepEqual(await runtimeSettings(temp.path, 'claude-code'), {
    memory: { autoMemoryEnabled: true }, skillOverrides: {},
  })
  assert.deepEqual(await runtimeSettings(temp.path, 'codex'), {
    disabledSkills: [],
    memory: { 'features.memories': false, 'memories.use_memories': true, 'memories.generate_memories': true },
  })
  await assert.rejects(runtimeSettings('relative/home', 'codex'), /绝对路径/)
})

test('the tool config points at the native MCP entrypoint for this node', () => {
  const config = toolConfig('C:/data/lingnet', { nodeId: 'node-a', name: '本机' }, 'session-1')
  assert.equal(config.command, process.execPath)
  assert.equal(resolve(config.args[0]!), resolve('server/mcp.ts'))
  assert.deepEqual(config.args.slice(1), ['--workspace', 'C:/data/lingnet'])
  assert.deepEqual(config.env, {
    LINGNET_DATA_DIR: 'C:/data/lingnet', LINGNET_NODE_ID: 'node-a', LINGNET_NODE_NAME: '本机',
    LINGNET_LOCAL_REF: 'session-1',
  })
  assert.equal('LINGNET_LOCAL_REF' in toolConfig('C:/data/lingnet', { nodeId: 'node-a', name: '本机' }).env, false)
})

test('a skill path with a home prefix resolves against the current user', () => {
  const home = process.env.USERPROFILE ?? process.env.HOME
  if (home) assert.equal(normalizedSkillPath('~/skills/demo'), normalizedSkillPath(join(home, 'skills/demo')))
  assert.equal(normalizedSkillPath('  C:/skills/demo  ').endsWith('demo'), true)
})
