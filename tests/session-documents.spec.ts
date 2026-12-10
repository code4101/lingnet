import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listening } from './peer-fixture.ts'

test('session files are private to each administrator and can be opened, downloaded and removed', async ({ page, context, isMobile }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-session-files-'))
  const root = realpathSync(scratch.path)
  const share = join(root, 'shared')
  const project = join(share, '项目文档')
  const filename = join(project, '现场记录.txt')
  const hidden = join(project, '.env.local')
  mkdirSync(project, { recursive: true })
  writeFileSync(filename, 'isolated document bytes')
  writeFileSync(hidden, 'fake secret only')
  const host = createServer((request, response) => {
    const id = request.headers.cookie?.match(/(?:^|; )account=([^;]+)/)?.[1]
    if (!id || !['admin-a', 'admin-b', 'member'].includes(id)) return response.writeHead(401).end()
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, name: id, superuser: id !== 'member' }))
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('缺少测试账号服务')
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_LEGACY_WRITE_REHEARSAL: '0',
    LINGNET_HOST_VERIFY_URL: `http://127.0.0.1:${address.port}/identity`, LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
    LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: join(root, 'node-data'), LINGNET_DOCUMENT_ROOTS: JSON.stringify([share]),
  } })
  const exited = once(child, 'close')
  try {
    const origin = await listening(child)
    const request = (id: string, path: string, data?: unknown) => fetch(origin + '/api' + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Cookie: 'account=' + id, ...(data instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: data instanceof FormData ? data : data === undefined ? undefined : JSON.stringify(data),
    })
    const folder = await request('admin-a', '/folders', { name: '文件隔离组', harness: 'codex' }).then(response => response.json())
    const target = { ai: 'codex', id: 'file-session' }
    const payload = new FormData()
    payload.set('payload', JSON.stringify({ id: 'file-test-turn', owner: 'admin-a', text: '已建立会话',
      target: { draft: { ...target, folder: folder.id, parent: null } } }))
    expect((await request('admin-a', '/submissions', payload)).status).toBe(200)
    const endpoint = '/sessions/codex/file-session/documents'
    const url = endpoint + '/download?' + new URLSearchParams({ path: filename })
    expect((await request('member', '/directories?include_files=true')).status).toBe(403)
    expect((await request('member', endpoint)).status).toBe(403)
    expect((await request('member', '/sessions/codex/file-session/reply-files')).status).toBe(403)
    expect((await request('member', '/overview').then(response => response.json())).documentRoots).toBeUndefined()
    expect((await request('admin-a', endpoint, { path: hidden, kind: 'file' })).status).toBe(404)
    expect((await request('admin-a', url)).status).toBe(404)
    await context.addCookies([{ name: 'account', value: 'admin-a', url: origin }])
    await page.goto(origin + '/#sessions/codex/file-session')
    await page.getByRole('button', { name: '会话文件', exact: true }).click()
    const panel = page.getByRole('complementary', { name: '会话文件', exact: true })
    const menu = page.getByRole('menu', { name: '会话文件操作' })
    const empty = panel.getByText('右键或长按，添加会话文件或目录')
    if (isMobile) {
      await expect(empty).toBeVisible()
      const box = (await empty.boundingBox())!
      const cdp = await context.newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 12, y: box.y + 10 }] })
      await expect(menu).toBeVisible()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else await empty.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '添加目录' }).click()
    const directoryPicker = page.getByRole('dialog', { name: '选择会话目录' })
    await directoryPicker.getByRole('button', { name: '项目文档' }).click()
    await directoryPicker.getByRole('button', { name: '使用当前目录' }).click()
    await panel.getByRole('button', { name: '项目文档', exact: true }).click()
    const filePicker = page.getByRole('dialog', { name: '选择会话文件' })
    await expect(filePicker.getByRole('button', { name: '现场记录.txt' })).toBeVisible()
    await expect(filePicker.getByRole('button', { name: '.env.local' })).toHaveCount(0)
    await filePicker.getByRole('button', { name: '现场记录.txt' }).click()
    const link = panel.getByRole('link', { name: '现场记录.txt' })
    await expect(link).toBeVisible()
    const downloadPromise = page.waitForEvent('download')
    await link.click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('现场记录.txt')
    expect(readFileSync((await download.path())!, 'utf8')).toBe('isolated document bytes')
    expect(await request('admin-b', endpoint).then(response => response.json())).toEqual([])
    expect((await request('admin-b', url)).status).toBe(404)
    await link.press('Shift+F10')
    await menu.getByRole('menuitem', { name: '从会话移除' }).click()
    await expect(link).toHaveCount(0)
    expect((await request('admin-a', url)).status).toBe(404)
    expect(readFileSync(filename, 'utf8')).toBe('isolated document bytes')
  } finally {
    child.kill()
    await exited
    host.closeAllConnections()
    await new Promise<void>(resolve => host.close(() => resolve()))
    scratch.remove()
  }
})
