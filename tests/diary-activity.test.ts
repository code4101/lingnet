import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository } from '../server/repository.ts'
import { collectDailyActivity, collectDailyOwners, collectWorkload, workloadDays } from '../server/diary-activity.ts'

const day = '2026-11-29'

function clock<T>(start: string, run: (advance: (milliseconds: number) => void) => T): T {
  const realNow = Date.now
  let now = Date.parse(start)
  Date.now = () => now
  try {
    return run(milliseconds => { now += milliseconds })
  } finally {
    Date.now = realNow
  }
}

test('daily diary exports owned work and keeps shared readers out of the owner census', () => {
  const repo = new Repository(':memory:')
  const owner = { id: '2', name: 'Owner', superuser: false }
  const session = { ai: 'codex', id: 'diary-owned' } as const
  try {
    const folder = repo.createFolder('考勤工作', 'codex', owner)
    clock('2026-11-29T09:00:00+08:00', advance => {
      repo.submit('question', { draft: { ...session, folder: folder.id, parent: null } }, '整理考勤', [], owner)
      repo.claim()
      advance(60_000)
      repo.settle(session, 'question', { text: '考勤已整理', model: 'Codex' }, 'answer')
    })
    const source = collectDailyActivity(repo, '2', { date: day, nodeId: 'node-a', nodeName: '本机',
      now: Date.parse('2026-11-29T23:00:00+08:00') })
    assert.equal(source.turn_count, 1)
    assert.equal(source.thread_count, 1)
    assert.equal(source.series[0]?.folder_name, '考勤工作')
    assert.equal(source.series[0]?.title, '整理考勤')
    assert.equal(source.turn_records[0]?.user_request, '整理考勤')
    assert.equal(source.turn_records[0]?.assistant_result, '考勤已整理')
    assert.deepEqual(collectDailyOwners(repo, day), ['2'])
    assert.equal(collectDailyActivity(repo, '32', { date: day, nodeId: 'node-a' }).turn_count, 0)
  } finally { repo.close() }
})

test('calendar workload keeps each owner to their own work and splits midnight', () => {
  const repo = new Repository(':memory:')
  const owner = { id: '2', name: 'Owner', superuser: false }
  const other = { id: '3', name: 'Other', superuser: false }
  const mine = { ai: 'codex', id: 'work-mine' } as const
  const theirs = { ai: 'codex', id: 'work-theirs' } as const
  try {
    const folder = repo.createFolder('工时', 'codex', owner)
    const foreign = repo.createFolder('别的', 'codex', other)
    clock('2026-11-28T23:50:00+08:00', advance => {
      repo.submit('mine', { draft: { ...mine, folder: folder.id, parent: null } }, '跨日工作', [], owner)
      repo.claim()
      advance(20 * 60_000)
      repo.settle(mine, 'mine', { text: '完成', model: 'Codex' }, 'answer-mine')
      repo.submit('theirs', { draft: { ...theirs, folder: foreign.id, parent: null } }, '别人的工作', [], other)
      repo.claim()
      advance(5 * 60_000)
      repo.settle(theirs, 'theirs', { text: '完成', model: 'Codex' }, 'answer-theirs')
    })
    const source = collectWorkload(repo, '2', { now: Date.parse('2026-11-29T01:00:00+08:00') })
    assert.equal(source.source, 'lingnet')
    assert.equal(source.timezone, 'Asia/Shanghai')
    assert.deepEqual(source.day_seconds, { '2026-11-28': 600, '2026-11-29': 600 })
    assert.deepEqual(collectWorkload(repo, '3', { now: Date.parse('2026-11-29T01:00:00+08:00') }).day_seconds,
      { '2026-11-29': 300 })
  } finally { repo.close() }
})

test('calendar workload keeps counting a running prompt up to now', () => {
  const repo = new Repository(':memory:')
  const owner = { id: '2', name: 'Owner', superuser: false }
  const session = { ai: 'codex', id: 'work-running' } as const
  try {
    const folder = repo.createFolder('进行中', 'codex', owner)
    const start = Date.parse('2026-11-29T09:00:00+08:00')
    clock('2026-11-29T09:00:00+08:00', () => {
      repo.submit('question', { draft: { ...session, folder: folder.id, parent: null } }, '长任务', [], owner)
      repo.claim()
    })
    const source = collectWorkload(repo, '2', { now: start + 90 * 60_000 })
    assert.deepEqual(source.day_seconds, { '2026-11-29': 5400 })
  } finally { repo.close() }
})

test('workload days count each span once and split at midnight', () => {
  const base = Date.parse('2026-11-29T00:00:00+08:00')
  const days = workloadDays([
    { id: 'a', start: base + 60_000, end: base + 600_000 },
    { id: 'a', start: base + 60_000, end: base + 600_000 },
    { id: 'b', start: base + 300_000, end: base + 900_000 },
    { id: 'c', start: base + 86_400_000 - 60_000, end: base + 86_400_000 + 60_000 },
  ], base + 2 * 86_400_000)
  assert.deepEqual(days, { '2026-11-29': 1200, '2026-11-30': 60 })
})

test('a turn finishing after midnight belongs to the next day and keeps its original request time', () => {
  const repo = new Repository(':memory:')
  const owner = { id: '2', name: 'Owner', superuser: false }
  const session = { ai: 'codex', id: 'diary-midnight' } as const
  try {
    const folder = repo.createFolder('跨日任务', 'codex', owner)
    clock('2026-11-28T23:50:00+08:00', advance => {
      repo.submit('question', { draft: { ...session, folder: folder.id, parent: null } }, '跨日收尾', [], owner)
      repo.claim()
      advance(20 * 60_000)
      repo.settle(session, 'question', { text: '跨日完成', model: 'Codex' }, 'answer')
    })
    assert.equal(collectDailyActivity(repo, '2', { date: '2026-11-28', nodeId: 'node-a' }).turn_count, 0)
    const source = collectDailyActivity(repo, '2', { date: day, nodeId: 'node-a' })
    assert.equal(source.turn_count, 1)
    const record = source.turn_records[0]!
    const midnight = Date.parse('2026-11-29T00:00:00+08:00') / 1000
    assert.ok(record.original_start_at < midnight)
    assert.equal(record.start_at, midnight)
    assert.equal(record.end_at, Date.parse('2026-11-29T00:10:00+08:00') / 1000)
  } finally { repo.close() }
})
