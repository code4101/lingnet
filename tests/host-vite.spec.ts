import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { fixtureToken } from './peer-fixture.ts'
import { Repository } from '../server/repository.ts'

const mount = '/cluster/lingnet-preview'

for (const [host, directory] of [['CodeYun', process.env.LINGNET_SMOKE_CODEYUN], ['CodeHub', process.env.LINGNET_SMOKE_CODEHUB]]) {
  test(`${host} Vite preview is isolated and closes the browser session on sign-out`, async ({ page }) => {
    test.skip(!directory, 'Host repository path is not configured')
    const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-host-web-'))
    const repository = new Repository(join(scratch.path, 'preview.sqlite'), false, false, false, true)
    const source = 'http://localhost:61951'
    const session = { ai: 'codex', id: 'loopback-web' } as const
    const account = { id: 'preview-tester', name: 'preview-tester', superuser: false }
    try {
      const folder = repository.createFolder('浏览器链接验收', 'codex', account)
      repository.submit('web-seed', { draft: { ...session, folder: folder.id, parent: null } }, '查看隔离报告', [], account)
      repository.claim()
      repository.settle(session, 'web-seed', { model: 'fixture', text: [
        `[打开宿主报告](${source}/reports/summary?q=proof#details)`,
        `![宿主预览图](${source}/reports/screenshot.png)`,
        `[未配置入口](${source}/other/reports)`, `![禁止请求](${source}/api/status.png)`,
        '![禁止简写](http:localhost:61951/reports/screenshot.png)',
      ].join('\n\n') })
    } finally { repository.close() }
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
    let proxy: RequestListener | undefined
    const listener = createServer((req, res) => {
      const path = new URL(req.url!, 'http://127.0.0.1').pathname
      if (path === '/identity') {
        const account = req.headers.authorization?.match(/^Bearer (preview-[a-z]+)$/)?.[1]
        if (!account) { res.writeHead(401).end(); return }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          id: account, name: account, superuser: account === 'preview-renewed',
        }))
      } else if (path === '/cluster/lingnet') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('legacy stays live')
      } else if (path === '/__preview_fixture') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Isolated host fixture</title>')
      } else if (path === '/published/summary') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><h1>${host} 隔离报告</h1>`)
      } else if (path === '/published/screenshot.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
      } else if (proxy) proxy(req, res)
      else res.writeHead(404).end()
    })
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated host address')
    const origin = `http://127.0.0.1:${address.port}`
    const child = spawn(process.execPath, ['server/main.ts'], {
      stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
      env: { ...process.env, LINGNET_IN_MEMORY: '0', LINGNET_DATA_DIR: scratch.path, LINGNET_NATIVE: '0', LINGNET_RECOVERY: '0',
        LINGNET_LEGACY_URL: '', LINGNET_PORT: '0', LINGNET_MOUNT_PATH: mount,
        LINGNET_HOST_VERIFY_URL: origin + '/identity', LINGNET_HOST_ORIGIN: origin,
        LINGNET_REPLY_WEB_ROUTES: JSON.stringify([{ source, from: '/reports', to: '/published', images: true }]),
        LINGNET_NODE_ID: 'host-preview-fixture', LINGNET_NODE_TOKEN: fixtureToken, LINGNET_NODE_NAME: '隔离宿主节点',
        LINGNET_PEER_DIRECTORY: '1', LINGNET_PEER_PUBLIC_URL: origin + mount + '/api/lingnet' },
    })
    const exited = once(child, 'close')
    let vite: { close(): Promise<void> } | undefined
    const backendKey = host === 'CodeYun' ? 'CODEYUN_DEV_BACKEND_TARGET' : 'CODEHUB_DEV_BACKEND_TARGET'
    const keys = ['LINGNET_PREVIEW_TARGET', 'LINGNET_PREVIEW_CANONICAL', backendKey, ...(host === 'CodeHub' ? ['CODEHUB_LINGNET_TARGET'] : [])]
    const previous = keys.map(key => [key, process.env[key]] as const)
    try {
      let port: string | undefined
      for await (const line of createInterface({ input: child.stdout })) {
        port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
        if (port) break
      }
      expect(port).toBeTruthy()
      const runtime = `http://127.0.0.1:${port}`
      const frontend = join(directory!, 'frontend')
      const configFile = join(frontend, 'vite.config.ts')
      const viteModule = await import(pathToFileURL(join(frontend, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)
      for (const key of keys) delete process.env[key]
      const normal = await viteModule.loadConfigFromFile({ command: 'serve', mode: 'development' }, configFile, frontend)
      expect(normal.config.define.__LINGNET_PREVIEW_ENABLED__).toBe(false)
      expect(normal.config.define.__LINGNET_PREVIEW_CANONICAL__).toBe(false)
      process.env.LINGNET_PREVIEW_CANONICAL = '1'
      await expect(viteModule.loadConfigFromFile({ command: 'serve', mode: 'development' }, configFile, frontend))
        .rejects.toThrow('正式入口演练需要显式配置')
      process.env.LINGNET_PREVIEW_TARGET = runtime
      await expect(viteModule.loadConfigFromFile({ command: 'serve', mode: 'development' }, configFile, frontend))
        .rejects.toThrow('回环 HTTP 端口')
      process.env[backendKey] = origin
      if (host === 'CodeHub') process.env.CODEHUB_LINGNET_TARGET = origin
      const configured = await viteModule.loadConfigFromFile({ command: 'serve', mode: 'development' }, configFile, frontend)
      expect(configured.config.define.__LINGNET_PREVIEW_ENABLED__).toBe(true)
      expect(configured.config.define.__LINGNET_PREVIEW_CANONICAL__).toBe(true)
      expect(configured.config.server.host).toBe('127.0.0.1')
      const packaged = await viteModule.loadConfigFromFile({ command: 'build', mode: 'production' }, configFile, frontend)
      expect(packaged.config.define.__LINGNET_PREVIEW_ENABLED__).toBe(false)
      expect(packaged.config.define.__LINGNET_PREVIEW_CANONICAL__).toBe(false)
      const release = await viteModule.loadConfigFromFile({ command: 'build', mode: 'lingnet-release' }, configFile, frontend)
      expect(release.config.define.__LINGNET_PREVIEW_ENABLED__).toBe(false)
      expect(release.config.define.__LINGNET_PREVIEW_CANONICAL__).toBe(true)
      const preview = await viteModule.createServer({ configFile: false, root: frontend, appType: 'custom',
        optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false,
          watch: null, proxy: configured.config.server.proxy } })
      vite = preview
      proxy = (req, res) => preview.middlewares(req, res, () => res.writeHead(404).end())
      await page.goto(origin + '/__preview_fixture')
      await page.evaluate(async pathname => {
        const { createHostPreview } = await import(pathname + '/host-preview.js')
        const bridge = createHostPreview((url: string, error: string) => {
          let frame = document.querySelector('iframe')
          if (!url) { frame?.remove(); return }
          if (!frame) {
            frame = document.createElement('iframe')
            frame.style.cssText = 'display:block;width:100%;height:100dvh;border:0'
            document.body.append(frame)
          }
          frame.src = url
          document.body.dataset.error = error
        })
        await bridge.update('preview-tester')
        document.body.addEventListener('renew', () => void bridge.update('preview-renewed'), { once: true })
        document.body.addEventListener('sign-out', () => void bridge.dispose(), { once: true })
      }, mount)
      const frame = page.frameLocator('iframe')
      const directoryButton = frame.getByRole('button', { name: '节点通讯录', exact: true })
      await expect(frame.locator('main.workspace')).toBeVisible()
      expect(await page.request.get(origin + '/cluster/lingnet').then(response => response.text())).toBe('legacy stays live')
      const identity = await page.request.get(origin + mount + '/api/overview').then(response => response.json())
      expect(identity.viewer.id).toBe('preview-tester')
      const loopbackRequests: string[] = []
      await page.route(source + '/**', route => { loopbackRequests.push(route.request().url()); return route.abort() })
      await page.evaluate(() => { document.querySelector('iframe')!.contentWindow!.location.hash = '#sessions/codex/loopback-web' })
      const report = frame.getByRole('link', { name: '打开宿主报告' })
      await expect(report).toHaveAttribute('href', '/published/summary?q=proof#details')
      const picture = frame.getByRole('img', { name: '宿主预览图' })
      await expect.poll(() => picture.evaluate(item => (item as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      await expect(frame.getByRole('link', { name: '未配置入口' })).toHaveCount(0)
      await expect(frame.getByText('未配置入口')).toBeVisible()
      await expect(frame.getByRole('img', { name: '禁止请求' })).toHaveCount(0)
      await expect(frame.getByRole('img', { name: '禁止简写' })).toHaveCount(0)
      const opened = page.waitForEvent('popup')
      await report.click()
      const tab = await opened
      await expect(tab.getByRole('heading', { name: `${host} 隔离报告` })).toBeVisible()
      await expect(tab).toHaveURL(origin + '/published/summary?q=proof#details')
      await tab.close()
      expect(loopbackRequests).toEqual([])
      await expect(directoryButton).toHaveCount(0)
      expect((await page.request.get(origin + mount + '/api/peer-directory')).status()).toBe(403)
      await page.evaluate(() => document.body.dispatchEvent(new Event('renew')))
      await expect.poll(async () => {
        const response = await page.request.get(origin + mount + '/api/overview')
        return (await response.json()).viewer?.id
      }).toBe('preview-renewed')
      await directoryButton.click()
      const peerDirectory = frame.getByRole('dialog', { name: '节点通讯录' })
      await expect(peerDirectory.getByText('隔离宿主节点')).toBeVisible()
      await expect(peerDirectory.getByLabel('收件管理令牌')).toHaveCount(0)
      await page.evaluate(() => document.body.dispatchEvent(new Event('sign-out')))
      await expect(page.locator('iframe')).toHaveCount(0)
      await expect.poll(async () => (await page.request.get(origin + mount + '/api/overview')).status()).toBe(401)
      expect((await page.request.get(origin + mount + '/api/peer-directory')).status()).toBe(401)
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      listener.closeAllConnections()
      await new Promise<void>(done => listener.close(() => done()))
      await vite?.close()
      child.kill()
      await exited
      scratch.remove()
    }
  })
}
