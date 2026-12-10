import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as toUpstream, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { listening } from './peer-fixture.ts'
import { createClient } from '../src/client.ts'
import { NativeRunner } from '../server/harness.ts'

async function sendClaude(res: ServerResponse, marker?: string, path?: string, answer = '本轮已结束', finish?: Promise<void>,
  tool = 'Write', input: object = { file_path: path, content: marker }) {
  const stop = marker ? 'tool_use' : 'end_turn'
  const block = marker ? { type: 'tool_use', id: 'toolu_' + marker, name: tool, input: {} } : { type: 'text', text: '' }
  const delta = marker
    ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
    : { type: 'text_delta', text: answer }
  const events = [
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [],
      model: 'claude-sonnet-4-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    if (finish && event.type === 'message_start') await finish
  }
  res.end()
}

test('real Claude CLI waits for a one-shot browser decision before writing a file', async ({ page }) => {
  await runApprovalFixture(page, false)
})

test('hosted Claude keeps private approval and accepts a delegated shared decision', async ({ page }) => {
  await runApprovalFixture(page, true)
})

test('real Claude appends queued prompts and carries confirmed guidance to a fresh thread', async ({ page }) => {
  await runApprovalFixture(page, false, true)
})

async function runApprovalFixture(page: Page, hosted: boolean, steering = false) {
  const cli = process.env.LINGNET_SMOKE_CLAUDE
  test.skip(!cli, 'requires an isolated Claude CLI executable')
  test.setTimeout(90_000)
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-claude-approval-'))
  const cwd = join(scratch.path, 'workspace')
  const home = join(scratch.path, 'home')
  const mcpPython = hosted ? process.env.LINGNET_SMOKE_LINGNET_PYTHON : undefined
  const mcpToken = 'lingnet-test-claude-mcp-loopback-token'
  mkdirSync(cwd)
  mkdirSync(home)
  if (hosted) {
    const skill = join(scratch.path, 'claude', 'skills', 'compat-fixture')
    mkdirSync(skill, { recursive: true })
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: compat-fixture\ndescription: Claudecode compatibility fixture skill\n---\nFixture only.\n')
  }
  let ownerAdmin = true
  const mount = hosted ? '/cluster/lingnet-preview' : ''
  let runtime = ''
  const prompts: string[] = []
  let releaseOriginal = () => {}
  let releaseFirstGuide = () => {}
  let releaseRolloverOriginal = () => {}
  const originalGate = new Promise<void>(resolve => { releaseOriginal = resolve })
  const firstGuideGate = new Promise<void>(resolve => { releaseFirstGuide = resolve })
  const rolloverGate = new Promise<void>(resolve => { releaseRolloverOriginal = resolve })
  const remote = createServer(async (req, res) => {
    const path = new URL(req.url ?? '', 'http://127.0.0.1').pathname
    if (mount && runtime && (path === mount || path.startsWith(mount + '/'))) {
      const target = new URL(req.url!, runtime)
      const request = toUpstream(target, { method: req.method, headers: { ...req.headers, host: target.host } }, response => {
        res.writeHead(response.statusCode!, response.headers)
        response.pipe(res)
      })
      request.on('error', () => res.destroy())
      res.on('close', () => request.destroy())
      req.pipe(request)
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    if (path === '/identity') {
      const id = req.headers.authorization?.match(/^Bearer (owner|peer|reader|editor)$/)?.[1]
        ?? req.headers.cookie?.match(/(?:^|; )test-account=(owner|peer|reader|editor)(?:;|$)/)?.[1]
      if (!id) return res.writeHead(401).end()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id, name: id, superuser: id === 'peer' || (id === 'owner' && ownerAdmin),
      }))
    }
    if (mcpPython && path === '/claude-mcp') {
      if (req.headers.authorization !== 'Bearer ' + mcpToken) return res.writeHead(403).end()
      const config = JSON.stringify({ lingnet: { command: mcpPython,
        args: ['-m', 'lingnet.mcp', '--data-dir', join(scratch.path, 'peer')], env: { LINGNET_TRACE: '{}' } } })
      return res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(config) }).end(config)
    }
    if (!path.endsWith('/messages') || req.headers['x-api-key'] !== 'synthetic') return res.writeHead(404).end()
    const request = JSON.parse(body)
    const content = request.messages?.at(-1)?.content
    const latest = typeof content === 'string' ? content : (content ?? [])
      .filter((block: { type?: string }) => block.type === 'text').map((block: { text: string }) => block.text).join('\n')
    if (steering) {
      prompts.push(JSON.stringify(request.messages))
      if (latest.includes('【已送达的后续引导】')) return sendClaude(res, undefined, undefined, 'Claude 接替完成')
      if (latest.includes('接替使用新数据')) {
        return res.writeHead(400, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Session not found' } }))
      }
      if (latest.includes('开始接替测试')) return sendClaude(res, undefined, undefined, '初始数据已核对', rolloverGate)
      if (latest.includes('补充第二条')) return sendClaude(res, undefined, undefined, '已回答第二条')
      if (latest.includes('补充第一条')) return sendClaude(res, undefined, undefined, '已回答第一条', firstGuideGate)
      await originalGate
      return sendClaude(res, undefined, undefined, '已回答原请求')
    }
    if (hosted) {
      const result = (Array.isArray(content) ? content : []).find((part: { type?: string; tool_use_id?: string }) =>
        part.type === 'tool_result' && ['toolu_hosted-command', 'toolu_hosted-mcp', 'toolu_hosted-skill', 'toolu_hosted-read'].includes(part.tool_use_id ?? ''))
      if (result?.tool_use_id === 'toolu_hosted-command') return sendClaude(res, undefined, undefined,
        !result.is_error && JSON.stringify(result.content).includes('lingnet-shell-ok') ? '已执行验证命令' : '验证命令执行失败')
      if (result?.tool_use_id === 'toolu_hosted-mcp') return sendClaude(res, undefined, undefined,
        !result.is_error ? '已读取隔离设备列表' : '设备列表读取失败')
      if (result?.tool_use_id === 'toolu_hosted-skill') return sendClaude(res, undefined, undefined,
        !result.is_error ? '已加载测试技能' : '测试技能加载失败 ' + JSON.stringify(result.content))
      if (result?.tool_use_id === 'toolu_hosted-read') return sendClaude(res, undefined, undefined,
        !result.is_error && JSON.stringify(result.content).includes('approval-fixture-allow') ? '已读到测试文件' : '读取测试文件失败')
      if (latest.includes('approval-fixture-read')) {
        return request.tools?.some((entry: { name: string }) => entry.name === 'Read')
          ? sendClaude(res, 'hosted-read', undefined, undefined, undefined, 'Read', { file_path: join(cwd, 'approval-fixture-allow.txt') })
          : sendClaude(res, undefined, undefined, '读文件工具不可用')
      }
      if (latest.includes('approval-fixture-skill')) {
        return request.tools?.some((entry: { name: string }) => entry.name === 'Skill')
          ? sendClaude(res, 'hosted-skill', undefined, undefined, undefined, 'Skill', { skill: 'compat-fixture' })
          : sendClaude(res, undefined, undefined, '技能工具不可用')
      }
      if (mcpPython && latest.includes('approval-fixture-mcp')) {
        const tool = 'mcp__lingnet__list_peers'
        return request.tools?.some((entry: { name: string }) => entry.name === tool)
          ? sendClaude(res, 'hosted-mcp', undefined, undefined, undefined, tool, {})
          : sendClaude(res, undefined, undefined, '灵网 MCP 不可用')
      }
      if (latest.includes('approval-fixture-shell')) {
        const shell = request.tools?.find((entry: { name: string }) => ['Bash', 'PowerShell'].includes(entry.name))?.name
        return shell ? sendClaude(res, 'hosted-command', undefined, undefined, undefined, shell, { command: 'echo lingnet-shell-ok' })
          : sendClaude(res, undefined, undefined, '命令工具不可用')
      }
    }
    const marker = /approval-fixture-(deny|allow|stop|restart|shared|owner)/.exec(latest)?.[0]
    const offersWrite = request.tools?.some((tool: { name?: string }) => tool.name === 'Write')
    if (marker === 'approval-fixture-deny' && !offersWrite) prompts.push(JSON.stringify(request.system ?? ''))
    const completed = marker && request.messages.some(({ content }: { content: unknown }) => Array.isArray(content)
      && content.some(block => block?.type === 'tool_result' && block.tool_use_id === 'toolu_' + marker))
    sendClaude(res, offersWrite && !completed ? marker : undefined, marker && join(cwd, marker + '.txt'))
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const addr = remote.address()
  if (!addr || typeof addr === 'string') throw new Error('fixture endpoint unavailable')
  const origin = `http://127.0.0.1:${addr.port}`
  const env = {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: cwd, LINGNET_HOST_ORIGIN: hosted ? origin : '',
    LINGNET_HOST_VERIFY_URL: hosted ? origin + '/identity' : '',
    LINGNET_HOST_TOOL_APPROVALS: hosted ? '1' : '0',
    LINGNET_MOUNT_PATH: mount, LINGNET_CODEX_HOME: hosted ? join(scratch.path, 'codex') : '',
    LINGNET_CODEX_EXECUTABLE: hosted ? process.execPath : '', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_APPROVALS: '0',
    LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    LINGNET_CLAUDE_HOME: join(scratch.path, 'claude'), LINGNET_CLAUDE_EXECUTABLE: cli,
    LINGNET_CLAUDE_STEERING: steering ? '1' : '0', LINGNET_RETRY_DELAY_MS: steering ? '30' : '60000',
    LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_MODEL: 'claude-sonnet-4-6', LINGNET_CLAUDE_SUPPLIERS: '[]',
    LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL: `http://127.0.0.1:${addr.port}`, LINGNET_CLAUDE_ENV_ANTHROPIC_API_KEY: 'synthetic',
    LINGNET_CLAUDE_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', LINGNET_CLAUDE_ENV_HOME: home, LINGNET_CLAUDE_ENV_USERPROFILE: home,
    ...(mcpPython ? { LINGNET_LEGACY_SUPPLIER_URL: origin + '/supplier', LINGNET_LEGACY_SUPPLIER_TOKEN: mcpToken } : {}),
  }
  let server: ReturnType<typeof spawn> | undefined
  let close: Promise<unknown> | undefined
  async function start(enabled: boolean) {
    server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...env, LINGNET_CLAUDE_APPROVALS: enabled ? '1' : '0' } })
    close = once(server, 'close')
    runtime = await listening(server)
    return hosted ? origin + mount : runtime
  }
  try {
    const base = await start(!steering)
    if (steering) {
      await verifyClaudeSteering(page, base, prompts, releaseOriginal, releaseFirstGuide)
      await verifyClaudeHandoff(page, base, prompts, releaseRolloverOriginal)
      return
    }
    if (hosted) {
      await verifyHostedDecisions(page, base, cwd, prompts, admin => { ownerAdmin = admin }, !!mcpPython)
      const runner = new NativeRunner(scratch.path, { ...env, LINGNET_CLAUDE_HOME: join(scratch.path, 'original-claude') })
      const original = { ai: 'claude-code' as const, cwd, signal: AbortSignal.timeout(20_000),
        ownerNativePermission: { ai: 'claude-code', mode: 'bypassPermissions' } as const, delta() {} }
      const first = await runner.run({ ...original, prompt: 'approval-fixture-owner' })
      const resumed = await runner.run({ ...original, prompt: '原生续聊', nativeId: first.nativeId })
      expect(readFileSync(join(cwd, 'approval-fixture-owner.txt'), 'utf8')).toBe('approval-fixture-owner')
      expect(first.nativeId).toBeTruthy()
      expect(resumed.nativeId).toBe(first.nativeId)
      return
    }
    await verifyDecisions(page, base, cwd)
    const api = createClient(base + '/api')
    const restart = { ai: 'claude-code', id: 'approval-restart' } as const
    await api.send({ id: 'restart', text: 'approval-fixture-restart', files: [],
      target: { draft: { ...restart, folder: 'claude', parent: null } } })
    await expect.poll(async () => (await api.conversation(restart)).turn?.approvals?.length).toBe(1)
    const pending = (await api.conversation(restart)).turn!.approvals![0]!
    server?.kill()
    await close
    const disabled = createClient(await start(false) + '/api')
    await expect.poll(async () => (await disabled.conversation(restart)).queue[0]?.error).toContain('运行权限暂不可用')
    await expect(disabled.decideTool(restart, 'restart', pending.id, true)).rejects.toThrow('本次工具审批已结束')
    expect(existsSync(join(cwd, 'approval-fixture-restart.txt'))).toBe(false)
  } finally {
    releaseOriginal()
    releaseFirstGuide()
    server?.kill()
    await close
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    for (let attempt = 0;; attempt++) {
      try { scratch.remove(); break } catch (error) {
        if (attempt === 4 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await delay(200 * (attempt + 1))
      }
    }
  }
}

async function verifyClaudeSteering(page: Page, base: string, prompts: string[], releaseOriginal: () => void, releaseFirst: () => void) {
  const api = createClient(base + '/api')
  const session = { ai: 'claude-code', id: 'claude-steering-proof' } as const
  await api.send({ id: 'original', text: '开始核对', files: [], target: { draft: { ...session, folder: 'claude', parent: null } } })
  await expect.poll(() => prompts.length).toBe(1)
  await expect.poll(async () => (await api.conversation(session)).turn?.steerable).toBe(true)
  await api.pauseQueue(session, true)
  await api.send({ id: 'first-guide', text: '补充第一条', target: { session },
    files: [new File(['真实引导附件'], 'guide.txt', { type: 'text/plain' })] })
  await page.goto(base + '/#sessions/claude-code/' + session.id)
  await page.locator('.queue-row').filter({ hasText: '补充第一条' }).getByRole('button', { name: '引导', exact: true }).click()
  await expect.poll(async () => (await api.conversation(session)).queue.find(row => row.id === 'first-guide')?.state).toBe('uncertain')
  releaseOriginal()
  await expect.poll(async () => (await api.conversation(session)).messages.some(row => row.id === 'first-guide')).toBe(true)
  expect((await api.conversation(session)).turn?.id).toBe('original')
  expect(prompts[1]).toContain('开始核对')
  expect(prompts[1]).toContain('真实引导附件')

  await api.send({ id: 'second-guide', text: '补充第二条', files: [], target: { session } })
  const ack = api.steerQueued(session, 'second-guide', 'original')
  const handled = ack.catch(error => ({ error }))
  await expect.poll(async () => (await api.conversation(session)).queue.find(row => row.id === 'second-guide')?.state).toBe('uncertain')
  releaseFirst()
  expect(await handled).toEqual({ result: 'accepted' })
  await expect.poll(async () => (await api.conversation(session)).turn).toBeNull()
  const done = await api.conversation(session)
  expect(done.queuePaused).toBe(true)
  expect(done.queue).toEqual([])
  expect(done.messages.map(row => row.text)).toEqual(['开始核对', '补充第一条', '补充第二条', '已回答原请求\n\n已回答第一条\n\n已回答第二条'])
  expect(done.messages[1]?.attachments?.[0]?.name).toBe('guide.txt')
  expect(done.messages.at(-1)?.usage).toMatchObject({ input: 60, output: 24 })
}

async function verifyClaudeHandoff(page: Page, base: string, prompts: string[], releaseOriginal: () => void) {
  const api = createClient(base + '/api')
  const session = { ai: 'claude-code', id: 'claude-steering-handoff' } as const
  const route = '/#sessions/claude-code/' + session.id
  const original = '开始接替测试'
  const text = '接替使用新数据'
  await api.send({ id: 'handoff-original', text: original, target: { draft: { ...session, folder: 'claude', parent: null } },
    files: [new File(['Claude 原始数据'], 'initial.txt', { type: 'text/plain' })] })
  try {
    await expect.poll(() => prompts.some(prompt => prompt.includes(original))).toBe(true)
    await expect.poll(async () => (await api.conversation(session)).turn?.steerable).toBe(true)
    await api.send({ id: 'handoff-guide', text, target: { session },
      files: [new File(['Claude 接替数据'], 'updated.txt', { type: 'text/plain' })] })
    await page.goto(base + route)
    await page.locator('.queue-row').filter({ hasText: text }).getByRole('button', { name: '引导', exact: true }).click()
    await expect.poll(async () => (await api.conversation(session)).queue.find(row => row.id === 'handoff-guide')?.state).toBe('uncertain')
  } finally { releaseOriginal() }
  await expect(page.getByText('Claude 接替完成', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page).toHaveURL(base + route)
  await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
  const done = await api.conversation(session)
  expect(done.queue).toEqual([])
  expect(done.messages.map(row => row.text)).toEqual([original, text, 'Claude 接替完成'])
  const handoff = prompts.find(prompt => prompt.includes('【已送达的后续引导】'))
  expect(handoff).toContain(original)
  expect(handoff).toContain(text)
  expect(handoff).toContain('Claude 原始数据')
  expect(handoff).toContain('Claude 接替数据')
}

async function verifyDecisions(page: Page, base: string, cwd: string) {
  const api = createClient(base + '/api')
  const session = { ai: 'claude-code', id: 'approval-proof' } as const
  await api.send({ id: 'deny', text: 'approval-fixture-deny', files: [],
    target: { draft: { ...session, folder: 'claude', parent: null } } })
  await page.goto(base + '/#sessions/claude-code/approval-proof')
  const approval = page.getByRole('region', { name: '工具审批' })
  await expect(approval).toContainText('approval-fixture-deny.txt', { timeout: 25_000 })
  const first = (await api.conversation(session)).turn!.approvals![0]!
  await page.reload()
  await expect(approval).toContainText('approval-fixture-deny.txt')
  expect(existsSync(join(cwd, 'approval-fixture-deny.txt'))).toBe(false)
  await approval.getByRole('button', { name: '拒绝' }).click()
  await expect(page.getByText('本轮已结束', { exact: true })).toBeVisible()
  await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
  expect(existsSync(join(cwd, 'approval-fixture-deny.txt'))).toBe(false)

  await api.send({ id: 'allow', text: 'approval-fixture-allow', files: [], target: { session } })
  await expect(approval).toContainText('approval-fixture-allow.txt', { timeout: 25_000 })
  await expect(api.decideTool(session, 'allow', first.id, true)).rejects.toThrow('本次工具审批已结束')
  expect(existsSync(join(cwd, 'approval-fixture-allow.txt'))).toBe(false)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
  expect(readFileSync(join(cwd, 'approval-fixture-allow.txt'), 'utf8')).toBe('approval-fixture-allow')

  await api.send({ id: 'stop', text: 'approval-fixture-stop', files: [], target: { session } })
  await expect(approval).toContainText('approval-fixture-stop.txt', { timeout: 25_000 })
  const last = (await api.conversation(session)).turn!.approvals![0]!
  await page.getByRole('button', { name: '停止', exact: true }).click()
  await expect(approval).toHaveCount(0)
  await expect(api.decideTool(session, 'stop', last.id, true)).rejects.toThrow('本次工具审批已结束')
  expect(existsSync(join(cwd, 'approval-fixture-stop.txt'))).toBe(false)
}

async function verifyHostedDecisions(page: Page, base: string, cwd: string, prompts: string[], setOwnerAdmin: (admin: boolean) => void,
  verifyMcp: boolean) {
  const origin = new URL(base).origin
  const request = (actor: string, path: string, method = 'GET', body?: object) => fetch(base + '/api' + path, {
    method, headers: { Cookie: 'test-account=' + actor, Origin: origin,
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: body instanceof FormData ? body : body && JSON.stringify(body),
  })
  const session = { ai: 'claude-code', id: 'hosted-approval' } as const
  const path = '/sessions/claude-code/' + session.id
  const group = await (await request('owner', '/folders', 'POST', { name: '私人审批', harness: 'codex' })).json()
  expect(group).toMatchObject({ harness: 'codex' })
  const overview = await (await request('owner', '/overview')).json()
  expect(overview.hostToolApprovalRuntimes).toEqual(['claude-code'])
  expect(overview.folders.find((folder: { id: string }) => folder.id === group.id)?.hostToolApproval).toBe(true)
  const other = await (await request('peer', '/folders', 'POST', { name: '另一个分组', harness: session.ai })).json()
  const shared = await (await request('reader', '/folders', 'POST', { name: '普通账号分组', harness: session.ai })).json()
  function submit(actor: string, target: object, hostToolApproval?: boolean) {
    const form = new FormData()
    form.set('payload', JSON.stringify({ id: 'hosted-seed-' + actor, owner: actor, target, text: 'approval-fixture-deny', hostToolApproval }))
    return request(actor, '/submissions', 'POST', form)
  }
  const draft = { draft: { ...session, name: '审批回归', folder: group.id, parent: null } }
  expect((await submit('reader', { draft: { ...draft.draft, folder: shared.id } }, true)).status).toBe(403)
  expect((await submit('owner', draft)).status).toBe(200)
  const conversation = async (actor = 'owner') => (await request(actor, path)).json()
  await expect.poll(async () => (await conversation()).queue.length).toBe(0)
  expect(prompts.some(prompt => prompt.includes('本轮未启用工具'))).toBe(true)
  expect(existsSync(join(cwd, 'approval-fixture-deny.txt'))).toBe(false)
  expect((await submit('peer', { session }, true)).status).toBe(403)

  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer owner', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/#sessions/claude-code/' + session.id)
  await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
  const approvalSend = (id: string, text: string, shared = false) => {
    const form = new FormData()
    form.set('payload', JSON.stringify({ id, owner: 'owner', target: { session }, text,
      hostToolApproval: shared ? 'shared' : true }))
    return request('owner', '/submissions', 'POST', form)
  }
  expect((await approvalSend('owner-allow', 'approval-fixture-allow')).status).toBe(200)
  const approval = page.getByRole('region', { name: '工具审批' })
  await expect(approval).toContainText('approval-fixture-allow.txt', { timeout: 25_000 })
  const turn = (await conversation()).turn
  const decision = path + '/tool-approval/' + turn.approvals[0].id
  const allow = { turnId: turn.id, allow: true }
  expect((await conversation('peer')).turn.approvals).toBeUndefined()
  expect((await request('reader', path)).status).toBe(404)
  expect((await request('peer', decision, 'POST', allow)).status).toBe(403)
  const grants = { manage: ['owner'], edit: [], read: ['reader'] }
  const permissions = '/folders/' + group.id + '/permissions'
  expect((await request('owner', permissions, 'PUT', grants)).status).toBe(409)
  // 审批进行中也能随时移组，移组不改变本次审批的归属。
  expect((await request('peer', path + '/placement', 'PUT', { sourceFolder: group.id, folder: other.id,
    parent: null, relative: null, after: true })).status).toBe(200)
  expect((await request('peer', path + '/placement', 'PUT', { sourceFolder: other.id, folder: group.id,
    parent: null, relative: null, after: true })).status).toBe(200)
  setOwnerAdmin(false)
  expect((await conversation()).turn.approvals).toBeUndefined()
  expect((await request('owner', decision, 'POST', allow)).status).toBe(403)
  setOwnerAdmin(true)

  const file = join(cwd, 'approval-fixture-allow.txt')
  expect(existsSync(file)).toBe(false)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect.poll(async () => (await conversation()).queue.length, { timeout: 20_000 }).toBe(0)
  expect(readFileSync(file, 'utf8')).toBe('approval-fixture-allow')
  expect((await request('owner', permissions, 'PUT', { ...grants, edit: ['editor'] })).status).toBe(200)
  await page.reload()
  expect((await approvalSend('owner-shared', 'approval-fixture-shared', true)).status).toBe(200)
  await expect(approval).toContainText('approval-fixture-shared.txt', { timeout: 25_000 })
  const pending = (await conversation('reader')).turn
  const sharedFile = join(cwd, 'approval-fixture-shared.txt')
  expect(existsSync(sharedFile)).toBe(false)
  expect((await request('reader', path + '/tool-approval/' + pending.approvals[0].id,
    'POST', { turnId: pending.id, allow: true })).status).toBe(403)
  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer editor', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/?account=editor#sessions/claude-code/' + session.id)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect.poll(async () => (await conversation('editor')).queue.length, { timeout: 20_000 }).toBe(0)
  expect(readFileSync(sharedFile, 'utf8')).toBe('approval-fixture-shared')

  expect((await page.context().request.post(base + '/api/host-session',
    { headers: { Authorization: 'Bearer owner', Origin: origin } })).status()).toBe(200)
  await page.goto(base + '/#sessions/claude-code/' + session.id)
  expect((await approvalSend('owner-read', 'approval-fixture-read')).status).toBe(200)
  await expect(approval).toContainText('approval-fixture-allow.txt')
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect(page.getByText('已读到测试文件', { exact: true })).toBeVisible()

  expect((await approvalSend('owner-shell', 'approval-fixture-shell')).status).toBe(200)
  await expect(approval).toContainText('lingnet-shell-ok')
  const shellTurn = (await conversation()).turn
  expect((await conversation('editor')).turn.approvals).toEqual([])
  expect((await request('editor', path + '/tool-approval/' + shellTurn.approvals[0].id,
    'POST', { turnId: shellTurn.id, allow: true })).status).toBe(403)
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect(page.getByText('已执行验证命令', { exact: true })).toBeVisible()
  if (verifyMcp) {
    expect((await approvalSend('owner-mcp', 'approval-fixture-mcp')).status).toBe(200)
    await expect(approval).toContainText('mcp__lingnet__list_peers')
    await approval.getByRole('button', { name: '允许本次' }).click()
    await expect(page.getByText('已读取隔离设备列表', { exact: true })).toBeVisible()
  }
  expect((await approvalSend('owner-skill', 'approval-fixture-skill')).status).toBe(200)
  await expect(approval).toContainText('compat-fixture')
  await approval.getByRole('button', { name: '允许本次' }).click()
  await expect(page.getByText('已加载测试技能', { exact: true })).toBeVisible()
}
