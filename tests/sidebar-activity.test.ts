import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { combineActivity, SidebarActivityFiles } from '../server/sidebar-activity.ts'

const base = Date.parse('2026-11-28T04:00:00Z')
const record = (offset: number, row: object) => JSON.stringify({ timestamp: new Date(base + offset).toISOString(), ...row })
const event = (offset: number, type: string) => record(offset, { type: 'event_msg', payload: { type } })
const item = (offset: number, type: string, role?: string) => record(offset, { type: 'response_item', payload: { type, role } })
const intervals = (...pairs: [number, number][]) => pairs.map(([start, end]) => [base + start, base + end])
const root = join(tmpdir(), 'codeyun')
mkdirSync(root, { recursive: true })

test('Codex activity follows native task boundaries and omits tool execution from model-output time', async t => {
  const scratch = mkdtempDisposableSync(join(root, 'lingnet-activity-'))
  let now = base
  t.mock.method(Date, 'now', () => now)
  try {
    const path = join(scratch.path, 'codex.jsonl')
    const events = [event(0, 'task_started'), item(10, 'message', 'user'), item(1_000, 'reasoning'),
      item(2_000, 'function_call'), item(10_000, 'function_call_output'), item(12_000, 'message', 'assistant'), event(13_000, 'task_complete')]
    writeFileSync(path, events.join('\n') + '\n' + event(800_000, 'task_started'))
    const activity = new SidebarActivityFiles()
    assert.deepEqual(await activity.spans(path, 'turn'), intervals([0, 13_000]))
    assert.deepEqual(await activity.spans(path, 'model'), intervals([10, 2_000], [10_000, 12_000]))
    appendFileSync(path, '\n' + event(810_000, 'turn_aborted') + '\n')
    assert.deepEqual(await activity.spans(path, 'turn'), intervals([0, 13_000]))
    now += 60_000
    assert.deepEqual(await activity.spans(path, 'turn'), intervals([0, 13_000], [800_000, 810_000]))
    assert.deepEqual(await activity.spans(path, 'model'), intervals([10, 2_000], [10_000, 12_000]))
    const archive = join(scratch.path, 'codex.jsonl.zst')
    writeFileSync(archive, zstdCompressSync(events.join('\n') + '\n'))
    assert.deepEqual(await activity.spans(archive, 'turn'), intervals([0, 13_000]))
  } finally { scratch.remove() }
})

test('Claude turns preserve the gaps across API failures and after a thread replacement', async () => {
  const scratch = mkdtempDisposableSync(join(root, 'lingnet-activity-'))
  try {
    const first = join(scratch.path, 'first.jsonl')
    const next = join(scratch.path, 'next.jsonl')
    const claude = (offset: number, type: string, content: unknown, fields: object = {}) => record(offset, { type, message: { content }, ...fields })
    writeFileSync(first, [claude(0, 'user', '请执行'), claude(2_000, 'assistant', [{ type: 'tool_use' }]),
      claude(8_000, 'user', [{ type: 'tool_result' }]), claude(9_000, 'assistant', '进度'),
      claude(10_000, 'assistant', '错误', { isApiErrorMessage: true }),
      claude(500_000, 'user', '继续'), claude(510_000, 'assistant', '完成'),
      record(512_000, { type: 'system', subtype: 'turn_duration', durationMs: 11_000 })].join('\n') + '\n')
    writeFileSync(next, [claude(800_000, 'user', '交接'), claude(803_000, 'assistant', '完成'),
      record(804_000, { type: 'system', subtype: 'turn_duration', durationMs: 4_000 })].join('\n') + '\n')
    const activity = new SidebarActivityFiles()
    assert.deepEqual(await activity.spans(first, 'model'), intervals([0, 2_000], [8_000, 10_000], [500_000, 510_000]))
    assert.deepEqual(combineActivity(await Promise.all([activity.spans(next, 'turn'), activity.spans(first, 'turn')]), 'turn'),
      intervals([0, 10_000], [500_000, 512_000], [800_000, 804_000]))
  } finally { scratch.remove() }
})
