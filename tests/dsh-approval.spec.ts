import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Conversation } from '../src/domain.ts'
import { listening } from './peer-fixture.ts'

const model = 'deepseek-v4-flash'
const responseText = 'DSH 审批验证结束'

function streamDsh(res: ServerResponse, tool?: { id: string; name: string; args: object }) {
  const frame = { id: 'dsh-approval-proof', object: 'chat.completion.chunk', model, created: 1 }
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: tool.id, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { role: 'assistant', content: responseText }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
  res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n')
  res.end('data: [DONE]\n\n')
}

test('real DSH requests file approval through ACP and honors a one-shot browser decision', async ({ page }) => {
  await runDshApprovalFixture(page, false)
})

test('hosted DSH honors private and delegated shared approval', async ({ page }) => {
  await runDshApprovalFixture(page, true)
})

async function runDshApprovalFixture(page: Page, hosted: boolean) {
  const cli = process.env.LINGNET_SMOKE_DSH
  test.skip(!cli, 'requires an isolated DeepSeek Harness CLI')
  test.setTimeout(110_000)
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-dsh-approval-'))
  const cwd = join(scratch.path, 'work')
  mkdirSync(cwd)
  const requests: string[] = []
  const remote = createServer(async (req, res) => {
    if (req.url === '/identity') {
      const id = req.headers.cookie?.match(/^test-account=(owner|editor)$/)?.[1]
      if (!id) return res.writeHead(401).end()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id === 'owner' }))
    }
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url !== '/chat/completions' || req.headers.authorization !== 'Bearer local-fixture') return res.writeHead(401).end('{}')
    const messages = JSON.parse(body).messages as { role: string; content: unknown; tool_call_id?: string }[]
    const marker = messages.filter(message => message.role === 'user')
      .map(message => /dsh-proof-(allow|deny|again|edit|shared)/.exec(JSON.stringify(message.content))?.[0]).findLast(Boolean)
    const result = messages.findLast(message => message.role === 'tool' && message.tool_call_id?.startsWith(marker + '-'))
    requests.push(JSON.stringify({ marker, tool: result?.tool_call_id,
      result: result ? JSON.stringify(result.content).slice(0, 240) : undefined }))
    if (!marker || result?.tool_call_id === marker + '-approved') return streamDsh(res)
    const editing = marker === 'dsh-proof-edit'
    const file = join(cwd, (editing ? 'dsh-proof-allow' : marker) + '.txt')
    const name = editing ? 'edit' : 'write'
    const args = editing ? { file_path: file, old_string: 'dsh-proof-allow', new_string: marker } : { file_path: file, content: marker }
    if (!result && editing) return streamDsh(res, { id: marker + '-read', name: 'read', args: { file_path: file } })
    if (!result || result.tool_call_id === marker + '-read') return streamDsh(res, { id: marker + '-baseline', name, args })
    if (result.tool_call_id === marker + '-baseline') {
      return streamDsh(res, { id: marker + '-approved', name, args: { ...args, sandbox_permissions: 'workspace-write',
        justification: '写入隔离测试目录中的文本标记。' } })
    }
    return streamDsh(res)
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  if (!address || typeof address === 'string') throw new Error('fixture endpoint unavailable')
  const endpoint = 'http://127.0.0.1:' + address.port
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: join(scratch.path, 'data'), LINGNET_WORKDIR: cwd, LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
    LINGNET_HOST_VERIFY_URL: hosted ? endpoint + '/identity' : '', LINGNET_HOST_TOOL_APPROVALS: hosted ? '1' : '0',
    LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '', LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
    LINGNET_DSH_HOME: join(scratch.path, 'cli'), LINGNET_DSH_EXECUTABLE: cli, LINGNET_DSH_MODEL: model, LINGNET_DSH_APPROVALS: '1',
    LINGNET_DSH_DISCOVER: '0', LINGNET_DSH_SUPPLIERS: '[]', LINGNET_DSH_ENV_DEEPSEEK_API_KEY: 'local-fixture',
    LINGNET_DSH_ENV_DEEPSEEK_BASE_URL: endpoint, LINGNET_DSH_ENV_DEEPSEEK_SEARCH_BASE_URL: endpoint,
  } })
  const closed = once(server, 'close')
  try {
    const base = await listening(server)
    const session = { ai: 'dsh', id: 'dsh-approval-proof' } as const
    const path = base + '/api/sessions/dsh/' + session.id
    const conversation = async () => (await page.request.get(path)).json() as Promise<Conversation>
    let folder = 'dsh'
    if (hosted) {
      await page.context().addCookies([{ name: 'test-account', value: 'owner', url: base }])
      const group = await page.request.post(base + '/api/folders', { data: { name: 'DSH 私人分组', harness: 'dsh' } })
      expect(group.ok()).toBe(true)
      folder = (await group.json()).id
    }
    const approval = page.getByRole('region', { name: '工具审批' })
    let earlier: string | undefined
    for (const id of ['deny', 'allow', 'again', 'edit']) {
      const marker = 'dsh-proof-' + id
      const target = id === 'deny' ? { draft: { ...session, folder, parent: null } } : { session }
      const delivery = await page.request.post(base + '/api/submissions', { multipart: {
        payload: JSON.stringify({ id, target, text: marker, ...(hosted ? { owner: 'owner', hostToolApproval: true } : {}) }),
      } })
      expect(delivery.ok()).toBe(true)
      if (id === 'deny') await page.goto(base + '/#sessions/dsh/dsh-approval-proof')
      const filename = (id === 'edit' ? 'dsh-proof-allow' : marker) + '.txt'
      await expect(approval).toContainText(filename, { timeout: 40_000 })
      if (earlier) {
        const stale = await page.request.post(path + '/tool-approval/' + earlier, { data: { turnId: id, allow: true } })
        expect(stale.status()).toBe(409)
      }
      earlier = (await conversation()).turn!.approvals![0]!.id
      const file = join(cwd, filename)
      if (id === 'edit') expect(readFileSync(file, 'utf8')).toBe('dsh-proof-allow')
      else expect(existsSync(file)).toBe(false)
      const allow = id === 'allow' || id === 'edit'
      await approval.getByRole('button', { name: allow ? '允许本次' : '拒绝' }).click()
      await expect.poll(async () => (await conversation()).queue.length).toBe(0)
      if (allow) expect(readFileSync(file, 'utf8')).toBe(marker)
      else expect(existsSync(file)).toBe(false)
    }
    if (hosted) {
      const granted = await page.request.put(base + '/api/folders/' + folder + '/permissions', {
        data: { manage: ['owner'], edit: ['editor'], read: [] },
      })
      expect(granted.ok()).toBe(true)
      await page.reload()
      await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
      const shared = await page.request.post(base + '/api/submissions', { multipart: {
        payload: JSON.stringify({ id: 'shared', owner: 'owner', target: { session }, text: 'dsh-proof-shared',
          hostToolApproval: 'shared' }),
      } })
      expect(shared.ok()).toBe(true)
      await expect(approval).toContainText('dsh-proof-shared.txt', { timeout: 40_000 })
      const file = join(cwd, 'dsh-proof-shared.txt')
      expect(existsSync(file)).toBe(false)
      await page.context().addCookies([{ name: 'test-account', value: 'editor', url: base }])
      await page.goto(base + '/?account=editor#sessions/dsh/' + session.id)
      await approval.getByRole('button', { name: '允许本次' }).click()
      await expect.poll(async () => (await conversation()).queue.length).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe('dsh-proof-shared')
    }
  } catch (error) {
    throw new Error('Synthetic model trace: ' + requests.join(' '), { cause: error })
  } finally {
    server.kill()
    await closed
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    scratch.remove()
  }
}
