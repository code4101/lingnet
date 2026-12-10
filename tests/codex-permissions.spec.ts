import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createServer, request as toUpstream } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listening } from './peer-fixture.ts'
import { createClient } from '../src/client.ts'
import type { Session } from '../src/domain.ts'

test('Codex records guidance, holds missing receipts and carries guidance to a new thread', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-guide-'))
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_HOST_VERIFY_URL: '',
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs'),
    LINGNET_RETRY_DELAY_MS: '30', LINGNET_CODEX_STEERING: '1', LINGNET_CODEX_APPROVALS: '0',
    LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    const base = await listening(server)
    const api = createClient(base + '/api')
    const folder = (await api.overview()).folders.find(row => row.harness === 'codex')!
    for (const outcome of ['accepted', 'unknown', 'handoff'] as const) {
      const session = { ai: 'codex', id: 'guide-' + outcome } as const
      const activeId = 'start-' + outcome
      const handoff = outcome === 'handoff'
      const original = handoff ? '等待接替引导' : '等待引导'
      await api.send({ id: activeId, target: { draft: { ...session, folder: folder.id, parent: null } }, text: original, files: [] })
      await expect.poll(async () => (await api.conversation(session)).turn?.steerable).toBe(true)
      if (!handoff) await api.pauseQueue(session, true)
      if (outcome === 'accepted') {
        await api.send({ id: 'reject', target: { session }, text: '拒绝引导', files: [] })
        await expect(api.steerQueued(session, 'reject', 'stale-turn')).rejects.toThrow('暂不能接收引导')
        expect(await api.steerQueued(session, 'reject', activeId)).toEqual({ result: 'rejected' })
        expect((await api.conversation(session)).queue.find(row => row.id === 'reject')?.state).toBe('pending')
      }
      const text = { accepted: '请继续核对', unknown: '回执丢失', handoff: '需要换线程' }[outcome]
      const reply = { accepted: '同轮收到引导', unknown: '原轮完成，回执丢失', handoff: '新线程接替完成' }[outcome]
      const files = outcome !== 'unknown'
        ? [new File([handoff ? '接替附件内容' : '引导附件内容'], 'guide.txt', { type: 'text/plain' })] : []
      await api.send({ id: 'follow-' + outcome, target: { session }, text, files })
      await page.goto(base + '/#sessions/codex/' + session.id)
      const queued = page.locator('.queue-row').filter({ hasText: text })
      await queued.getByRole('button', { name: '引导', exact: true }).click()
      await expect(page.getByText(reply, { exact: true })).toBeVisible()
      await expect(page).toHaveURL(new RegExp('/#sessions/codex/' + session.id + '$'))
      await expect.poll(async () => (await api.conversation(session)).turn, { timeout: 15_000 }).toBeNull()
      const conversation = await api.conversation(session)
      expect(conversation.queuePaused).toBe(!handoff)
      const guides = conversation.messages.filter(message => message.text === text)
      expect(guides).toHaveLength(outcome === 'unknown' ? 0 : 1)
      if (outcome !== 'unknown') expect(guides[0]?.attachments?.[0]?.name).toBe('guide.txt')
      if (handoff) expect(conversation.messages.map(message => message.text)).toEqual([original, text, reply])
      expect(conversation.queue.find(row => row.id === 'follow-' + outcome)?.state).toBe(outcome === 'unknown' ? 'uncertain' : undefined)
    }
  } finally { server.kill(); await closed }
})

test('legacy Codex workspace-write queue items stay queued when the runner disables them on restart', async ({ page }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-sandbox-browser-'))
  const host = createServer((req, res) => {
    if (req.headers.cookie !== 'account=admin') return res.writeHead(401).end()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'admin', name: 'admin', superuser: true }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('缺少宿主测试端点')
  const identityUrl = `http://127.0.0.1:${address.port}/identity`
  let stop: (() => Promise<void>) | undefined
  const log = join(scratch.path, 'launches.jsonl')
  const route = '/#sessions/codex/sandbox-proof'
  const apiPath = '/sessions/codex/sandbox-proof'
  async function start(write: boolean, hosted = false) {
    const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '0',
      LINGNET_PORT: '0', LINGNET_DATA_DIR: hosted ? join(scratch.path, 'hosted') : scratch.path, LINGNET_WORKDIR: scratch.path,
      LINGNET_CODEX_HOME: join(scratch.path, 'isolated-codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'),
      LINGNET_CODEX_ENV_SANDBOX_TEST_LOG: log, LINGNET_CODEX_WORKSPACE_WRITE: write ? '1' : '0',
      LINGNET_HOST_VERIFY_URL: hosted ? identityUrl : '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
      LINGNET_CODEX_DISCOVER: '0', LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
    } })
    const closed = once(server, 'close')
    stop = async () => { server.kill(); await closed }
    const base = await listening(server)
    const request = (path: string, body?: FormData | Record<string, unknown>) =>
      fetch(base + '/api' + path, { method: body ? 'POST' : 'GET', headers: { Cookie: 'account=admin',
        ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined })
    return { base, request }
  }
  try {
    const hosted = await start(true, true)
    const hostFolder = await hosted.request('/folders', { name: '共享权限', harness: 'codex' }).then(response => response.json())
    const overview = await hosted.request('/overview').then(response => response.json())
    expect(overview.codexSandboxes).toEqual(['read-only'])
    const elevated = new FormData()
    elevated.set('payload', JSON.stringify({ id: 'forged-sandbox', owner: 'admin', text: '不允许写入', sandbox: 'workspace-write',
      target: { draft: { ai: 'codex', id: 'sandbox-proof', folder: hostFolder.id, parent: null } } }))
    const denied = await hosted.request('/submissions', elevated)
    expect(denied.status).toBe(403)
    expect((await denied.json()).detail).toContain('工作区写入仅在独立运行模式开放')
    await stop?.()
    const initial = await start(true)
    const folder = await initial.request('/folders', { name: '隔离权限', harness: 'codex' }).then(response => response.json())
    const initialPayload = new FormData()
    initialPayload.set('payload', JSON.stringify({ id: 'sandbox-first', owner: 'admin', text: '默认只读', target: {
      draft: { ai: 'codex', id: 'sandbox-proof', folder: folder.id, parent: null },
    } }))
    expect((await initial.request('/submissions', initialPayload)).status).toBe(200)
    await page.goto(initial.base + route)
    await expect(page.getByText('运行权限核验完成', { exact: true })).toBeVisible()
    // 会话级权限只在接管宿主开放；这里确认输入栏不再有按条权限控件。
    await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
    await fetch(initial.base + '/api/sessions/codex/sandbox-proof/queue/paused', { method: 'PUT',
      headers: { Cookie: 'account=admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ paused: true }) })
    await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible()
    const queued = new FormData()
    queued.set('payload', JSON.stringify({ id: 'sandbox-write', owner: 'admin', text: '保存工作区写入授权',
      sandbox: 'workspace-write', target: { session: { ai: 'codex', id: 'sandbox-proof' } } }))
    expect((await initial.request('/submissions', queued)).status).toBe(200)
    await expect.poll(async () => (await initial.request(apiPath).then(response => response.json())).queue[0]?.sandbox).toBe('workspace-write')
    const first = readFileSync(log, 'utf8')
    expect(JSON.parse(first.trim())).toContain('read-only')
    await stop?.()
    const disabled = await start(false)
    await page.goto(disabled.base + route)
    await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await expect(page.getByText('等待续接：运行权限暂不可用')).toBeVisible()
    const queue = (await disabled.request(apiPath).then(response => response.json())).queue
    expect(queue[0]).toMatchObject({ text: '保存工作区写入授权', state: 'pending', sandbox: 'workspace-write' })
    expect(readFileSync(log, 'utf8')).toBe(first)
  } finally {
    await stop?.()
    host.closeAllConnections()
    await new Promise<void>(resolve => host.close(() => resolve()))
    scratch.remove()
  }
})

test('Codex App Server approvals and questions resolve in the same conversation', async ({ page }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-codex-approval-ui-'))
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs'),
    LINGNET_CODEX_APPROVALS: '1', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    const base = await listening(server)
    const api = createClient(base + '/api')
    const session = { ai: 'codex', id: 'app-server-proof' } as const
    const folder = await api.createFolder('Codex 审批验证', session.ai)
    await api.send({ id: 'approve', target: { draft: { ...session, folder: folder.id, parent: null } }, text: '确认一次读取', files: [] })
    await page.goto(base + '/#sessions/codex/' + session.id)
    const approval = page.getByRole('region', { name: '工具审批' })
    await expect(approval).toContainText('Get-Location')
    const sidebarStatus = async () => (await api.overview()).sessions.find(item => item.id === session.id)?.sidebarState?.waiting
    expect(await sidebarStatus()).toBe(true)
    const first = (await api.conversation(session)).turn!.approvals![0]!.id
    await approval.getByRole('button', { name: '允许本次' }).click()
    await expect(page.getByText('已批准本次', { exact: true })).toBeVisible()
    await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
    await expect.poll(sidebarStatus).toBeUndefined()
    await api.send({ id: 'decline', target: { session }, text: '再次确认一次读取', files: [] })
    await expect(approval).toContainText('Get-Location')
    await expect(api.decideTool(session, 'decline', first, true)).rejects.toThrow('本次工具审批已结束')
    await approval.getByRole('button', { name: '拒绝' }).click()
    await expect(page.getByText('已拒绝本次', { exact: true })).toBeVisible()
    await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
    await api.send({ id: 'patch', target: { session }, text: '检查补丁', files: [] })
    await expect(approval).toContainText('fixture.txt')
    await expect(approval).toContainText('+仅测试改动')
    await approval.getByRole('button', { name: '拒绝' }).click()
    await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
    await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
    await api.send({ id: 'questions', target: { session }, text: '提出问题', files: [], codexPlan: true })
    const questions = page.getByRole('region', { name: '本轮提问' })
    await expect(questions).toContainText('选择颜色')
    expect(await sidebarStatus()).toBe(true)
    const turn = (await api.conversation(session)).turn!
    const request = turn.questionRequests![0]!.id
    await expect(api.answerTool(session, turn.id, request, { color: '伪造选项', note: '测试备注' })).rejects.toThrow('使用可用的选项')
    await page.reload()
    await questions.getByRole('combobox', { name: '选择颜色' }).selectOption({ label: '绿色' })
    await questions.getByRole('combobox', { name: '填写测试备注' }).selectOption({ label: '其他' })
    const secret = questions.getByLabel('填写测试备注（其他）')
    await expect(secret).toHaveAttribute('type', 'password')
    await secret.fill('测试备注')
    await questions.getByRole('button', { name: '提交回答' }).click()
    await expect(page.getByText('已收到本轮回答', { exact: true })).toBeVisible()
    await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
    await expect(api.answerTool(session, turn.id, request, null)).rejects.toThrow('本次提问已结束')
    expect(JSON.stringify(await api.conversation(session))).not.toContain('测试备注')
    await api.send({ id: 'skip', target: { session }, text: '跳过问题', files: [], codexPlan: true })
    await questions.getByRole('button', { name: '跳过提问' }).click()
    await expect(page.getByText('已跳过本轮提问', { exact: true })).toBeVisible()
  } finally {
    server.kill()
    await closed
    scratch.remove()
  }
})

test('hosted Codex binds private approvals and delegates shared decisions to current editors', async ({ page }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-host-codex-ui-'))
  const mount = '/cluster/lingnet-preview'
  let runtime = ''
  let ownerAdmin = true
  const host = createServer((req, res) => {
    const path = new URL(req.url!, 'http://127.0.0.1').pathname
    if (path === '/identity') {
      const actor = req.headers.authorization?.match(/^Bearer (owner|peer|editor|reader|outside)$/)?.[1]
        ?? req.headers.cookie?.match(/(?:^|; )account=(owner|peer|editor|reader|outside)(?:;|$)/)?.[1]
      if (!actor) return res.writeHead(401).end()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id: actor, name: actor, superuser: actor === 'peer' || (actor === 'owner' && ownerAdmin),
      }))
    }
    if (!runtime || (path !== mount && !path.startsWith(mount + '/'))) return res.writeHead(404).end()
    const target = new URL(req.url!, runtime)
    const forward = toUpstream(target, { method: req.method, headers: { ...req.headers, host: target.host } }, upstream => {
      res.writeHead(upstream.statusCode!, upstream.headers)
      upstream.pipe(res)
    })
    forward.on('error', () => res.destroy())
    res.on('close', () => forward.destroy())
    req.pipe(forward)
  }).listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('missing host fixture')
  const origin = `http://127.0.0.1:${address.port}`
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_HOST_VERIFY_URL: origin + '/identity',
    LINGNET_HOST_ORIGIN: origin, LINGNET_MOUNT_PATH: mount, LINGNET_HOST_TOOL_APPROVALS: '1',
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-app-server-fixture.mjs'),
    LINGNET_CODEX_APPROVALS: '1', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]', LINGNET_CODEX_WORKSPACE_WRITE: '1',
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_EFFORTS: 'low,high',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    runtime = await listening(server)
    await hostedCodexBrowser(page, origin + mount, admin => { ownerAdmin = admin })
  } finally {
    server.kill()
    await closed
    host.closeAllConnections()
    await new Promise<void>(done => host.close(() => done()))
    scratch.remove()
  }
})

async function hostedCodexBrowser(page: Page, base: string, setOwnerAdmin: (admin: boolean) => void) {
  const origin = new URL(base).origin
  const request = (actor: string, path: string, method = 'GET', payload?: object) => fetch(base + '/api' + path, {
    method, headers: { Cookie: 'account=' + actor, Origin: origin,
      ...(payload && !(payload instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: payload instanceof FormData ? payload : payload && JSON.stringify(payload),
  })
  const folder = await (await request('owner', '/folders', 'POST', { name: 'Codex 私人分组', harness: 'codex' })).json()
  const session = { ai: 'codex', id: 'host-codex-proof' } as const
  const path = '/sessions/codex/' + session.id
  const draft = { draft: { ...session, folder: folder.id, parent: null } }
  const conversation = async (actor = 'owner') => (await request(actor, path)).json()
  const sidebarSession = async (actor: string, id: string = session.id) =>
    ((await request(actor, '/overview').then(response => response.json())).sessions as Session[]).find(row => row.id === id)
  function submit(actor: string, id: string, options: object, target: object = draft, text = '核对一次读取') {
    const form = new FormData()
    form.set('payload', JSON.stringify({ id, owner: actor, target, text, ...options }))
    return request(actor, '/submissions', 'POST', form)
  }
  expect((await submit('owner', 'invalid-sandbox', { hostToolApproval: true, sandbox: 'workspace-write' })).status).toBe(403)
  expect((await submit('reader', 'invalid-member', { hostToolApproval: true })).status).toBe(403)
  expect((await submit('peer', 'invalid-peer', { hostToolApproval: true })).status).toBe(403)
  expect((await submit('owner', 'approval', { hostToolApproval: true })).status).toBe(200)

  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer owner', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/#sessions/codex/' + session.id)
  const approval = page.getByRole('region', { name: '工具审批' })
  await expect(approval).toContainText('Get-Location')
  const active = (await conversation()).turn
  const approvalPath = path + '/tool-approval/' + active.approvals[0].id
  expect((await conversation('peer')).turn.approvals).toBeUndefined()
  expect((await sidebarSession('owner'))?.sidebarState?.waiting).toBe(true)
  expect(await sidebarSession('peer')).toMatchObject({ status: 'busy' })
  expect((await sidebarSession('peer'))?.sidebarState?.waiting).toBeUndefined()
  expect((await request('peer', approvalPath, 'POST', { turnId: active.id, allow: true })).status).toBe(403)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect(page.getByText('已批准本次', { exact: true })).toBeVisible()
  await expect.poll(async () => (await conversation()).queue.length).toBe(0)

  await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: '会话模型' })).toBeVisible()
  const effort = page.getByRole('combobox', { name: '思考强度', exact: true })
  await expect(effort).toBeVisible()
  if (test.info().project.name === 'desktop') await page.setViewportSize({ width: 960, height: 730 })
  const bar = page.locator('.composer-bar')
  const composerBounds = () => bar.evaluate(node => ({
    width: node.clientWidth, content: node.scrollWidth, height: node.clientHeight,
    send: node.querySelector('button[type=submit]')!.getBoundingClientRect().height,
    controls: [...node.querySelectorAll(':scope > *, .composer-runtime > *')].map(control => ({
      label: control.getAttribute('aria-label') ?? control.className,
      width: control.getBoundingClientRect().width,
      content: control.scrollWidth,
    })).filter(control => control.width > 0),
  }))
  const bounds = await composerBounds()
  expect(bounds.content, JSON.stringify(bounds.controls)).toBe(bounds.width)
  expect(bounds.height).toBe(bounds.send)
  await page.locator('.composer-panel').screenshot({ path: test.info().outputPath('compact-composer.png') })
  const viewport = page.viewportSize()
  if (test.info().project.name === 'phone' && viewport) {
    for (const width of [390, 320]) {
      await page.setViewportSize({ ...viewport, width })
      await expect.poll(async () => {
        const size = await composerBounds()
        return size.content - size.width
      }, { message: `${width}px composer fits its workbench` }).toBe(0)
    }
    await page.setViewportSize(viewport)
  }
  await expect(effort).toHaveCount(1)
  expect((await submit('owner', 'questions', { codexPlan: true }, { session })).status).toBe(200)
  const questions = page.getByRole('region', { name: '本轮提问' })
  await expect(questions).toContainText('选择颜色')
  const waiting = (await conversation()).turn
  const replyPath = path + '/tool-question/' + waiting.questionRequests[0].id
  const answers = { turnId: waiting.id, answers: { color: '绿色', note: '测试备注' } }
  expect((await conversation('peer')).turn.questionRequests).toBeUndefined()
  expect((await request('peer', replyPath, 'POST', answers)).status).toBe(403)
  expect((await request('reader', path)).status).toBe(404)
  expect((await request('owner', '/folders/' + folder.id + '/permissions', 'PUT',
    { manage: ['owner'], edit: [], read: ['reader'] })).status).toBe(409)
  setOwnerAdmin(false)
  expect((await conversation()).turn.questionRequests).toBeUndefined()
  expect((await request('owner', replyPath, 'POST', answers)).status).toBe(403)
  setOwnerAdmin(true)
  await questions.getByRole('combobox', { name: '选择颜色' }).selectOption({ label: '绿色' })
  await questions.getByRole('combobox', { name: '填写测试备注' }).selectOption({ label: '其他' })
  await questions.getByLabel('填写测试备注（其他）').fill('测试备注')
  await questions.getByRole('button', { name: '提交回答' }).click()
  await expect(page.getByText('已收到本轮回答', { exact: true })).toBeVisible()
  expect((await request('owner', replyPath, 'POST', answers)).status).toBe(409)

  const shared = await (await request('owner', '/folders', 'POST', { name: 'Codex 共享分组', harness: 'codex' })).json()
  const grantsPath = '/folders/' + shared.id + '/permissions'
  const grants = { manage: ['owner'], edit: ['editor'], read: ['reader'] }
  expect((await request('owner', grantsPath, 'PUT', grants)).status).toBe(200)
  const sharedId = 'host-codex-shared'
  const sharedPath = '/sessions/codex/' + sharedId
  const sharedDraft = { draft: { ai: 'codex', id: sharedId, folder: shared.id, parent: null } } as const
  expect((await submit('reader', 'shared-reader', { codexPlan: true }, sharedDraft)).status).toBe(403)
  expect((await submit('owner', 'shared-approval', { hostToolApproval: true }, sharedDraft)).status).toBe(403)
  expect((await submit('editor', 'shared-plan', { codexPlan: true }, sharedDraft, '共享组提问')).status).toBe(200)
  const sharedConversation = async (actor: string) => (await request(actor, sharedPath)).json()
  await expect.poll(async () => (await sharedConversation('reader')).turn?.questionRequests?.length).toBe(1)
  expect((await sidebarSession('reader', sharedId))?.sidebarState?.waiting).toBe(true)
  expect(await sidebarSession('outside', sharedId)).toBeUndefined()
  const sharedTurn = (await sharedConversation('reader')).turn
  expect(sharedTurn.approvals ?? []).toHaveLength(0)
  const sharedReply = sharedPath + '/tool-question/' + sharedTurn.questionRequests[0].id
  const sharedAnswers = { ...answers, turnId: sharedTurn.id }
  expect((await request('reader', sharedReply, 'POST', sharedAnswers)).status).toBe(403)
  expect((await request('owner', grantsPath, 'PUT', { manage: ['owner'], edit: [], read: ['reader', 'editor'] })).status).toBe(200)
  expect((await request('editor', sharedReply, 'POST', sharedAnswers)).status).toBe(403)
  expect((await request('owner', grantsPath, 'PUT', grants)).status).toBe(200)

  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer editor', Origin: origin } })).status()).toBe(200)
  // Reopen the hosted page after changing accounts so the prior workspace state is discarded.
  await page.goto(base + '/?account=editor#sessions/codex/' + sharedId)
  await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
  await questions.getByRole('combobox', { name: '选择颜色' }).selectOption({ label: '绿色' })
  await questions.getByRole('combobox', { name: '填写测试备注' }).selectOption({ label: '其他' })
  await questions.getByLabel('填写测试备注（其他）').fill('测试备注')
  await questions.getByRole('button', { name: '提交回答' }).click()
  await expect(page.getByText('已收到本轮回答', { exact: true })).toBeVisible()
  await expect.poll(async () => (await sharedConversation('editor')).queue.length).toBe(0)

  const sharedTarget = { session: { ai: 'codex', id: sharedId } }
  expect((await submit('editor', 'cannot-delegate', { hostToolApproval: 'shared' }, sharedTarget)).status).toBe(403)
  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer owner', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/?account=owner#sessions/codex/' + sharedId)
  expect((await submit('owner', 'shared-delegated', { hostToolApproval: 'shared' }, sharedTarget)).status).toBe(200)
  await expect(approval).toContainText('Get-Location')
  const review = (await sharedConversation('reader')).turn
  const approve = sharedPath + '/tool-approval/' + review.approvals[0].id
  const decision = { turnId: review.id, allow: true }
  expect((await request('outside', sharedPath)).status).toBe(404)
  expect((await request('reader', approve, 'POST', decision)).status).toBe(403)
  expect((await request('owner', grantsPath, 'PUT', { ...grants, edit: [], read: ['reader', 'editor'] })).status).toBe(200)
  expect((await request('editor', approve, 'POST', decision)).status).toBe(403)
  expect((await request('owner', grantsPath, 'PUT', grants)).status).toBe(200)
  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer reader', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/?account=reader#sessions/codex/' + sharedId)
  await expect(approval).toContainText('Get-Location')
  await expect(approval.getByRole('button', { name: '允许本次' })).toHaveCount(0)
  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer editor', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/?account=editor#sessions/codex/' + sharedId)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect(page.getByText('已批准本次', { exact: true })).toBeVisible()
  expect((await request('editor', approve, 'POST', decision)).status).toBe(409)
}
