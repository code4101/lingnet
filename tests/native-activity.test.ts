import assert from 'node:assert/strict'
import test from 'node:test'
import { NativeActivity } from '../server/native-activity.ts'

test('Codex custom apply_patch calls stay visible in tool activity', () => {
  const published: { name: string; status: string }[][] = []
  const activity = new NativeActivity(rows => published.push(rows.map(row => ({ name: row.name, status: row.status }))))
  const item = { id: 'patch-1', type: 'custom_tool_call', name: 'apply_patch', status: 'in_progress',
    input: '*** Begin Patch\n*** Add File: proof.txt\n+proof\n*** End Patch' }
  activity.codex({ type: 'item.started', item })
  activity.codex({ type: 'item.completed', item: { ...item, status: 'completed' } })
  assert.deepEqual(published.at(-1), [{ name: 'apply_patch', status: 'completed' }])
})
