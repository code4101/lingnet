import assert from 'node:assert/strict'
import test from 'node:test'
import { Repository } from '../server/repository.ts'

const target = { ai: 'codex', id: 'trigger-session' } as const
const ready = () => true
const settings = { label: '例行检查', message: '等待 {minutes} 分钟后执行 {name}', event_template: '事件 {reason}' }

function workspace() {
  const repo = new Repository(':memory:', false, false, true)
  repo.submit('seed', { draft: { ...target, folder: 'default', parent: null } }, '建立会话', [])
  repo.claim()
  repo.settle(target, 'seed', { model: 'initial-model', nativeId: 'native-fixture', text: '完成' })
  return repo
}

test('an idle rule waits behind the ordinary outbox and uses the session settings at delivery', () => {
  const repo = workspace()
  try {
    const rule = repo.saveSessionTrigger(target, 'idle-clock', { ...settings, schedule: { kind: 'idle', seconds: 60 } }, undefined, 100)
    assert.equal(rule.next_time, 160)
    repo.submit('manual', { session: target }, '先完成普通消息', [])
    assert.equal(repo.tickSessionTriggers(160_000, ready).due, undefined)
    assert.equal(repo.claim()?.item.id, 'manual')
    repo.settle(target, 'manual', { model: 'initial-model', nativeId: 'native-fixture', text: '完成' })
    assert.equal(repo.tickSessionTriggers(170_000, ready).due, 230_000)
    assert.equal(repo.tickSessionTriggers(229_000, ready).due, 230_000)
    repo.tickSessionTriggers(230_000, ready)
    repo.setSessionModel(target, 'changed-model')
    const job = repo.claim(230_000)!
    assert.equal(job.item.text, '等待 1 分钟后执行 例行检查')
    assert.equal(job.item.model, 'changed-model')
    assert.equal(job.attempt?.nativeId, 'native-fixture')
    repo.tickSessionTriggers(230_001, ready)
    assert.equal(repo.conversation(target).queue.length, 1)
    repo.settle(target, job.item.id, { model: 'changed-model', nativeId: 'native-fixture', text: '完成' })
    assert.equal(repo.tickSessionTriggers(240_000, ready).due, 300_000)
  } finally { repo.close() }
})

test('a trigger with only effort set resolves its supplier default after interruption and retains it on retry', () => {
  const repo = workspace()
  try {
    repo.setSessionOptions(target, { effort: 'high' })
    repo.saveSessionTrigger(target, 'retry-clock', { ...settings, schedule: { kind: 'once', at: 160 } }, undefined, 100)
    repo.tickSessionTriggers(160_000, ready)
    const first = repo.claim(160_000)!
    assert.equal(first.item.modelPinned, 0)
    assert.equal(first.item.effort, 'high')
    // The old dispatcher could leave the effort row behind before saving the supplier model.
    repo.deferNativeAttempt(first.item.id, first.attempt!, 'interrupted')
    const resumed = repo.claim(160_001)!
    assert.equal(resumed.item.modelPinned, 0)
    repo.pinQueuedModel(resumed.item.id, 'supplier-default')
    repo.deferNativeAttempt(resumed.item.id, resumed.attempt!, 'retry')
    const retry = repo.claim(160_002)!
    assert.equal(retry.item.id, first.item.id)
    assert.equal(retry.item.modelPinned, 1)
    assert.equal(retry.item.model, 'supplier-default')
    assert.equal(retry.item.effort, 'high')
    assert.equal(repo.conversation(target).messages.filter(m => m.id === first.item.id).length, 1)
  } finally { repo.close() }
})

test('an archived session still deduplicates events, honors pause and consumes one-shot rules', () => {
  const repo = workspace()
  try {
    const event = repo.saveSessionTrigger(target, 'user-event', { ...settings, schedule: { kind: 'event' } }, undefined, 100)
    repo.archive(target)
    const planned = repo.planSessionTrigger(target, 'user-event', 140, event.revision)
    assert.throws(() => repo.planSessionTrigger(target, 'user-event', 150, event.revision), /时间计划已更新/)
    repo.setQueuePaused(target, true)
    assert.equal(repo.tickSessionTriggers(140_000, ready).due, undefined)
    assert.equal(repo.wakeSessionTrigger(target, 'user-event', '输入已就绪', undefined, 141).state, 'queued')
    assert.equal(repo.wakeSessionTrigger(target, 'user-event', '重复输入', undefined, 141).state, 'already_queued')
    assert.equal(repo.claim(), undefined)
    repo.setQueuePaused(target, false)
    const eventJob = repo.claim()!
    assert.equal(eventJob.item.text, '事件 输入已就绪')
    repo.settle(target, eventJob.item.id, { model: 'initial-model', text: '完成' })
    assert.ok(repo.sessionTriggers(target)[0]!.revision > planned.revision)
    const once = { ...settings, schedule: { kind: 'once', at: 150 } }
    repo.saveSessionTrigger(target, 'once-clock', once, undefined, 145)
    repo.tickSessionTriggers(150_000, ready)
    const job = repo.claim()!
    repo.settle(target, job.item.id, { model: 'initial-model', text: '完成' })
    repo.saveSessionTrigger(target, 'once-clock', { ...once, enabled: false }, undefined, 151)
    const again = repo.saveSessionTrigger(target, 'once-clock', once, undefined, 152)
    assert.equal(again.next_time, null)
    repo.tickSessionTriggers(999_000, ready)
    assert.deepEqual(repo.conversation(target).queue, [])
    assert.equal(repo.conversation(target).session.archived, true)
  } finally { repo.close() }
})

test('a host incident wakes the maintenance session once and preserves its cooldown', () => {
  const repo = workspace()
  try {
    repo.saveSessionTrigger(target, 'maintenance', { ...settings, observer: 'launcher-observer',
      schedule: { kind: 'idle', seconds: 60 } }, undefined, 100)
    repo.tickSessionTriggers(170_000, ready)
    assert.equal(repo.sessionTriggers(target)[0]!.owner, 'blocked')
    const observation = () => ({ due: 200_000, facts: { error: '业务状态异常' } })
    repo.tickSessionTriggers(171_000, ready, observation)
    repo.tickSessionTriggers(172_000, ready, observation)
    const job = repo.claim()!
    assert.equal(job.item.text, '事件 业务状态异常')
    repo.settle(target, job.item.id, { model: 'initial-model', text: '完成' })
    assert.equal(repo.tickSessionTriggers(173_000, ready, observation).due, 200_000)
    assert.equal(repo.conversation(target).queue.length, 0)
    repo.tickSessionTriggers(231_000, ready, observation)
    assert.equal(repo.conversation(target).queue.length, 1)
    repo.suspendSessionTriggers(target)
    assert.equal(repo.sessionTriggers(target)[0]!.enabled, false)
    assert.equal(repo.conversation(target).queue.length, 0)
  } finally { repo.close() }
})

test('a saved rule carries the owner permission into triggered turns and clears it on a plain save', () => {
  const repo = workspace()
  const permission = { nativePermission: 'danger-full-access', approvalActor: 'owner' }
  try {
    repo.setSessionPermission(target, 'danger-full-access')
    repo.saveSessionTrigger(target, 'permission-clock', { ...settings, schedule: { kind: 'once', at: 60 } },
      undefined, 100, permission)
    repo.tickSessionTriggers(60_000, ready)
    const first = repo.claim(60_000)!.item
    assert.equal(first.native_permission, 'danger-full-access')
    assert.equal(first.approval_actor, 'owner')
    assert.equal(first.approval_shared, 0)
    repo.settle(target, first.id, { model: 'initial-model', nativeId: 'native-fixture', text: '完成' })
    // 非所有者（或无权限上下文）再次保存时不能沿用原权限。
    repo.saveSessionTrigger(target, 'permission-clock', { ...settings, schedule: { kind: 'once', at: 120 } },
      undefined, 110)
    repo.tickSessionTriggers(120_000, ready)
    const second = repo.claim(120_000)!.item
    assert.equal(second.native_permission, null)
    assert.equal(second.approval_actor, null)
    repo.settle(target, second.id, { model: 'initial-model', text: '完成' })
    // 会话权限已变更时，即使规则仍带着旧上下文也不能沿用。
    repo.setSessionPermission(target, 'read-only')
    repo.saveSessionTrigger(target, 'permission-clock', { ...settings, schedule: { kind: 'once', at: 180 } },
      undefined, 170, permission)
    repo.tickSessionTriggers(180_000, ready)
    const third = repo.claim(180_000)!.item
    assert.equal(third.native_permission, null)
    assert.equal(third.approval_actor, null)
  } finally { repo.close() }
})

test('goal wakes inherit and keep the permission context, replacing an undelivered failed continuation', () => {
  const repo = workspace()
  const permission = { nativePermission: 'danger-full-access', approvalActor: 'owner' }
  const goal = { threadId: 'native-fixture', objective: '推进目标', status: 'active' as const,
    tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0 }
  try {
    repo.setSessionPermission(target, 'danger-full-access')
    // 旧版本留下的失败续跑项会挡住目标唤醒，恢复目标时应由新的续跑取代。
    repo.armGoal(target, 'native-fixture', 100)
    const staleWake = repo.nextGoalWake([])!
    repo.enqueueGoalWake(staleWake, goal, '旧的续跑', 3_000)
    const stale = repo.claim(3_000)!.item
    repo.settle(target, stale.id, { error: 'workspace permission: 旧版会话权限未在接管运行器中开放', uncertain: false })
    assert.equal(repo.nextGoalWake([]), undefined)
    repo.armGoal(target, 'native-fixture', 10_000, permission)
    assert.deepEqual(repo.conversation(target).queue, [])
    const wake = repo.nextGoalWake([])!
    assert.ok(wake)
    repo.enqueueGoalWake(wake, goal, '继续目标', 13_000)
    const first = repo.claim(13_000)!.item
    assert.equal(first.goal, 1)
    assert.equal(first.native_permission, 'danger-full-access')
    assert.equal(first.approval_actor, 'owner')
    repo.settle(target, first.id, { model: 'initial-model', nativeId: 'native-fixture', text: '完成' })
    const next = repo.nextGoalWake([])!
    assert.ok(next)
    repo.enqueueGoalWake(next, goal, '再次继续目标', Date.now() + 3_000)
    const second = repo.claim(Date.now() + 3_000)!.item
    assert.equal(second.native_permission, 'danger-full-access')
    assert.equal(second.approval_actor, 'owner')
  } finally { repo.close() }
})
