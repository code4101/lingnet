import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureInboxHeaders, fixtureToken, listening, startPeerFixture } from './peer-fixture.ts'
import { openLegacyPeerTasks, stageLegacyPeerTasks } from '../server/legacy-peer-tasks.ts'
import { stageLegacyPeerTakeover } from '../server/legacy-peer-task-takeover.ts'
import type { PeerTaskStatus } from '../src/peer-directory.ts'

type WireTurn = { id: string; session_id: string; status: PeerTaskStatus; instruction: string
  requester: { id: string; kind: string }; request_type: string; context: { request_id: string }; runtime: string; model: string
  stage_label?: string; result_report?: { final_message: string } }
type WireSession = { id: string; title: string; turns: WireTurn[]; archive_only?: boolean }

test('node task history is readable offline and unfinished rows stay in review', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-node-task-browser-'))
  const archive = join(scratch.path, 'candidate')
  const nodeId = 'task-archive-browser'
  const stamps = { created_at: 1795634000.25, updated_at: 1795634000.25 }
  const summary = { id: 'archive-browser', local_device_id: nodeId, peer_device_id: 'historical-sender',
    peer_name: '旧节点', title: '封存任务', status: 'running', last_turn_id: 'unfinished', ...stamps }
  const finished = stamps.created_at + 2
  const turns = [
    { id: 'done', status: 'completed', stage: 'completed', stage_label: '已完成', instruction: '历史请求',
      started_at: stamps.created_at, heartbeat_at: finished, finished_at: finished, result_report: { final_message: '历史答复' } },
    { id: 'merged', status: 'running', stage: 'running', stage_label: '已并入正在执行的一轮', instruction: '并入的历史补充',
      started_at: stamps.created_at + 1, heartbeat_at: stamps.created_at + 1, finished_at: null, result_report: null,
      error_message: null, context: { merged_into: 'done', request_id: 'historical-merge' } },
    { id: 'unfinished', status: 'running', instruction: '迁移前正在执行', stage_label: '旧节点正在处理' },
  ].map(turn => ({ session_id: summary.id, requester: { id: 'historical-sender' }, context: {},
    runtime: 'codex', model: 'isolated', ...stamps, ...turn }))
  const recent = Array.from({ length: 205 }, (_, index) => ({ ...summary, status: 'completed', last_turn_id: null,
    id: 'recent-' + index, title: '较新任务 ' + index, updated_at: stamps.updated_at + index + 1 }))
  const legacy = createServer((request, response) => {
    const path = request.url?.split('?')[0]
    if (path !== '/api/lingnet/admin/task-export') return response.writeHead(404).end()
    const frames = [{ type: 'header', format: 'lingnet-peer-tasks-v1', node_id: nodeId }, { type: 'session', row: summary },
      ...turns.map(row => ({ type: 'turn', row })), ...recent.map(row => ({ type: 'session', row })).sort((a, b) => a.row.id < b.row.id ? -1 : 1),
      { type: 'end', sessions: recent.length + 1, turns: turns.length }]
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(frames.map(row => JSON.stringify(row) + '\n').join(''))
  })
  legacy.listen(0, '127.0.0.1')
  await once(legacy, 'listening')
  try {
    const address = legacy.address()
    if (!address || typeof address === 'string') throw new Error('缺少旧版隔离地址')
    await stageLegacyPeerTasks(`http://127.0.0.1:${address.port}`, 'fixture-archive-admin', nodeId, archive)
  } finally {
    const stopped = new Promise<void>(resolve => legacy.close(() => resolve()))
    legacy.closeAllConnections()
    await stopped
  }

  const modern = await startPeerFixture(nodeId, false, '', false, undefined, { taskArchive: archive })
  let exposed: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    await page.goto(modern.origin)
    await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
    const directory = page.getByRole('dialog', { name: '节点通讯录' })
    await directory.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await directory.getByRole('button', { name: '打开通讯录' }).click()
    await directory.getByRole('button', { name: '旧节点任务记录' }).click()
    const panel = directory.getByRole('region', { name: '旧节点任务记录' })
    await panel.getByRole('button', { name: '封存任务' }).click()
    await expect(panel.getByText('历史答复', { exact: true })).toBeVisible()
    await expect(panel.getByText('迁移时未结束 · 待核对', { exact: true })).toHaveCount(2)
    await expect(panel.getByRole('button', { name: '取消运行' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '追加任务' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: /打开原网页会话/ })).toHaveCount(0)
    const url = modern.origin + '/api/peer-directory/task-archive'
    expect((await fetch(url, { headers: { Authorization: 'Bearer ' + fixtureToken } })).status).toBe(403)
    expect((await fetch(url, { headers: fixtureInboxHeaders, method: 'POST' })).status).toBe(405)
    await page.route(url + '/' + summary.id, async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), webSessions: [{ ai: 'codex', id: 'workbench' }] } })
    })
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await panel.getByRole('button', { name: '打开原网页会话 · Codex', exact: true }).click()
    await expect(page).toHaveURL(/#sessions\/codex\/workbench$/)
    await expect(directory).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '会话工作台', exact: true })).toBeVisible()
    await page.goto(modern.origin + '/#node')
    await page.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await page.getByRole('button', { name: '打开通讯录' }).click()
    await page.getByRole('button', { name: '旧节点任务记录' }).click()
    const embedded = page.getByRole('region', { name: '旧节点任务记录' })
    await embedded.getByRole('button', { name: '封存任务' }).click()
    await embedded.getByRole('button', { name: '打开原网页会话 · Codex', exact: true }).click()
    await expect(page).toHaveURL(/#sessions\/codex\/workbench$/)
    await expect(page.getByRole('heading', { name: '会话工作台', exact: true })).toBeVisible()
    const peerHeaders = { Authorization: 'Bearer ' + fixtureToken }
    expect((await fetch(modern.origin + '/api/lingnet/sessions', { headers: peerHeaders })).status).toBe(404)
    exposed = await startPeerFixture(nodeId, false, '', false, undefined, { taskArchive: archive, taskArchiveV1: true })
    const device = exposed.origin + '/api/device-agent'
    expect((await fetch(device + '/sessions')).status).toBe(401)
    const pending = await fetch(device + '/turns/unfinished', { headers: peerHeaders }).then(response => response.json())
    expect(pending).toMatchObject({ status: 'running', archive_needs_review: true })
    expect((await fetch(device + '/turns/unfinished?wait=10', { headers: peerHeaders })).status).toBe(409)
    expect((await fetch(device + '/turns/unfinished/cancel', { method: 'POST', headers: peerHeaders })).status).toBe(405)
    const browserNode = await startPeerFixture('archive-browser-reader', false, '', false, undefined, {})
    try {
      await page.goto(browserNode.origin)
      await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
      await directory.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
      await directory.getByRole('button', { name: '打开通讯录' }).click()
      await directory.getByRole('button', { name: '导入配对' }).click()
      await directory.getByLabel('配对配置', { exact: true }).fill(JSON.stringify({
        lingnet: 1, node_id: nodeId, name: '远端历史节点', url: device, token: fixtureToken,
      }))
      await directory.getByRole('button', { name: '保存' }).click()
      await directory.getByRole('button', { name: '节点任务', exact: true }).click()
      const remotePanel = directory.getByRole('region', { name: '节点任务' })
      const recentTask = remotePanel.getByRole('button', { name: '较新任务 204', exact: true })
      await expect(recentTask).toBeVisible()
      await expect(remotePanel.getByRole('button', { name: '新建任务' })).toHaveCount(0)
      await recentTask.click()
      await expect(remotePanel.getByRole('button', { name: '任务列表' })).toBeVisible()
      await expect(remotePanel.getByText('较新任务 204', { exact: true })).toBeVisible()
      await expect(remotePanel.getByRole('button', { name: '追加任务' })).toHaveCount(0)
    } finally { await browserNode.stop() }
    const sealed = await openLegacyPeerTasks(archive)
    try { expect(sealed.evidence.needsReview).toBe(2) }
    finally { sealed.close() }
    await verifyTakeoverReview(page, archive, join(scratch.path, 'takeover'), nodeId, summary.id)
  } finally { await Promise.all([modern.stop(), exposed?.stop()]) }
})

async function verifyTakeoverReview(page: Page, archive: string, destination: string, nodeId: string, sessionId: string) {
  const staged = await stageLegacyPeerTakeover(archive, undefined, destination, true)
  expect(staged).toMatchObject({ sessions: 206, turns: 3, history: 2, needsReview: 1 })
  const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
  const runner = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_DATA_DIR: destination, LINGNET_WORKDIR: destination, LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
      LINGNET_MOUNT_PATH: '', LINGNET_NODE_ID: nodeId, LINGNET_NODE_TOKEN: fixtureToken, LINGNET_PEER_TASKS: '1',
      LINGNET_PEER_TASK_RUNTIMES: 'codex', LINGNET_PEER_TASK_ARCHIVE_DIR: '', LINGNET_PEER_TASK_ARCHIVE_V1: '0',
      LINGNET_CODEX_HOME: destination, LINGNET_CODEX_EXECUTABLE: process.execPath, LINGNET_CODEX_MODEL: 'isolated',
      LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]', LINGNET_CLAUDE_HOME: '', LINGNET_DSH_HOME: '',
    },
  })
  const closed = once(runner, 'close')
  try {
    const base = await listening(runner)
    await page.goto(base + '/#sessions/codex/' + sessionId)
    await expect(page.getByText('历史答复', { exact: true })).toBeVisible()
    await expect(page.getByText('并入的历史补充', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '核对投递' }).click()
    const review = page.getByRole('dialog', { name: '核对投递' })
    await expect(review).toBeVisible()
    const headers = { Authorization: 'Bearer ' + fixtureToken }
    const observed = await (await fetch(base + '/api/lingnet/turns/unfinished', { headers })).json()
    expect(observed).toMatchObject({ id: 'unfinished', stage_label: '待核对', result_report: null })
    const merged = await (await fetch(base + '/api/device-agent/turns/merged?wait=5', { headers })).json()
    expect(merged).toMatchObject({ id: 'merged', status: 'completed', context: { merged_into: 'done' },
      stage_label: '随并入的一轮已完成', result_report: { final_message: '历史答复' } })
    const older = await (await fetch(base + '/api/device-agent/sessions/recent-0', { headers })).json()
    expect(older).toMatchObject({ id: 'recent-0', title: '较新任务 0', turns: [] })
  } finally {
    if (runner.connected) runner.send('shutdown')
    const watchdog = setTimeout(() => runner.kill(), 4000).unref()
    try { await closed } finally { clearTimeout(watchdog) }
  }
}

test('node tasks in the directory recover a missing receipt, append and cancel in the same conversation', async ({ page }) => {
  const sessions: WireSession[] = []
  const submissions: { path: string; body: WireTurn & { title?: string; steer?: boolean } }[] = []
  const remote = createServer(async (request, response) => {
    const path = request.url?.replace('/api/device-agent', '') ?? ''
    const send = (data: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (request.headers.authorization !== 'Bearer ' + fixtureToken) return send({}, 401)
    if (path === '/manifest') return send({ device_id: 'task-fixture', status: 'available',
      capabilities: ['turns', 'cancel', 'runtime_selection', 'steer'] })
    const parts = path.split('/')
    let session = sessions.find(row => row.id === parts[2])
    if (request.method === 'GET') {
      if (path === '/sessions?limit=30') return send({ items: sessions.map(({ turns, ...row }) => ({ ...row, status: turns.at(-1)?.status })) })
      if (session) return send({ ...session, status: session.turns.at(-1)?.status })
    }
    if (request.method === 'POST' && parts[1] === 'sessions') {
      let raw = ''
      for await (const chunk of request) raw += chunk.toString('utf8')
      const body = JSON.parse(raw)
      submissions.push({ path, body })
      const previousSession = sessions.find(row => row.turns.some(turn => turn.context.request_id === body.context.request_id))
      const previous = previousSession?.turns.find(turn => turn.context.request_id === body.context.request_id)
      if (previous) return send(path === '/sessions' ? { ...previousSession, turns: [previous] } : previous)
      if (!session && path === '/sessions') {
        session = { id: 'session-' + (sessions.length + 1), title: body.title ?? body.instruction, turns: [] }
        sessions.push(session)
      }
      if (!session) return send({}, 404)
      const status = body.instruction === '读取隔离状态' ? 'completed' : 'running'
      const turn: WireTurn = { ...body, id: 'turn-' + (session.turns.length + 1), session_id: session.id, status,
        runtime: body.runtime ?? 'codex', model: body.model ?? 'fixture-model',
        ...(status === 'completed' ? { result_report: { final_message: '隔离回执' } } : {}) }
      session.turns.push(turn)
      return send(path === '/sessions' ? { ...session, turns: [turn] } : turn)
    }
    if (request.method === 'POST' && parts[1] === 'turns' && parts[3] === 'cancel') {
      const turn = sessions.flatMap(row => row.turns).find(row => row.id === parts[2])
      if (!turn) return send({}, 404)
      turn.status = 'failed'
      turn.stage_label = '已取消'
      return send(turn)
    }
    return send({}, 404)
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  if (!address || typeof address === 'string') throw new Error('缺少隔离节点地址')
  let source: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    source = await startPeerFixture('browser-task-source', false, '', false, undefined, {})
    await page.goto(source.origin)
    const openDirectory = async () => {
      await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '节点通讯录' })
      await dialog.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
      await dialog.getByRole('button', { name: '打开通讯录' }).click()
      return dialog
    }
    const directory = await openDirectory()
    await directory.getByRole('button', { name: '导入配对' }).click()
    await directory.getByLabel('配对配置', { exact: true }).fill(JSON.stringify({
      lingnet: 1, node_id: 'task-fixture', name: '验收节点', url: `http://127.0.0.1:${address.port}/api/device-agent`, token: fixtureToken,
    }))
    await directory.getByRole('button', { name: '保存' }).click()
    const tasks = directory.getByRole('region', { name: '节点任务' })
    const openTasks = () => directory.getByRole('button', { name: '节点任务', exact: true }).click()
    await openTasks()
    await expect(tasks.getByText('暂无任务')).toBeVisible()

    const posting = '**/api/peer-directory/*/tasks'
    let drop = true
    await page.route(posting, async route => {
      if (drop && route.request().method() === 'POST') {
        drop = false
        const receipt = await route.fetch()
        expect(receipt.ok()).toBe(true)
        return route.abort()
      }
      return route.continue()
    })
    const submit = async () => {
      await tasks.getByRole('button', { name: '新建任务' }).click()
      await tasks.getByLabel('任务标题').fill('浏览器节点验证')
      await tasks.getByLabel('任务说明').fill('读取隔离状态')
      await tasks.getByLabel('任务类型').selectOption('diagnose')
      await tasks.getByText('运行器与模型').click()
      await tasks.getByLabel('运行器', { exact: true }).fill('codex')
      await tasks.getByLabel('模型', { exact: true }).fill('scope-fixture')
      await tasks.getByRole('button', { name: '提交任务' }).click()
    }
    await submit()
    await expect(tasks.getByRole('alert')).toBeVisible()
    expect(sessions).toHaveLength(1)
    await page.reload()
    await openDirectory()
    await openTasks()
    await expect(tasks.getByRole('button', { name: '浏览器节点验证' })).toBeVisible()
    await submit()
    await expect(tasks.getByText('隔离回执', { exact: true })).toBeVisible()
    expect(submissions[1]?.body).toEqual(submissions[0]?.body)
    expect(submissions[0]?.body.runtime).toBe('codex')
    expect(submissions[0]?.body.model).toBe('scope-fixture')
    expect(submissions[0]?.body.requester.kind).toBe('user')
    expect(sessions[0]?.turns).toHaveLength(1)

    await tasks.getByRole('button', { name: '追加任务' }).click()
    await tasks.getByLabel('任务说明').fill('继续等待核验')
    await tasks.getByRole('button', { name: '提交任务' }).click()
    await expect(tasks.getByText('运行中')).toBeVisible()
    expect(submissions[2]?.path).toBe('/sessions/session-1/turns')
    await tasks.getByRole('button', { name: '取消运行 继续等待核验' }).click()
    await expect(tasks.getByText('已取消')).toBeVisible()
    await tasks.getByRole('button', { name: '追加任务' }).click()
    await tasks.getByLabel('任务说明').fill('自动刷新核验')
    await tasks.getByRole('button', { name: '提交任务' }).click()
    await expect(tasks.getByText('运行中')).toBeVisible()
    const autoTurn = sessions[0]?.turns[2]
    if (!autoTurn) throw new Error('自动刷新轮次未落盘')
    autoTurn.status = 'completed'
    autoTurn.result_report = { final_message: '刷新后回执' }
    await expect(tasks.getByText('刷新后回执')).toBeVisible()
    await tasks.getByRole('button', { name: '任务列表' }).click()
    await tasks.getByRole('button', { name: '浏览器节点验证' }).click()
    await expect(tasks.getByText('隔离回执', { exact: true })).toBeVisible()
    await expect(tasks.getByText('已取消')).toBeVisible()
    expect(sessions).toHaveLength(1)
    const peers = await fetch(source.origin + '/api/peer-directory', { headers: fixtureInboxHeaders }).then(result => result.json())
    const protectedPath = source.origin + '/api/peer-directory/' + peers.peers[0].id + '/tasks'
    expect((await fetch(protectedPath, { headers: { Authorization: 'Bearer ' + fixtureToken } })).status).toBe(403)
    expect((await fetch(protectedPath, { method: 'POST', body: '{}' })).status).toBe(403)
    expect(JSON.stringify(await fetch(protectedPath, { headers: fixtureInboxHeaders }).then(result => result.json()))).not.toContain(fixtureToken)
    sessions.push({ id: 'mixed-archive', title: '接待端上的封存会话', turns: [], archive_only: true })
    await tasks.getByRole('button', { name: '任务列表' }).click()
    await tasks.getByRole('button', { name: '接待端上的封存会话' }).click()
    await expect(tasks.getByText('接待端上的封存会话', { exact: true })).toBeVisible()
    await expect(tasks.getByRole('button', { name: '追加任务' })).toHaveCount(0)
  } finally {
    const closed = new Promise<void>(resolve => remote.close(() => resolve()))
    remote.closeAllConnections()
    await Promise.all([closed, source?.stop()])
  }
})
