import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request as toUpstream } from 'node:http'
import { createInterface } from 'node:readline'
import { openFolderSettings, openSidebarMenu } from './context-menu.ts'

test('host login isolates folder grants, private cards, archived sessions and attachments', async ({ page, context, isMobile }, info) => {
  const accounts = new Set(['manager', 'editor', 'reader', 'outsider'])
  const mount = '/cluster/lingnet-preview'
  let hostDown = false
  let runtime: string | undefined
  let servingCandidate = false
  const ownerLookups: string[][] = []
  const host = createServer((request, response) => {
    const path = new URL(request.url!, 'http://127.0.0.1').pathname
    if (path === '/cluster/lingnet' || ((path === mount || path.startsWith(mount + '/')) && !servingCandidate)) {
      response.writeHead(200, { 'Content-Type': 'text/plain' }).end('legacy route')
      return
    }
    if ((path === mount || path.startsWith(mount + '/')) && runtime) {
      const target = new URL(request.url!, runtime)
      const stream = toUpstream(target, { method: request.method, headers: { ...request.headers, host: target.host } }, incoming => {
        response.writeHead(incoming.statusCode!, incoming.headers)
        incoming.pipe(response)
      })
      stream.on('error', () => { if (!response.headersSent) response.writeHead(503); response.end() })
      response.on('close', () => stream.destroy())
      request.pipe(stream)
      return
    }
    if (path !== '/identity' && path !== '/identity/folder-owners') { response.writeHead(404).end(); return }
    const bearer = request.headers.authorization?.match(/^Bearer (\w+)$/)?.[1]
    const id = bearer ?? request.headers.cookie?.match(/(?:^|; )test-session=([^;]+)/)?.[1]
    if (hostDown) { response.writeHead(503).end(); return }
    if (!id || !accounts.has(id)) { response.writeHead(401).end(); return }
    if (path === '/identity/folder-owners') {
      ownerLookups.push((new URL(request.url!, 'http://127.0.0.1').searchParams.get('ids') ?? '').split(','))
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ names: { manager: '托管组主', outsider: '其他账号' } }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: false }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('missing host fixture address')
  const hostBase = `http://127.0.0.1:${address.port}`
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_NATIVE: '0', LINGNET_LEGACY_URL: '', LINGNET_RECOVERY: '0',
    LINGNET_HOST_VERIFY_URL: hostBase + '/identity', LINGNET_HOST_ORIGIN: hostBase, LINGNET_MOUNT_PATH: mount,
  } })
  const exited = once(child, 'close')
  try {
    const output = createInterface({ input: child.stdout })
    let port: string | undefined
    for await (const line of output) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    runtime = `http://127.0.0.1:${port}`
    const base = hostBase + mount
    expect(await fetch(base).then(response => response.text())).toBe('legacy route')
    servingCandidate = true
    expect(await fetch(hostBase + '/cluster/lingnet').then(response => response.text())).toBe('legacy route')
    expect((await fetch(runtime + '/api/health')).status).toBe(404)
    expect((await fetch(runtime + mount + '-other/api/health')).status).toBe(404)
    const redirect = await fetch(base + '?check=1', { redirect: 'manual' })
    expect(redirect.status).toBe(308)
    expect(redirect.headers.get('location')).toBe(mount + '/?check=1')
    const api = (id: string, path: string, init?: RequestInit) => {
      const headers = new Headers({ Origin: hostBase })
      new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
      if (id) headers.set('cookie', `test-session=${id}`)
      return fetch(base + '/api' + path, { ...init, headers })
    }
    const json = (method: string, data: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    expect((await api('', '/overview', { headers: { 'X-User-Id': 'manager' } })).status).toBe(401)
    expect((await api('manager', '/overview', { headers: { Origin: 'http://127.0.0.1:1' } })).status).toBe(403)
    hostDown = true
    expect((await api('manager', '/overview')).status).toBe(503)
    hostDown = false

    expect((await fetch(base + '/api/folders', { method: 'POST', headers: { Cookie: 'test-session=manager' }, body: '{}' })).status).toBe(403)
    const sessionBridge = base + '/api/host-session'
    const browserLogin = (id: string, origin = hostBase) => context.request.post(sessionBridge,
      { headers: { Authorization: 'Bearer ' + id, Origin: origin } })
    expect((await browserLogin('manager', 'http://127.0.0.1:1')).status()).toBe(403)
    expect((await browserLogin('unauthorized')).status()).toBe(401)
    const login = await browserLogin('manager')
    expect(login.status()).toBe(200)
    const cookie = (await context.cookies()).find(item => item.httpOnly && item.path === mount + '/')!
    expect(cookie).toBeTruthy()
    expect(cookie.value).not.toContain('manager')
    await page.goto(base)
    await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: '新建分组' }).click()
    await page.getByRole('textbox', { name: '分组名称' }).fill('授权隔离验收')
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await openFolderSettings(page, page.getByRole('region', { name: '授权隔离验收', exact: true }), isMobile)
    await page.getByRole('button', { name: '分组权限', exact: true }).click()
    await expect(page.getByRole('textbox', { name: '管理', exact: true })).toHaveValue('manager')
    await page.getByRole('textbox', { name: '编辑', exact: true }).fill('editor')
    await page.getByRole('textbox', { name: '只读', exact: true }).fill('reader')
    await page.screenshot({ path: info.outputPath('folder-sharing.png'), animations: 'disabled' })
    await page.getByRole('button', { name: '保存权限' }).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    const readerView = await (await api('reader', '/overview')).json()
    const group = readerView.folders.find((item: { name: string }) => item.name === '授权隔离验收')
    expect(group).toMatchObject({ permission: 'read', writable: false, owner: 'manager' })
    const folder = `/folders/${group.id}`
    expect((await api('editor', folder + '/permissions')).status).toBe(403)
    expect((await api('editor', folder, json('PATCH', { name: '越权改名' }))).status).toBe(403)
    expect((await api('outsider', '/overview').then(response => response.json())).folders).toEqual([])
    expect(await api('outsider', '/folder-owners').then(response => response.json())).toEqual({})
    expect(await api('reader', '/folder-owners').then(response => response.json())).toEqual({ manager: '托管组主' })
    expect(ownerLookups.at(-1)).toEqual(['manager'])

    const session = { ai: 'codex', id: 'host-scope-proof' }
    const endpoint = '/sessions/codex/host-scope-proof'
    function submission(owner: string) {
      const data = new FormData()
      data.set('payload', JSON.stringify({ id: 'private-send', owner, target: { draft: { ...session, folder: group.id, parent: null } }, text: '授权消息' }))
      data.set('files', new File(['isolated attachment'], 'scope.txt', { type: 'text/plain' }))
      return { method: 'POST', body: data }
    }
    expect((await api('reader', '/submissions', submission('reader'))).status).toBe(403)
    expect((await api('editor', '/submissions', submission('manager'))).status).toBe(401)
    expect((await api('editor', '/submissions', submission('editor'))).ok).toBe(true)
    await expect.poll(async () => (await api('reader', endpoint).then(response => response.json())).messages.length).toBe(2)
    const conversation = await api('reader', endpoint).then(response => response.json())
    const file = `/attachments/${conversation.messages[0].attachments[0].id}`
    expect(await api('reader', file).then(response => response.text())).toBe('isolated attachment')
    expect((await api('outsider', file)).status).toBe(404)
    expect((await api('outsider', endpoint)).status).toBe(404)
    const head = { method: 'HEAD' }
    const readable = await api('reader', endpoint, head)
    expect(readable.status).toBe(204)
    expect(readable.headers.get('x-lingnet-session-probe')).toBe('1')
    expect(readable.headers.get('cache-control')).toBe('no-store')
    expect(await readable.text()).toBe('')
    for (const [account, path, expected] of [
      ['outsider', endpoint, 404], ['reader', endpoint + '-missing', 404], ['', endpoint, 401],
    ] as const) expect((await api(account, path, head)).status).toBe(expected)
    expect((await api('reader', endpoint, json('PATCH', { name: '越权改名' }))).status).toBe(403)
    expect((await api('reader', endpoint + '/queue/paused', json('PUT', { paused: true }))).status).toBe(403)
    const comments = `${endpoint}/comments/${conversation.messages[0].id}`
    expect((await api('editor', comments, json('POST', { remark: '同组可读的评论', tag: '核验' }))).status).toBe(201)
    expect((await api('reader', comments, json('POST', { remark: '读者尝试修改' }))).status).toBe(403)
    expect((await api('outsider', comments)).status).toBe(404)

    const memo = await api('reader', endpoint + '/memos', json('POST', { text: '只读账号自己的备忘' })).then(response => response.json())
    expect((await api('editor', `${endpoint}/memos/${memo.id}`, json('PUT', { text: '越权编辑' }))).status).toBe(404)
    expect((await api('editor', endpoint).then(response => response.json())).memos).toEqual([])
    expect((await api('reader', endpoint).then(response => response.json())).memos).toEqual([memo])

    expect((await browserLogin('reader')).status()).toBe(200)
    expect((await fetch(base + '/api/overview', { headers: { Cookie: `${cookie.name}=${cookie.value}` } })).status).toBe(401)
    await page.goto(`${base}/#sessions/codex/${session.id}`)
    await page.reload()
    await expect(page.locator('article').getByText('授权消息', { exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    const openSidebar = async () => {
      if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    }
    const shared = sidebar.getByRole('region', { name: '托管组主/授权隔离验收', exact: true })
    const picker = page.getByRole('dialog', { name: '显示分组' })
    const choice = picker.getByRole('group', { name: '托管组主' }).getByRole('checkbox', { name: '授权隔离验收' })
    const openPicker = async () => {
      await openSidebar()
      await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: /^显示分组/ }).click()
    }
    await openPicker()
    await expect(shared).toHaveCount(0)
    await expect(choice).not.toBeChecked()
    await choice.check()
    await picker.getByRole('button', { name: '完成' }).click()
    await expect(shared.getByRole('button', { name: /托管组主\/授权隔离验收/ })).toHaveAccessibleDescription('只读')
    await expect(shared.getByRole('link', { name: /授权消息/ })).toBeVisible()
    expect((await browserLogin('editor')).status()).toBe(200)
    await page.reload()
    await expect(page.locator('article').getByText('授权消息', { exact: true })).toBeVisible()
    await openPicker()
    await expect(choice).not.toBeChecked()
    await picker.getByRole('button', { name: '完成' }).click()
    await expect(shared).toHaveCount(0)
    expect((await browserLogin('reader')).status()).toBe(200)
    await page.reload()
    await expect(page.locator('article').getByText('授权消息', { exact: true })).toBeVisible()
    await openSidebar()
    await expect(shared).toBeVisible()
    if (isMobile) await sidebar.getByRole('button', { name: '关闭工具' }).click()
    await page.locator('article.message.user').hover()
    await page.locator('article.message.user').getByRole('button', { name: '消息评论' }).click()
    const commentDialog = page.getByRole('dialog', { name: '消息评论' })
    await expect(commentDialog.getByText('同组可读的评论')).toBeVisible()
    await expect(commentDialog.getByRole('button', { name: '添加评论' })).toHaveCount(0)
    expect((await api('manager', folder + '/permissions', json('PUT', { manage: ['manager'], edit: ['editor'], read: [] }))).ok).toBe(true)
    await expect(page.getByText('授权消息', { exact: true })).toHaveCount(0)
    await expect(commentDialog).toHaveCount(0)
    expect((await api('reader', comments)).status).toBe(404)
    expect((await api('reader', file)).status).toBe(404)
    expect((await api('reader', endpoint, head)).status).toBe(404)
    expect((await api('editor', endpoint + '/archive', { method: 'POST' })).ok).toBe(true)
    expect((await api('manager', endpoint, head)).status).toBe(204)
    expect((await api('reader', '/archive?q=host-scope-proof').then(response => response.json())).sessions).toEqual([])
    expect((await api('manager', '/archive?q=host-scope-proof').then(response => response.json())).sessions).toHaveLength(1)
    servingCandidate = false
    expect(await fetch(base).then(response => response.text())).toBe('legacy route')
    expect(await fetch(hostBase + '/cluster/lingnet').then(response => response.text())).toBe('legacy route')
    servingCandidate = true
    const resumed = await api('manager', endpoint).then(response => response.json())
    expect(resumed.messages).toHaveLength(2)
    expect(resumed.queue).toEqual([])
    const viewerCookie = (await context.cookies()).find(item => item.name === cookie.name)!
    const events = await fetch(base + '/api/events', {
      headers: { Cookie: `${viewerCookie.name}=${viewerCookie.value}` }, signal: AbortSignal.timeout(6000),
    })
    const stream = events.body!.getReader()
    const ready = await stream.read()
    expect(Buffer.from(ready.value!).toString()).toContain('"type":"ready"')
    expect((await context.request.delete(sessionBridge, { headers: { Origin: hostBase } })).status()).toBe(200)
    expect((await stream.read()).done).toBe(true)
    expect((await context.request.get(base + '/api/overview')).status()).toBe(401)
  } finally {
    child.kill()
    await exited
    host.closeAllConnections()
    await new Promise<void>(resolve => host.close(() => resolve()))
  }
})
