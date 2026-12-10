import assert from 'node:assert/strict'
import test from 'node:test'
import { runnerSettingsConfig } from '../server/runner-settings-config.ts'

test('runner settings stay untouched without a host', () => {
  const env = { PATH: 'fixture', LINGNET_HOST_TOOL_APPROVALS: '1', LINGNET_CODEX_WORKSPACE_WRITE: '1' }
  const config = runnerSettingsConfig(env, { hosted: false })
  assert.equal(config.hostToolApprovals, false)
  assert.equal(config.settings, env)
  assert.deepEqual(config.settings, env)
})

test('hosted runner settings disable workspace writes and downgrade approvals by default', () => {
  const env = { PATH: 'fixture', KEEP: 'yes', LINGNET_CLAUDE_APPROVALS: '1', LINGNET_DSH_APPROVALS: '1' }
  const config = runnerSettingsConfig(env, { hosted: true })
  assert.equal(config.hostToolApprovals, false)
  assert.notEqual(config.settings, env)
  assert.deepEqual(config.settings, {
    PATH: 'fixture', KEEP: 'yes', LINGNET_CLAUDE_APPROVALS: '0', LINGNET_DSH_APPROVALS: '0',
    LINGNET_CODEX_WORKSPACE_WRITE: '0',
  })
  // 只生成副本，不改入口进程的环境对象。
  assert.equal(env.LINGNET_CLAUDE_APPROVALS, '1')
  assert.equal(env.LINGNET_DSH_APPROVALS, '1')
})

test('hosted tool approvals keep the existing approval settings', () => {
  const env = { LINGNET_HOST_TOOL_APPROVALS: '1', LINGNET_CLAUDE_APPROVALS: '1' }
  const config = runnerSettingsConfig(env, { hosted: true })
  assert.equal(config.hostToolApprovals, true)
  assert.equal(config.settings.LINGNET_CLAUDE_APPROVALS, '1')
  assert.equal(config.settings.LINGNET_DSH_APPROVALS, undefined)
  assert.equal(config.settings.LINGNET_CODEX_WORKSPACE_WRITE, '0')
  // 宿主工具审批开关本身不属于降级项，保持原值。
  assert.equal(config.settings.LINGNET_HOST_TOOL_APPROVALS, '1')
})
