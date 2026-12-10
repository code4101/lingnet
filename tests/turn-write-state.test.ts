import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolActivity, TurnStep } from '../src/domain.ts'
import { turnFileEffect } from '../src/turn-write-state.ts'

const row = (id: string, name: string, status: ToolActivity['status'] = 'completed'): ToolActivity =>
  ({ id, name, status })
const tools = (...ids: string[]): TurnStep[] => [{ kind: 'tools', ids, at: 1 }]

test('only completed explicit read tools qualify as read-only', () => {
  assert.equal(turnFileEffect([row('read', 'Read'), row('search', 'Grep')], tools('read', 'search')), 'read-only')
  assert.equal(turnFileEffect([row('read', 'read_file')], tools('read')), 'read-only')
  assert.equal(turnFileEffect([row('read', 'Read'), row('todo', 'TodoWrite')], tools('read', 'todo')), 'read-only')
  assert.equal(turnFileEffect([row('read', 'Read', 'failed')], tools('read')), 'none')
})

test('explicit writes are separated from read-only turns', () => {
  assert.equal(turnFileEffect([row('write', 'Write')], tools('write')), 'modified')
  assert.equal(turnFileEffect([row('edit', 'Edit')], tools('edit')), 'modified')
  assert.equal(turnFileEffect([row('patch', 'apply_patch')], tools('patch')), 'modified')
  assert.equal(turnFileEffect([row('file', 'file_change')], tools('file')), 'modified')
  assert.equal(turnFileEffect([row('read', 'Read'), row('write', 'Write')], tools('read', 'write')), 'modified')
  assert.equal(turnFileEffect([row('write', 'Write', 'failed')], tools('write')), 'unknown')
})

test('commands, delegated work, MCP and incomplete evidence stay unknown', () => {
  assert.equal(turnFileEffect([row('bash', 'Bash')], tools('bash')), 'unknown')
  assert.equal(turnFileEffect([row('task', 'Task')], tools('task')), 'unknown')
  assert.equal(turnFileEffect([row('mcp', 'mcp__repo__write')], tools('mcp')), 'unknown')
  assert.equal(turnFileEffect([row('read', 'Read', 'running')], tools('read')), 'unknown')
  assert.equal(turnFileEffect([row('read', 'Read')], tools('read', 'missing')), 'unknown')
  assert.equal(turnFileEffect([row('read', 'Read'), row('hidden', 'Edit')], tools('read')), 'unknown')
  assert.equal(turnFileEffect([row('read', 'Read')], undefined), 'unknown')
})

test('plain text turns and neutral-only activity do not claim a read-only operation', () => {
  assert.equal(turnFileEffect(undefined, undefined), 'none')
  assert.equal(turnFileEffect([], []), 'none')
  assert.equal(turnFileEffect([row('todo', 'TodoWrite')], tools('todo')), 'none')
})
