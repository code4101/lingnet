import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { sendPeerText } from '../server/peer-client.ts'
import { chooseSidebarCategory } from './context-menu.ts'
import { fixtureToken, startPeerFixture } from './peer-fixture.ts'

test('the migrated engineering thread opens without enabling node transport', async ({ page }) => {
  const peers = [{ key: 'archived-node', name: '已归档节点', lastAt: 1_780_000_000_000, unread: 0 },
    { key: 'empty-node', name: '无历史节点', lastAt: null, unread: 0 }]
  await page.route('**/api/overview', route => route.fulfill({ json: {
    mode: 'native', sessions: [], folders: [], archivePeers: peers, archiveCounts: {},
  } }))
  await page.route('**/api/peer-messages', route => route.fulfill({ json: peers }))
  await page.route('**/api/peer-messages/archived-node', route => route.fulfill({ json: {
    items: [{ key: 'peer-1', id: 'peer-1', direction: 'in', kind: 'file', status: 'received',
      text: '保留的原记录', createdAt: peers[0]!.lastAt, readAt: peers[0]!.lastAt,
      file: { name: '归档原件.txt', size: 5, download: 'artifact' } }], nextBefore: null,
  } }))
  await page.goto('/#sessions/device/archived-node')
  const thread = page.getByRole('region', { name: '节点消息记录' })
  await expect(thread.getByText('保留的原记录')).toBeVisible()
  await expect(thread.getByText(/节点收发尚未切换/)).toBeVisible()
  await expect(thread.getByRole('textbox')).toHaveCount(0)
  const file = thread.getByRole('link', { name: '下载 归档原件.txt' })
  await expect(file).toHaveAttribute('href', '/api/peer-messages/files/artifact')
  await expect(file).toHaveAttribute('download', '归档原件.txt')
})

test('the engineering archive lists authorized node conversations and opens the original device address', async ({ page, context }) => {
  const verifier = createServer((request, response) => {
    const id = request.headers.authorization?.replace(/^Bearer /, '')
    if (id !== 'owner' && id !== 'member') { response.writeHead(401).end(); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id === 'owner' }))
  }).listen(0, '127.0.0.1')
  await once(verifier, 'listening')
  const address = verifier.address() as { port: number }
  const node = await startPeerFixture('archive-receiver', true, `http://127.0.0.1:${address.port}`, false, undefined, {})
  try {
    for (const [id, name] of [['archive-sender', '工程一号'], ['archive-other', '另一个节点']]) {
      await sendPeerText(node.origin + '/api/lingnet', fixtureToken, 'archive-receiver', 'receipt-' + id, id, name, '复刻核对消息')
    }
    const before = await page.request.get(node.origin + '/api/overview', { headers: { Authorization: 'Bearer member' } })
    expect((await before.json()).archivePeers).toBeUndefined()
    const head = (key: string, user: string) => page.request.head(node.origin + '/api/peer-messages/' + key,
      { headers: { Authorization: 'Bearer ' + user } })
    const present = await head('archive-sender', 'owner')
    expect(present.status()).toBe(204)
    expect(present.headers()['x-lingnet-session-probe']).toBe('1')
    expect((await present.body()).byteLength).toBe(0)
    expect((await head('archive-sender', 'member')).status()).toBe(403)
    expect((await head('unknown-node', 'owner')).status()).toBe(404)

    await context.setExtraHTTPHeaders({ Authorization: 'Bearer owner' })
    await page.goto(node.origin)
    await chooseSidebarCategory(page, '归档')
    const engineering = page.getByRole('region', { name: '工程归档' })
    const toggle = engineering.getByRole('button', { name: '工程', exact: true })
    await expect(toggle).toHaveText('工程2')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    const search = page.getByRole('searchbox', { name: '搜索归档' })
    await search.fill('工程一')
    await expect(engineering.getByRole('link', { name: /另一个节点/ })).toHaveCount(0)
    const row = engineering.getByRole('link', { name: /工程一号/ })
    await expect(row).toHaveAttribute('href', '#sessions/device/archive-sender')
    await row.click()
    await expect(page).toHaveURL(/#sessions\/device\/archive-sender$/)
    const messages = page.getByRole('region', { name: '节点消息记录' })
    await expect(messages.getByText('复刻核对消息')).toBeVisible()
    await page.reload()
    await expect(messages.getByText('复刻核对消息')).toBeVisible()
    await messages.getByRole('button', { name: '标为已读' }).click()
    await expect(messages.getByRole('button', { name: '标为已读' })).toHaveCount(0)
    await expect.poll(async () => {
      const overview = await context.request.get(node.origin + '/api/overview')
      return (await overview.json()).archivePeers.find((thread: { key: string }) => thread.key === 'archive-sender').unread
    }).toBe(0)
    await messages.getByRole('button', { name: '返回消息列表' }).click()
    await expect(page).toHaveURL(/#sessions$/)
  } finally {
    await node.stop()
    await new Promise<void>(resolve => verifier.close(() => resolve()))
  }
})

test('archive groups load independently and a new search supersedes an in-flight page', async ({ page, context, isMobile }, info) => {
  const folder = { id: 'archive-proof', name: '测试归档', harness: 'codex', writable: false, color: '#6e8099' }
  const session = (id: string, name: string) => ({ id, name, ai: 'codex', folder: folder.id, parent: null,
    updatedAt: 1000, status: 'idle', archived: true, memoCount: 0, queueCount: 0 })
  const initial = session('initial', '初始会话')
  const stale = session('stale', '旧请求不可见')
  const selected = session('selected', '筛选匹配')
  const later = session('later', '筛选第二页')
  const claude = { ...session('claude-first', '另一运行器先返回'), ai: 'claude-code' }
  const queries: string[] = []
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  let releaseOld!: () => void
  const oldPage = new Promise<void>(resolve => { releaseOld = resolve })
  let releaseOverview!: () => void
  const overviewReady = new Promise<void>(resolve => { releaseOverview = resolve })
  await page.route('**/api/overview', async route => {
    await overviewReady
    await route.fulfill({ json: {
      mode: 'compatibility', folders: [folder], sessions: [initial], nextArchiveOffset: 60,
      archiveCounts: { codex: 62, 'claude-code': 1 },
    } })
  })
  await page.route('**/api/archive?**', async route => {
    const query = new URL(route.request().url()).searchParams
    queries.push(`${query.get('ai')}:${query.get('offset')}:${query.get('q') ?? ''}`)
    if (query.get('ai') === 'claude-code') {
      await route.fulfill({ json: { sessions: query.get('q') ? [] : [claude], nextOffset: null } })
    } else if (!query.get('q') && query.get('offset') === '0') {
      await route.fulfill({ json: { sessions: [initial], nextOffset: 60 } })
    } else if (!query.get('q')) {
      await oldPage
      await route.fulfill({ json: { sessions: [stale], nextOffset: null } }).catch(() => {})
    } else if (query.get('q') === '目录 Ａ' && query.get('offset') === '60') {
      await route.fulfill({ json: { sessions: [selected, later], nextOffset: null } })
    } else {
      await route.fulfill({ json: { sessions: [selected], nextOffset: 60 } })
    }
  })
  await page.route('**/api/sessions/codex/later', route => route.fulfill({ json: {
    session: later, queue: [], memos: [], excerpts: [], messages: [], turn: null,
  } }))
  try {
    await page.goto('/')
    const more = page.getByRole('button', { name: /^更多会话分类/ })
    await expect(more).toBeDisabled()
    releaseOverview()
    await chooseSidebarCategory(page, '归档')
    const codexGroup = page.getByRole('region', { name: 'Codex 归档', exact: true })
    const claudeGroup = page.getByRole('region', { name: 'Claude Code 归档', exact: true })
    const next = codexGroup.getByRole('button', { name: '继续加载 Codex 归档' })
    await expect(codexGroup.locator('small')).toHaveText('62')
    await expect(claudeGroup.locator('small')).toHaveText('1')
    await expect(page.getByRole('region', { name: 'DSH 归档', exact: true }).locator('small')).toHaveText('0')
    await expect(codexGroup.getByRole('button', { name: 'Codex', exact: true })).toHaveAttribute('aria-expanded', 'false')
    expect(queries).toEqual([])
    await codexGroup.getByRole('button', { name: 'Codex', exact: true }).click()
    await expect(codexGroup.getByRole('link', { name: /初始会话/ })).toBeVisible()
    const oldRequest = page.waitForRequest(request => request.url().endsWith('/api/archive?offset=60&ai=codex'))
    await next.click()
    await oldRequest
    await claudeGroup.getByRole('button', { name: 'Claude Code', exact: true }).click()
    await expect(claudeGroup.getByRole('link', { name: /另一运行器先返回/ })).toBeVisible()
    await page.getByRole('searchbox', { name: '搜索归档' }).fill('目录 Ａ')
    await expect(codexGroup.getByRole('link', { name: /筛选匹配/ })).toBeVisible()
    await expect(codexGroup.locator('small')).toHaveText('62')
    await expect(claudeGroup.getByText('暂无匹配的归档会话')).toBeVisible()
    releaseOld()
    await next.click()
    const label = codexGroup.getByRole('link', { name: /筛选第二页/ })
    await expect(label).toBeVisible()
    await expect(page.getByRole('link', { name: /筛选匹配/ })).toHaveCount(1)
    await expect(page.getByRole('link', { name: /旧请求不可见/ })).toHaveCount(0)
    expect(queries).toContain('codex:60:目录 Ａ')
    expect(queries).not.toContain('claude-code:60:目录 Ａ')
    expect(queries.some(query => query.startsWith('dsh:'))).toBe(false)
    if (isMobile) {
      const box = (await label.boundingBox())!
      const cdp = await context.newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 35, y: box.y + box.height / 2 }] })
      await expect(page.getByRole('menu', { name: '会话菜单' })).toBeVisible()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else await label.press('Shift+F10')
    await page.getByRole('menuitem', { name: '复制ID' }).click()
    await expect(page.getByText('已复制会话 ID')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(later.id)
    await page.screenshot({ path: info.outputPath('archive-search.png'), animations: 'disabled' })
    await label.click()
    await expect(page.getByRole('heading', { name: '筛选第二页', exact: true })).toBeVisible()
  } finally { releaseOverview(); releaseOld() }
})
