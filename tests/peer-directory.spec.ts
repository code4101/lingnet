import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { createServer, request as forwardRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureInboxHeaders, fixtureToken, startPeerFixture } from './peer-fixture.ts'
import { sendPeerText } from '../server/peer-client.ts'
import { stageLegacyPeerHistory } from '../server/legacy-peer-history.ts'
import { startRestartFixture } from './service-restart-fixture.ts'

test('the device settings deep link edits the local profile and reveals the credential on request', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-inbox-settings-'))
  const inbox = join(scratch.path, '收件')
  const share = join(scratch.path, '测试共享')
  mkdirSync(share)
  writeFileSync(join(share, '测试.txt'), '测试正文')
  const node = await startPeerFixture('browser-device-settings', false, '', false, undefined, {})
  try {
    await page.goto(node.origin + '/#node')
    await expect(page.getByRole('heading', { name: '设备设置' })).toBeVisible()
    await page.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await page.getByRole('button', { name: '打开通讯录' }).click()
    const section = page.getByRole('region', { name: '本机设置' })
    await expect(section.getByLabel('本机节点令牌')).not.toContainText(fixtureToken)
    await section.getByRole('button', { name: '显示', exact: true }).click()
    await expect(section.getByLabel('本机节点令牌')).toHaveText(fixtureToken)
    await section.getByRole('button', { name: '隐藏', exact: true }).click()
    await expect(section.getByLabel('本机节点令牌')).not.toContainText(fixtureToken)
    await section.getByLabel('节点名称').fill('隔离设备新名称')
    await section.getByLabel('对外地址').fill('https://device.example.test')
    await section.getByLabel('共享目录').fill(share)
    await expect(section.getByRole('switch', { name: '系统通知' })).toBeChecked()
    await expect(section.getByText('当前宿主不提供系统通知')).toBeVisible()
    await section.getByRole('switch', { name: '系统通知' }).click()
    await section.getByText('更多设置', { exact: true }).click()
    await section.getByLabel('设备职责').fill('手机与桌面的设置回归')
    await section.getByLabel('无输出超时（秒）').fill('120')
    await section.getByRole('combobox', { name: '角色', exact: true }).selectOption('secretary')
    await section.getByLabel('角色补充').fill('隔离角色补充')
    await section.getByLabel('收件目录').fill(inbox)
    const api = node.origin + '/api/peer-directory/device'
    const device = async () => (await page.request.get(api, { headers: fixtureInboxHeaders })).json()
    const baseline = await device()
    const concurrent = await page.request.put(api, { headers: fixtureInboxHeaders, data: {
      expectedRevision: baseline.revision, changes: { endpoint: 'https://other.example.test' },
    } })
    expect(concurrent.ok()).toBeTruthy()
    const reception = section.getByRole('switch', { name: '接待其他设备' })
    await expect(reception).toHaveAccessibleDescription('本机尚未配置接待运行器')
    await reception.click()
    await expect(section.getByRole('alert')).toContainText('设备设置已更新')
    await expect(reception).toBeChecked()
    await section.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(section.getByText('https://other.example.test/api/lingnet', { exact: true })).toBeVisible()
    await expect(section.getByLabel('对外地址')).toHaveValue('https://device.example.test')
    await expect(section.getByLabel('节点名称')).toHaveValue('隔离设备新名称')
    await reception.click()
    await expect(section.getByText('已暂停接待')).toBeVisible()
    await expect(reception).not.toBeChecked()
    await expect(reception).toBeDisabled()
    const paused = await device()
    expect(paused.config).toEqual({ ...baseline.config, endpoint: 'https://other.example.test/api/lingnet', acceptTasks: false })
    await expect(section.getByLabel('设备职责')).toHaveValue('手机与桌面的设置回归')
    await section.getByRole('button', { name: '保存设备设置' }).click()
    await expect(section.getByRole('status')).toHaveText('已保存设备设置')
    await expect(section.getByText('已暂停接待')).toBeVisible()
    await expect(section.getByLabel('对外地址')).toHaveValue('https://device.example.test/api/lingnet')
    await expect(section.getByText('https://device.example.test/api/lingnet', { exact: true })).toBeVisible()
    await page.reload()
    await page.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await page.getByRole('button', { name: '打开通讯录' }).click()
    await expect(section.getByLabel('节点名称')).toHaveValue('隔离设备新名称')
    await expect(section.getByLabel('共享目录')).toHaveValue(share)
    await expect(section.getByRole('switch', { name: '文件共享' })).toBeChecked()
    for (const alias of ['lingnet', 'device-agent']) {
      const response = await page.request.post(node.origin + `/api/${alias}/files/pack`, {
        headers: { 'X-Device-Token': fixtureToken }, data: { path: share },
      })
      expect(response.ok()).toBeTruthy()
      const info = await response.json()
      expect(info.name).toBe('测试共享')
      expect(info.sha256).toMatch(/^[a-f0-9]{64}$/)
    }
    await expect(section.getByRole('switch', { name: '接待其他设备' })).not.toBeChecked()
    await expect(section.getByRole('switch', { name: '系统通知' })).not.toBeChecked()
    await section.getByText('更多设置', { exact: true }).click()
    await expect(section.getByLabel('无输出超时（秒）')).toHaveValue('120')
    await expect(section.getByRole('combobox', { name: '角色', exact: true })).toHaveValue('secretary')
    await expect(section.getByLabel('角色补充')).toHaveValue('隔离角色补充')
    await expect(section.getByLabel('收件目录')).toHaveValue(inbox)
    await page.getByRole('button', { name: '返回会话' }).click()
    await expect(page).toHaveURL(/#sessions$/)
  } finally { await node.stop() }
})

test('device settings reconnect after replacing the managed service process', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-restart-'))
  const node = await startRestartFixture(join(scratch.path, 'data'))
  try {
    await page.goto(node.origin + '/#node')
    const admin = fixtureInboxHeaders.Authorization.slice(7)
    await page.getByLabel('收件管理令牌').fill(admin)
    await page.getByRole('button', { name: '打开通讯录' }).click()
    const settings = page.getByRole('region', { name: '本机设置' })
    const restart = settings.getByRole('button', { name: '重启服务' })
    await expect(restart).toBeEnabled()
    const service = async () => (await (await page.request.get(node.origin + '/api/peer-directory/device',
      { headers: fixtureInboxHeaders })).json()).service
    const first = await service()
    await restart.click()
    await expect(restart).toBeDisabled()
    await expect(settings.getByText('灵网服务已重新连接')).toBeVisible()
    await expect(restart).toBeEnabled()
    expect((await service()).pid).not.toBe(first.pid)
    await expect(page).toHaveURL(/#node$/)
  } finally { await node.stop() }
})

test('pairing uses the requested clipboard action and masks a pasted token when editing', async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 780 })
  const receiver = await startPeerFixture('clipboard-receiver', false)
  let sender: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    sender = await startPeerFixture('clipboard-sender', false, '', false, undefined, {
      publicUrl: 'https://sender.example.test/api/lingnet',
    })
    await page.addInitScript(() => {
      const fixture = { text: 'ordinary clipboard content', readBlocked: false, written: [] as string[] }
      Reflect.set(window, 'clipboardFixture', fixture)
      Object.defineProperty(navigator, 'clipboard', { value: {
        readText: async () => {
          if (fixture.readBlocked) throw new DOMException('Fixture clipboard denied', 'NotAllowedError')
          return fixture.text
        },
        writeText: async (value: string) => { fixture.written.push(value) },
      } })
    })
    const imported: unknown[] = []
    page.on('request', request => {
      if (request.url().endsWith('/peer-directory/import') && request.method() === 'POST') imported.push(request.postDataJSON())
    })
    const setClipboard = (value: string) => page.evaluate(value => { Reflect.get(window, 'clipboardFixture').text = value }, value)
    const copied = () => page.evaluate<string[]>(() => Reflect.get(window, 'clipboardFixture').written)
    await page.goto(sender.origin)
    await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '节点通讯录' })
    await dialog.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await dialog.getByRole('button', { name: '打开通讯录' }).click()
    const importButton = dialog.getByRole('button', { name: '导入配对' })
    const manual = dialog.getByLabel('配对配置', { exact: true })
    await importButton.click()
    await expect(manual).toBeVisible()
    await expect(manual).toHaveValue('')
    expect(imported).toEqual([])
    await dialog.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => { Reflect.get(window, 'clipboardFixture').readBlocked = true })
    await importButton.click()
    await expect(manual).toBeVisible()
    expect(imported).toEqual([])
    await dialog.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => { Reflect.get(window, 'clipboardFixture').readBlocked = false })
    const url = receiver.origin + '/api/device-agent'
    const config = JSON.stringify({ lingnet: 1, node_id: 'clipboard-receiver', name: '剪贴板测试节点', url, token: fixtureToken })
    await setClipboard(config)
    await importButton.click()
    const row = dialog.getByRole('listitem').filter({ hasText: '剪贴板测试节点' })
    await expect(row.getByRole('button', { name: '检查 剪贴板测试节点 连通性' })).toHaveText('降级')
    await expect(manual).toHaveCount(0)
    await expect(dialog.getByText(fixtureToken)).toHaveCount(0)
    expect(imported).toEqual([{ config }])

    const connection = url + '#' + fixtureToken
    await setClipboard(connection)
    await importButton.click()
    await expect(row).toHaveCount(1)
    await expect.poll(() => imported.length).toBe(2)
    await expect(importButton).toBeEnabled()
    expect(imported).toEqual([{ config }, { config: connection }])
    await row.getByRole('button', { name: '编辑' }).click()
    const address = dialog.getByLabel('节点地址')
    await address.evaluate((element, text) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', text)
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, connection)
    await expect(address).toHaveValue(url)
    const secret = dialog.getByLabel('新节点令牌')
    await expect(secret).toHaveAttribute('type', 'password')
    await expect(secret).toHaveValue(fixtureToken)
    await dialog.getByRole('button', { name: '保存' }).click()
    await expect(secret).toHaveCount(0)

    const copy = dialog.getByRole('button', { name: '复制本机配置' })
    await copy.click()
    await expect(dialog.getByText('已复制本机配置（含令牌，只发给自己的设备）', { exact: true })).toBeVisible()
    const first = await copied()
    expect(first).toHaveLength(1)
    const exported = JSON.parse(first[0]!)
    expect(exported).toMatchObject({ lingnet: 1, node_id: 'clipboard-sender', url: 'https://sender.example.test/api/lingnet' })
    expect(exported.token).toBe(fixtureToken)
    await expect(dialog.getByLabel('本机配对配置')).toHaveCount(0)

    let unblock!: () => void
    const blocked = new Promise<void>(resolve => { unblock = resolve })
    let finished!: () => void
    const handled = new Promise<void>(resolve => { finished = resolve })
    await page.route('**/api/peer-directory/pairing', async route => {
      await blocked
      try { await route.fulfill({ json: exported }) } catch { /* Closing the page can abort the request. */ }
      finally { finished() }
    }, { times: 1 })
    const pending = page.waitForRequest(request => request.url().endsWith('/peer-directory/pairing'))
    try {
      await copy.click()
      await pending
      await dialog.getByRole('button', { name: '关闭节点通讯录' }).click()
    }
    finally { unblock() }
    await handled
    await expect(dialog).toHaveCount(0)
    expect(await copied()).toHaveLength(1)
  } finally { await Promise.all([receiver.stop(), sender?.stop()]) }
})

test('device permissions identify an unavailable inherited mode and apply an allowed mode', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-peer-permissions-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  const node = await startRestartFixture(join(scratch.path, 'data'), { settings: {
    LINGNET_NATIVE: '1', LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: 'codex',
    LINGNET_PEER_PERMISSION_MODE: 'bypassPermissions', LINGNET_PEER_CODEX_WORKSPACE_WRITE: '1',
    LINGNET_CODEX_HOME: home, LINGNET_WORKDIR: scratch.path, LINGNET_CODEX_DISCOVER: '0',
    LINGNET_CODEX_EXECUTABLE: join(process.cwd(), 'tests', 'native-fixture.mjs'),
    LINGNET_CODEX_MODELS: 'fixture', LINGNET_CODEX_MODEL: 'fixture',
  } })
  try {
    await page.goto(node.origin + '/#node')
    await page.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await page.getByRole('button', { name: '打开通讯录' }).click()
    const panel = page.getByRole('region', { name: '本机设置' })
    const permission = panel.getByRole('combobox', { name: '接待权限' })
    await expect(permission).toHaveValue('bypassPermissions')
    await expect(panel.getByText('当前接待权限未开放')).toBeVisible()
    await expect(permission.getByRole('option', { name: '跳过所有审批（未开放）' })).toBeDisabled()
    await permission.selectOption('acceptEdits')
    await panel.getByRole('button', { name: '保存设备设置' }).click()
    await expect(panel.getByText('当前接待权限未开放')).toHaveCount(0)
    await expect(panel.getByText('可接待')).toBeVisible()
    const reception = panel.getByRole('switch', { name: '接待其他设备' })
    await reception.click()
    await expect(panel.getByText('已暂停接待')).toBeVisible()
    await reception.click()
    await expect(panel.getByText('可接待')).toBeVisible()
    await expect(panel.getByRole('button', { name: '保存设备设置' })).toHaveCount(0)
  } finally { await node.stop() }
})

test('the hosted device page renews its in-memory login after a managed restart', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-hosted-restart-'))
  let runtime: Awaited<ReturnType<typeof startRestartFixture>> | undefined
  let signIns = 0
  const ownerToken = 'restart-hosted-test-owner'
  const mount = '/lingnet'
  const gateway = createServer((request, response) => {
    if (request.url === '/fixture') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><body></body>')
    if (request.url === '/identity') {
      if (request.headers.authorization !== 'Bearer ' + ownerToken) return response.writeHead(401).end()
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'owner', name: 'Owner', superuser: true }))
    }
    if (!runtime || !request.url?.startsWith(mount + '/')) return response.writeHead(404).end()
    if (request.method === 'POST' && request.url === mount + '/api/host-session') signIns++
    const proxy = forwardRequest(runtime.origin + request.url, { method: request.method, headers: request.headers }, reply => {
      response.writeHead(reply.statusCode!, reply.headers)
      reply.pipe(response)
    })
    proxy.on('error', () => { if (!response.headersSent) response.writeHead(503); response.end() })
    response.on('close', () => proxy.destroy())
    request.pipe(proxy)
  }).listen(0, '127.0.0.1')
  try {
    await once(gateway, 'listening')
    const address = gateway.address()
    expect(typeof address).toBe('object')
    const origin = 'http://127.0.0.1:' + (address as { port: number }).port
    runtime = await startRestartFixture(join(scratch.path, 'data'), { settings: {
      LINGNET_HOST_ORIGIN: origin, LINGNET_HOST_VERIFY_URL: origin + '/identity', LINGNET_MOUNT_PATH: mount,
    } })
    await page.goto(origin + '/fixture')
    await page.evaluate(async ({ mount, ownerToken }) => {
      const { createHostPreview } = await import(mount + '/host-preview.js')
      const frame = document.createElement('iframe')
      document.body.append(frame)
      const bridge = createHostPreview((src: string) => { if (src && !frame.getAttribute('src')) frame.src = src + '#node' })
      window.addEventListener('message', event => {
        if (event.source === frame.contentWindow && event.origin === location.origin && event.data?.type === 'lingnet:reconnect-request') {
          void bridge.update(ownerToken)
        }
      })
      await bridge.update(ownerToken)
    }, { mount, ownerToken })
    const panel = page.frameLocator('iframe').getByRole('region', { name: '本机设置' })
    await panel.getByRole('button', { name: '重启服务' }).click()
    await expect(panel.getByText('灵网服务已重新连接')).toBeVisible()
    expect(signIns).toBe(2)
    expect((await page.request.get(origin + mount + '/api/peer-directory/device')).status()).toBe(200)
  } finally {
    await runtime?.stop()
    gateway.closeAllConnections()
    await new Promise<void>(resolve => gateway.close(() => resolve()))
  }
})

test('manage a paired node recycle bin and restore legacy and new entries', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-trash-'))
  const share = join(scratch.path, 'share')
  const legacy = join(scratch.path, 'old-state', 'trash')
  mkdirSync(share)
  const file = join(share, '回收站验证.txt')
  writeFileSync(file, '隔离回收站')
  const id = '20261126010500-c0ffee02'
  const name = '切换前已回收.txt'
  const oldFile = join(share, name)
  const stored = join(legacy, id, name)
  mkdirSync(join(legacy, id), { recursive: true })
  const payload = Buffer.from('回收站存量内容')
  writeFileSync(stored, payload)
  writeFileSync(join(legacy, id + '.json'), JSON.stringify({ id, name, path: oldFile, stored,
    dir: false, size: payload.length, deleted_at: 1795620000 }))
  const receiver = await startPeerFixture('browser-trash', false, '', false, share, { trash: share, legacyTrash: legacy })
  let sender: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    sender = await startPeerFixture('browser-sender', false, '', false, undefined, {})
    await page.goto(sender.origin)
    await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '节点通讯录' })
    await dialog.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await dialog.getByRole('button', { name: '打开通讯录' }).click()
    await dialog.getByRole('button', { name: '导入配对' }).click()
    await dialog.getByLabel('配对配置', { exact: true }).fill(JSON.stringify({
      lingnet: 1, node_id: 'browser-trash', name: '隔离设备', url: receiver.origin + '/api/device-agent', token: fixtureToken,
    }))
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.getByRole('button', { name: '回收站', exact: true }).click()
    const section = dialog.getByRole('region', { name: '节点回收站' })
    await section.getByRole('button', { name: '恢复 ' + name }).click()
    await expect(section.getByText('回收站为空')).toBeVisible()
    expect(await readFile(oldFile)).toEqual(payload)
    await section.getByLabel('对端文件或目录路径').fill(file)
    page.once('dialog', prompt => void prompt.dismiss())
    await section.getByRole('button', { name: '移入回收站' }).click()
    expect(existsSync(file)).toBe(true)
    page.once('dialog', prompt => void prompt.accept())
    await section.getByRole('button', { name: '移入回收站' }).click()
    const restore = section.getByRole('button', { name: '恢复 回收站验证.txt' })
    await expect(restore).toBeVisible()
    expect(existsSync(file)).toBe(false)
    await section.getByRole('button', { name: '刷新' }).click()
    await restore.click()
    await expect(section.getByText('回收站为空')).toBeVisible()
    expect(await readFile(file, 'utf8')).toBe('隔离回收站')
    await section.getByRole('button', { name: '返回通讯录' }).click()
    await expect(dialog.getByRole('button', { name: '回收站', exact: true })).toBeVisible()
  } finally { await Promise.all([receiver.stop(), sender?.stop()]) }
})

test('manage a pairing, send text and measure the connection from the node chat', async ({ page }, testInfo) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-browser-file-swap-'))
  const shared = join(scratch.path, '共享.txt')
  const local = join(scratch.path, '本机.txt')
  const receiveRoot = join(scratch.path, '收件')
  const data = join(scratch.path, 'data')
  const revealed = join(scratch.path, 'reveal.txt')
  const revealCommand = [process.execPath, '-e', 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],fs.readFileSync(0))', revealed]
  const remoteBytes = Buffer.from('隔离对端文件')
  writeFileSync(shared, remoteBytes)
  writeFileSync(local, '隔离本机路径')
  const receiver = await startPeerFixture('browser-target', true, '', true, scratch.path, { configuredRuntime: 'claude-code' })
  let sender: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    sender = await startPeerFixture('browser-sender', true, '', true, undefined, {
      publicUrl: 'https://pairing.invalid/api/lingnet', documentRoots: [scratch.path], inboxDir: receiveRoot, data,
      desktopReveal: revealCommand,
    })
    await page.goto(sender.origin)
    await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '节点通讯录' })
    await dialog.getByLabel('收件管理令牌').fill('invalid-manager')
    await dialog.getByRole('button', { name: '打开通讯录' }).click()
    await expect(dialog.getByRole('alert')).toContainText('缺少节点管理权限')
    await dialog.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await dialog.getByRole('button', { name: '打开通讯录' }).click()
    await dialog.getByRole('button', { name: '导入配对' }).click()
    await dialog.getByLabel('配对配置', { exact: true }).fill(JSON.stringify({
      lingnet: 1, node_id: 'browser-target', name: '配对夹具', url: receiver.origin + '/api/device-agent', token: fixtureToken,
    }))
    await dialog.getByRole('button', { name: '保存' }).click()
    const row = dialog.getByRole('listitem').filter({ hasText: '配对夹具' })
    const check = row.getByRole('button', { name: '检查 配对夹具 连通性' })
    await expect(check).toHaveText('降级')
    await expect(row.getByText('Claude Code', { exact: true })).toBeVisible()
    await expect(dialog.getByText(fixtureToken)).toHaveCount(0)
    let finishCheck!: () => void
    const checking = new Promise<void>(resolve => { finishCheck = resolve })
    await page.route('**/api/peer-directory/*/check', async route => {
      await checking
      await route.continue()
    }, { times: 1 })
    try {
      await check.click()
      await expect(check).toHaveText('检查中')
      await expect(check).toBeDisabled()
    } finally { finishCheck() }
    await expect(check).toHaveText('降级')
    await expect(check).toHaveAttribute('title', /^检查于 /)

    await row.getByRole('button', { name: '编辑' }).click()
    await expect(dialog.getByLabel('新节点令牌')).toHaveValue('')
    await dialog.getByLabel('备注').fill('浏览器隔离备注')
    await dialog.getByRole('button', { name: '保存' }).click()
    await expect(row).toContainText('浏览器隔离备注')

    await row.getByRole('button', { name: '发消息' }).click()
    const history = dialog.getByRole('region', { name: '节点消息记录' })
    const draft = history.getByRole('textbox', { name: '发给 配对夹具' })
    await page.route('**/api/peer-directory/*/messages', async route => {
      const delivered = await route.fetch()
      expect(delivered.status()).toBe(200)
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"浏览器未收到回执"}' })
    }, { times: 1 })
    await draft.fill('隔离配对消息')
    if (testInfo.project.name === 'desktop') {
      await draft.press('Shift+Enter')
      await draft.press('End')
      await draft.pressSequentially('next line')
      await expect(draft).toHaveValue('隔离配对消息\nnext line')
      await draft.press('Enter')
    } else {
      await draft.fill('隔离配对消息\nnext line')
      await history.getByRole('button', { name: '发送', exact: true }).tap()
    }
    await expect(history.getByText('发出 · 已送达')).toBeVisible()
    await expect(draft).toHaveValue('')
    await expect(history.getByRole('alert')).toHaveCount(0)
    const inbox = await fetch(receiver.origin + '/api/peer-inbox', { headers: fixtureInboxHeaders }).then(response => response.json())
    expect(inbox.items.map((item: { text: string }) => item.text)).toEqual(['隔离配对消息\nnext line'])

    await sendPeerText(sender.origin + '/api/lingnet', fixtureToken, 'browser-sender', 'browser-reply', 'browser-target', '配对夹具', '隔离回复')
    const transfer = sender.origin + '/api/lingnet/transfers'
    const headers = { 'X-Device-Token': fixtureToken }
    const bytes = Buffer.from('隔离附件')
    const offer = await fetch(transfer, { method: 'POST', headers, body: JSON.stringify({
      id: 'browserfile1', sender: { id: 'browser-target' }, name: '回归.txt', size: bytes.length,
    }) })
    expect(offer.status).toBe(200)
    expect((await fetch(transfer + '/browserfile1/chunks/0', { method: 'PUT', headers, body: bytes })).status).toBe(200)
    expect((await fetch(transfer + '/browserfile1/complete', { method: 'POST', headers })).status).toBe(200)
    await history.getByRole('button', { name: '返回消息列表' }).click()
    await expect(history.getByText('未读 2')).toBeVisible()
    await history.getByRole('button', { name: '配对夹具', exact: true }).click()
    await expect(history.getByText('隔离配对消息 next line', { exact: true })).toBeVisible()
    await expect(history.getByText('隔离回复', { exact: true })).toBeVisible()
    await history.getByRole('button', { name: '测速', exact: true }).click()
    const speed = history.getByRole('status', { name: '节点测速结果' })
    await expect(speed.getByText(/延迟 \d+ ms/).filter({ visible: true })).toBeVisible()
    if (testInfo.project.name === 'phone') {
      await expect(speed.getByText(/下行 .* Mbps/).filter({ visible: true })).toHaveCount(0)
      await speed.locator('summary').tap()
    }
    await expect(speed.getByText(/下行 .*（单流 \/ 4 路）.*上行 .*（单流 \/ 8 路）/).filter({ visible: true })).toBeVisible()
    const outgoing = Buffer.alloc(2 * 1024 * 1024 + 19, 90)
    await history.getByText('文件', { exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await history.getByRole('button', { name: '选择文件发送', exact: true }).click()
    await (await chooser).setFiles({ name: '网页发送.bin', mimeType: 'application/octet-stream', buffer: outgoing })
    await expect(history.getByRole('button', { name: '下载 网页发送.bin' })).toBeVisible()
    const uploaded = await fetch(receiver.origin + '/api/peer-inbox/transfers', { headers: fixtureInboxHeaders }).then(response => response.json())
    expect(uploaded.items).toHaveLength(1)
    expect(uploaded.items[0]).toMatchObject({ file_name: '网页发送.bin', done_bytes: outgoing.length,
      sha256: createHash('sha256').update(outgoing).digest('hex'), status: 'received' })
    if (testInfo.project.name === 'desktop') {
      for (const scenario of [{ event: 'drop', name: '拖入.txt' }, { event: 'paste', name: '粘贴.txt' }]) {
        await expect(draft).toBeEnabled()
        const payload = await page.evaluateHandle(name => {
          const data = new DataTransfer()
          data.items.add(new File([name], name, { type: 'text/plain' }))
          return data
        }, scenario.name)
        if (scenario.event === 'drop') await history.dispatchEvent('drop', { dataTransfer: payload })
        else await draft.evaluate((field, clipboardData) => {
          field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        }, payload)
        await expect(history.getByRole('button', { name: '下载 ' + scenario.name })).toBeVisible()
        await payload.dispose()
      }
    }

    await history.getByText('文件', { exact: true }).click()
    await history.getByRole('button', { name: '发送本机路径' }).click()
    await history.getByRole('textbox', { name: '本机文件或目录路径' }).fill(local)
    await history.getByRole('button', { name: '发送文件', exact: true }).click()
    await expect(history.getByRole('button', { name: '下载 本机.txt' })).toBeVisible()
    const localTransfer = history.getByRole('listitem').filter({ has: page.getByRole('button', { name: '下载 本机.txt' }) })
    await localTransfer.getByRole('button', { name: '在文件夹中显示' }).click()
    await expect(history.getByText('已请求本机文件管理器显示文件')).toBeVisible()
    expect(await readFile(revealed, 'utf8')).toBe(local)

    await history.getByText('文件', { exact: true }).click()
    await history.getByRole('button', { name: '从对方取回' }).click()
    await history.getByRole('textbox', { name: '对端文件或目录路径' }).fill(shared)
    const offline = join(scratch.path, '离线收件目录')
    if (existsSync(receiveRoot)) await rename(receiveRoot, offline)
    writeFileSync(receiveRoot, '模拟收件目录暂不可用')
    await history.getByRole('button', { name: '取回', exact: true }).click()
    await expect(history.getByRole('alert')).toContainText('本机收件目录暂不可用')
    await unlink(receiveRoot)
    if (existsSync(offline)) await rename(offline, receiveRoot)
    await history.getByRole('button', { name: '重试保存到收件目录' }).click()
    const saved = join(receiveRoot, '共享.txt')
    await expect(history.getByText(saved, { exact: true })).toBeVisible()
    expect(await readFile(saved)).toEqual(remoteBytes)
    await expect(history.getByRole('button', { name: '下载 共享.txt' })).toHaveCount(1)
    const receivedTransfer = history.getByRole('listitem').filter({ has: page.getByRole('button', { name: '下载 共享.txt' }) })
    await receivedTransfer.getByRole('button', { name: '在文件夹中显示' }).click()
    await expect(history.getByText('已请求本机文件管理器显示文件')).toBeVisible()
    expect(await readFile(revealed, 'utf8')).toBe(saved)
    const remoteDownload = page.waitForEvent('download')
    await history.getByRole('button', { name: '下载 共享.txt' }).click()
    expect(await readFile(await (await remoteDownload).path())).toEqual(remoteBytes)

    const download = page.waitForEvent('download')
    await history.getByRole('button', { name: '下载 回归.txt' }).click()
    const file = await download
    const uploadedTransfer = history.getByRole('listitem').filter({ has: page.getByRole('button', { name: '下载 网页发送.bin' }) })
    await uploadedTransfer.getByRole('button', { name: '在文件夹中显示' }).click()
    await expect(history.getByText('已请求本机文件管理器显示文件')).toBeVisible()
    const visibleCopy = await readFile(revealed, 'utf8')
    expect(visibleCopy).toContain(join(data, 'peer-revealed'))
    expect(await readFile(visibleCopy)).toEqual(outgoing)
    expect(file.suggestedFilename()).toBe('回归.txt')
    expect(await readFile(await file.path())).toEqual(bytes)
    await history.getByRole('button', { name: '标为已读' }).click()
    await expect(history.getByRole('button', { name: '标为已读' })).toHaveCount(0)
    await dialog.getByRole('button', { name: '返回通讯录' }).click()

    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async () => { throw new DOMException('Fixture clipboard denied', 'NotAllowedError') } },
    }))
    await dialog.getByRole('button', { name: '复制本机配置' }).click()
    await expect(dialog.getByLabel('本机配对配置')).toHaveValue(/pairing\.invalid/)
    await expect(dialog.getByText('浏览器未允许访问剪贴板，可手动复制下方配置')).toBeVisible()
    await dialog.getByRole('button', { name: '隐藏' }).click()
    await expect(dialog.getByLabel('本机配对配置')).toHaveCount(0)
    await row.getByRole('button', { name: '移除' }).click()
    await dialog.getByRole('button', { name: '确认移除' }).click()
    await expect(row).toHaveCount(0)
    await dialog.getByRole('button', { name: '关闭节点通讯录' }).click()
    await expect(dialog).toHaveCount(0)
  } finally { await Promise.all([receiver.stop(), sender?.stop()]) }
})

test('a staged legacy conversation exposes both directions and the original file', async ({ page }) => {
  const workspace = await mkdtemp(join(tmpdir(), 'lingnet-browser-legacy-history-'))
  const candidate = join(workspace, 'stage')
  const bytes = Buffer.from('旧版发出的附件')
  const shared = { peer_key: 'legacy-peer', peer_name: '旧版对端', read_at: null, error: '', updated_at: 1_730_000_001 }
  const incoming = { ...shared, id: 'previoustext', direction: 'in', kind: 'text', status: 'received',
    created_at: 1_730_000_000, text: '迁移的旧消息' }
  const outgoing = { ...shared, id: 'previousfile', direction: 'out', kind: 'file', status: 'sent',
    created_at: 1_730_000_001, text: '旧版已发送附件', file_name: '旧附件.txt', file_size: bytes.length, done_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') }
  const changed = { ...outgoing, id: 'previouschanged', created_at: 1_730_000_002, file_name: '已更改.txt', text: '旧版文件原记录' }
  const pending = { ...outgoing, id: 'previouspending', status: 'receiving', direction: 'in', created_at: 1_730_000_003,
    file_name: '未收完.txt', text: '旧版未确认传输' }
  const source = createServer((request, response) => {
    const pathname = new URL(request.url!, 'http://127.0.0.1').pathname
    if (pathname.endsWith('/download')) {
      const content = pathname.includes('previouschanged') ? Buffer.from('后来修改的文件') : bytes
      response.writeHead(200, { 'Content-Length': content.length }).end(content)
      return
    }
    const data = pathname.endsWith('/messages') ? [{ key: 'legacy-peer' }] : [incoming, outgoing, changed, pending]
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  let node: Awaited<ReturnType<typeof startPeerFixture>> | undefined
  try {
    const address = source.address()
    if (!address || typeof address === 'string') throw new Error('旧版夹具未启动')
    await stageLegacyPeerHistory('http://127.0.0.1:' + address.port, 'legacy-fixture-admin', 'browser-stage', candidate)
    node = await startPeerFixture('browser-stage', false, '', false, undefined, { data: candidate })
    await page.goto(node.origin)
    await page.getByRole('button', { name: '节点通讯录', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '节点通讯录' })
    await dialog.getByLabel('收件管理令牌').fill(fixtureInboxHeaders.Authorization.slice(7))
    await dialog.getByRole('button', { name: '打开通讯录' }).click()
    await dialog.getByRole('button', { name: '消息记录' }).click()
    const history = dialog.getByRole('region', { name: '节点消息记录' })
    await expect(history.getByText('未读 1')).toBeVisible()
    await history.getByRole('button', { name: '旧版对端' }).click()
    await expect(history.getByText('迁移的旧消息')).toBeVisible()
    await expect(history.getByText('发出 · 已送达')).toHaveCount(2)
    await expect(history.getByText('旧版文件内容已变化，原件不可取回')).toBeVisible()
    await expect(history.getByText('收到 · 送达待确认')).toBeVisible()
    await expect(history.getByRole('button', { name: '下载 已更改.txt' })).toHaveCount(0)
    await expect(history.getByRole('button', { name: '下载 未收完.txt' })).toHaveCount(0)
    const ready = page.waitForEvent('download')
    await history.getByRole('button', { name: '下载 旧附件.txt' }).click()
    const download = await ready
    expect(await readFile(await download.path())).toEqual(bytes)
  } finally {
    await node?.stop()
    source.closeAllConnections()
    await new Promise<void>(resolve => source.close(() => resolve()))
    if ((await readdir(workspace)).includes('stage')) {
      for (const name of await readdir(candidate)) await unlink(join(candidate, name))
      await rmdir(candidate)
    }
    await rmdir(workspace)
  }
})
