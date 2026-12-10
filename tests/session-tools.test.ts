import assert from 'node:assert/strict'
import test from 'node:test'
import { hostedResource, hostedResourceToolIds, sessionToolDefinitions, sessionToolIds, sessionTools } from '../src/session-tools.ts'

test('hosted resource tools are derived from the single tool directory', () => {
  assert.deepEqual(hostedResourceToolIds, ['project-skills', 'session-instructions', 'session-memory'])
  assert.deepEqual(hostedResourceToolIds.map(hostedResource), ['skills', 'instructions', 'memory'])
  // 目录顺序与 id 一一对应，资源工具不额外占位。
  assert.deepEqual(sessionToolDefinitions.map(tool => tool.id), sessionToolIds)
  for (const tool of sessionToolDefinitions) assert.equal(tool.title, sessionTools[tool.id as keyof typeof sessionTools].title)
})

test('only tools declared with a resource join the hosted resource pane', () => {
  assert.ok(hostedResourceToolIds.every(id => 'resource' in sessionTools[id]))
  assert.ok(sessionToolIds.filter(id => !('resource' in sessionTools[id]))
    .every(id => !(hostedResourceToolIds as readonly string[]).includes(id)))
  assert.equal(sessionTools['project-skills'].position, 'left')
})
