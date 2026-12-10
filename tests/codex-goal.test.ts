import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { codexGoalControl } from '../server/codex-goal.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { createClient } from '../src/client.ts'
import type { ThreadGoal } from '../src/goal.ts'
import { listening } from './peer-fixture.ts'

const goal: ThreadGoal = { threadId: 'codex-approved-thread', objective: '完成原来的目标', status: 'active',
  tokenBudget: 400, tokensUsed: 87, timeUsedSeconds: 17, createdAt: 300, updatedAt: 301 }

test('Goal control rejects a response from another native thread', async () => {
  await assert.rejects(codexGoalControl(async () => ({ goal: { ...goal, threadId: 'foreign' } }), goal.threadId)(), { status: 502 })
})

async function startGoalServer(scratch: string, goalFile: string, memory: boolean, workdir = scratch) {
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: memory ? '1' : '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch, LINGNET_WORKDIR: workdir, LINGNET_PORT: '0', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '', LINGNET_CODEX_STEERING: '1', LINGNET_CODEX_DISCOVER: '0',
    LINGNET_CODEX_HOME: join(workdir, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'gpt-5.4', LINGNET_CODEX_ENV_GOAL_TEST_FILE: goalFile, LINGNET_CLAUDE_HOME: '',
    LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const stopped = once(child, 'close')
  const origin = await listening(child)
  return { origin, api: createClient(origin + '/api'),
    async stop() { child.kill(); await stopped } }
}

async function waitFor(check: () => Promise<unknown>, timeout = 4_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(25)
  }
  assert.fail('未观察到目标会话状态')
}

test('controls preserve native progress and remain available in the archive', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-goal-api-'))
  const goalFile = join(scratch.path, 'goal.json')
  await writeFile(goalFile, JSON.stringify(goal))
  const service = await startGoalServer(scratch.path, goalFile, true)
  try {
    const { api } = service
    const target = { ai: 'codex', id: 'goal-fixture' } as const
    const heading = () => api.conversation(target)
    await api.send({ id: 'goal-work', target: { draft: { ...target, folder: 'default', parent: null } }, text: '等待目标控制', files: [] })
    await waitFor(async () => (await heading()).goalAvailable)
    const ownerUrl = service.origin + '/api/sessions/codex/' + target.id + '/execution-owner'
    const owner = await fetch(ownerUrl)
    assert.equal(owner.status, 200)
    const { pid } = await owner.json()
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    process.kill(pid, 0)
    assert.deepEqual(await api.goal(target), { goal })
    assert.deepEqual(await api.controlGoal(target, 'pause'), { goal: { ...goal, status: 'paused' } })
    assert.ok((await heading()).turn)
    await assert.rejects(api.controlGoal(target, 'resume'), { status: 409 })
    assert.equal((await api.controlGoal(target, 'clear')).goal, null)
    await waitFor(async () => !(await heading()).turn)
    assert.equal((await fetch(ownerUrl)).status, 404)
    assert.deepEqual((await heading()).messages.map(row => row.text), ['等待目标控制', '目标清除后本轮正常结束'])
    assert.equal((await api.goal(target)).goal, null)
    await writeFile(goalFile, JSON.stringify({ ...goal, status: 'paused' }))
    assert.deepEqual((await api.controlGoal(target, 'resume')).goal, goal)
    assert.equal((await heading()).turn, null)
    await api.archive(target)
    assert.deepEqual(await api.goal(target), { goal })
    assert.equal((await api.controlGoal(target, 'clear')).goal, null)
    assert.equal((await heading()).session.archived, true)
  } finally { await service.stop() }
})

test('an armed Goal survives restart, yields to queued input, and repeats on the original thread until complete', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-goal-schedule-'))
  const goalFile = join(scratch.path, 'goal.json')
  await writeFile(goalFile, JSON.stringify({ ...goal, status: 'paused' }))
  const target = { ai: 'codex', id: 'goal-schedule' } as const
  let service = await startGoalServer(scratch.path, goalFile, false)
  const heading = () => service.api.conversation(target)
  const replies = async () => (await heading()).messages.filter(message => message.role === 'assistant').map(row => row.text)
  try {
    await service.api.send({ id: 'first', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '建立续跑线程', files: [] })
    await waitFor(async () => (await replies()).includes('原生线程已保存'))
    await service.api.pauseQueue(target, true)
    await service.api.send({ id: 'before-goal', target: { session: target }, text: '普通消息先发', files: [] })
    assert.equal((await service.api.controlGoal(target, 'resume')).goal?.status, 'active')
    await service.stop()
    service = await startGoalServer(scratch.path, goalFile, false)
    await delay(2_150)
    assert.deepEqual(await replies(), ['原生线程已保存'])
    assert.equal((await heading()).queuePaused, true)
    await service.api.pauseQueue(target, false)
    await waitFor(async () => (await replies()).includes('目标续跑轮次 2'), 8_000)
    await delay(2_150)
    assert.deepEqual(await replies(), ['原生线程已保存', '普通消息已完成', '目标续跑轮次 1', '目标续跑轮次 2'])
    assert.deepEqual(await service.api.goal(target), { goal: { ...goal, tokensUsed: 89, status: 'complete' } })
  } finally { await service.stop() }
})

test('restoring a backup holds Goal dispatch until Codex confirms an explicit resume', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-goal-restore-'))
  const goalFile = join(scratch.path, 'goal.json')
  const target = { ai: 'codex', id: 'goal-restore' } as const
  await writeFile(goalFile, JSON.stringify({ ...goal, status: 'paused' }))
  const original = await startGoalServer(scratch.path, goalFile, false)
  try {
    await original.api.send({ id: 'initial', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '建立续跑线程', files: [] })
    await waitFor(async () => (await original.api.conversation(target)).messages.some(row => row.text === '原生线程已保存'))
    await original.api.pauseQueue(target, true)
    assert.equal((await original.api.controlGoal(target, 'resume')).goal?.status, 'active')
  } finally { await original.stop() }

  const db = new DatabaseSync(join(scratch.path, databaseName('native')))
  try { db.exec('ALTER TABLE goal_wakes DROP COLUMN held') } finally { db.close() }
  const backup = join(scratch.path, 'backup')
  const workspace = join(scratch.path, 'restored')
  assert.equal((await backupWorkspace('native', scratch.path, backup)).counts.goal_wakes, 1)
  assert.equal((await restoreWorkspace(backup, workspace)).counts.goal_wakes, 1)

  const restored = await startGoalServer(workspace, goalFile, false, scratch.path)
  try {
    await restored.api.pauseQueue(target, false)
    assert.deepEqual(await restored.api.goal(target), { goal, continuationHeld: true })
    await writeFile(goalFile, JSON.stringify({ ...goal, threadId: 'foreign' }))
    await assert.rejects(restored.api.controlGoal(target, 'resume'), { status: 502 })
    await writeFile(goalFile, JSON.stringify(goal))
    await delay(2_150)
    const held = await restored.api.conversation(target)
    assert.deepEqual(held.queue, [])
    assert.deepEqual(held.messages.map(row => row.text), ['建立续跑线程', '原生线程已保存'])
    assert.deepEqual(await restored.api.goal(target), { goal, continuationHeld: true })
    assert.deepEqual(await restored.api.controlGoal(target, 'resume'), { goal })
    await waitFor(async () => {
      const current = await restored.api.conversation(target)
      assert.equal(current.queue.find(row => row.state === 'failed' || row.state === 'uncertain')?.error, undefined)
      return current.messages.some(row => row.text === '目标续跑轮次 1')
    })
  } finally { await restored.stop() }
})

test('an interrupted Goal delivery requires reconciliation and is never automatically replayed', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-goal-interrupt-'))
  const goalFile = join(scratch.path, 'goal.json')
  await writeFile(goalFile, JSON.stringify({ ...goal, status: 'paused', holdContinuation: true }))
  const target = { ai: 'codex', id: 'goal-interrupt' } as const
  let service = await startGoalServer(scratch.path, goalFile, false)
  const heading = () => service.api.conversation(target)
  try {
    await service.api.send({ id: 'first', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '建立续跑线程', files: [] })
    await waitFor(async () => (await heading()).messages.some(row => row.text === '原生线程已保存'))
    await service.api.controlGoal(target, 'resume')
    await waitFor(async () => (await heading()).queue.some(row => row.goalContinuation && row.state === 'running') &&
      !!(await heading()).turn?.steerable)
    await service.stop()
    service = await startGoalServer(scratch.path, goalFile, false)
    const conversation = await heading()
    assert.equal(conversation.turn, null)
    const [pending] = conversation.queue
    assert.ok(pending?.goalContinuation)
    assert.equal(pending.state, 'uncertain')
    assert.deepEqual(pending.deliveryEvidence?.decisions, ['discard'])
    await service.api.reconcileDelivery(target, pending.id, 'discard', pending.deliveryEvidence!.revision, '隔离重启回归')
    await delay(2_150)
    assert.deepEqual((await heading()).queue, [])
    assert.equal((await heading()).messages.filter(row => row.text.startsWith('Continue working toward')).length, 1)
  } finally { await service.stop() }
})
