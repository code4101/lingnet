import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { promisify } from 'node:util'
import { Repository } from '../server/repository.ts'
import { parseTriggerSchedule, triggerDeadline } from '../server/session-triggers.ts'
import { nextCron } from '../server/trigger-cron.ts'

const seconds = (value: string) => Date.parse(value) / 1000
const legacy = process.env.LINGNET_TEST_LEGACY_ROOT
const python = process.env.LINGNET_TEST_LEGACY_PYTHON
const scenarios = [
  ['0 */2 * * *', 'Asia/Shanghai', '2026-11-15T11:59:59+08:00'],
  ['*/15 8-12 * jan,mar mon-fri', 'Asia/Shanghai', '2026-01-30T12:30:00+08:00'],
  ['0 0 29 feb mon', 'UTC', '2026-01-01T00:00:00Z'],
  ['0 0 last * mon-sun', 'UTC', '2026-01-31T00:00:00Z'],
  ['30 2 * * *', 'America/New_York', '2026-03-08T00:00:00-05:00'],
  ['30 2 * * *', 'America/New_York', '2026-03-08T01:59:59-05:00'],
  ['30 2 * * *', 'America/New_York', '2026-03-08T03:00:00-04:00'],
  ['30 1 * * *', 'America/New_York', '2026-11-01T01:30:00-04:00'],
] as const

test('cron deadlines agree with the installed legacy clock', { skip: !legacy || !python }, async () => {
  const pairs = scenarios.map(([expression, timezone, from]) => [
    { kind: 'cron', expression, timezone }, seconds(from),
  ])
  const { stdout } = await promisify(execFile)(python!, ['-c',
    'import json,sys; from lingnet.trigger_schedule import next_check; ' +
    'print(json.dumps([next_check(schedule, now) for schedule,now in json.loads(sys.argv[1])]))',
    JSON.stringify(pairs)], { cwd: legacy!, windowsHide: true, timeout: 15_000 })
  assert.deepEqual(scenarios.map(([expression, timezone, from]) => nextCron(expression, timezone, seconds(from))), JSON.parse(stdout))
})

test('cron validates calendar syntax and never produces a past deadline during a repeated hour', () => {
  assert.deepEqual(parseTriggerSchedule({ kind: 'cron', expression: '0 12 * * mon-fri' }),
    { kind: 'cron', expression: '0 12 * * mon-fri', timezone: 'Asia/Shanghai' })
  for (const [expression, timezone] of [['0 12 * * 0', 'UTC'], ['0 12 * * *', '+07:00'], ['*/0 12 * * *', 'UTC']]) {
    assert.throws(() => parseTriggerSchedule({ kind: 'cron', expression, timezone }), { status: 422 })
  }
  assert.throws(() => nextCron('0 0 31 feb *', 'UTC', seconds('2026-01-01T00:00:00Z')), /没有未来/)
  assert.equal(nextCron('30 1 * * *', 'America/New_York', seconds('2026-11-01T01:00:00-05:00')),
    seconds('2026-11-01T01:30:00-05:00'))
})

test('an overdue cron rule queues once and keeps future deadlines aligned to its clock', () => {
  const repo = new Repository(':memory:', false, false, true)
  try {
    const target = { ai: 'codex', id: 'cron-session' } as const
    repo.submit('initial', { draft: { ...target, folder: 'default', parent: null } }, '建立会话', [])
    repo.claim()
    repo.settle(target, 'initial', { model: 'fixture', nativeId: 'cron-native', text: '反馈' })
    const schedule = { kind: 'cron', expression: '*/5 * * * *', timezone: 'Asia/Shanghai' } as const
    const start = seconds('2026-11-28T07:02:00+08:00')
    const due = seconds('2026-11-28T07:05:00+08:00')
    const expired = seconds('2026-11-28T07:17:00+08:00')
    const next = seconds('2026-11-28T07:20:00+08:00')
    const rule = repo.saveSessionTrigger(target, 'cron-clock', { label: '时钟', message: '运行维护', schedule }, undefined, start)
    assert.equal(rule.next_time, due)
    assert.equal(triggerDeadline(schedule, expired), next)
    assert.equal(repo.tickSessionTriggers((due - 1) * 1000, () => true).due, due * 1000)
    repo.setQueuePaused(target, true)
    repo.tickSessionTriggers(expired * 1000, () => true)
    assert.equal(repo.conversation(target).queue.length, 0)
    repo.setQueuePaused(target, false)
    assert.deepEqual(repo.tickSessionTriggers(expired * 1000, () => true).changed, [target])
    assert.equal(repo.sessionTriggers(target)[0]?.next_time, next)
    repo.tickSessionTriggers(expired * 1000, () => true)
    assert.equal(repo.conversation(target).queue.length, 1)
    const job = repo.claim(expired * 1000)
    assert.equal(job?.item.text, '运行维护')
    assert.equal(job?.attempt?.nativeId, 'cron-native')
    repo.settle(target, job!.item.id, { model: 'fixture', nativeId: 'cron-native', text: '维护结束' })
    assert.equal(repo.tickSessionTriggers(expired * 1000, () => true).due, next * 1000)
  } finally { repo.close() }
})
