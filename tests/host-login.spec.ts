import { expect, test } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { fixtureToken, listening } from './peer-fixture.ts'
import { fixtureAclExportToken, rehearseHostAcl } from './host-acl-migration.ts'
import { hostedPeerFixtureAvailable, rehearseHostedPeerTasks } from './host-peer-tasks.ts'
import { openSidebarMenu } from './context-menu.ts'

test.use({ actionTimeout: 15_000 })

const hosts = [
  { kind: 'codeyun', name: 'CodeYun', directory: process.env.LINGNET_SMOKE_CODEYUN,
    target: 'CODEYUN_DEV_BACKEND_TARGET', feature: 'cluster.lingnet' },
  { kind: 'codehub', name: 'CodeHub', directory: process.env.LINGNET_SMOKE_CODEHUB,
    target: 'CODEHUB_DEV_BACKEND_TARGET', feature: 'cluster.lingnet-preview' },
] as const
const identityPath = '/api/lingnet-host/preview-identity'
const productionIdentityPath = '/api/lingnet-host/production-identity'
const mount = '/cluster/lingnet-preview'
const preview = '/cluster/lingnet-preview'
const canonical = '/cluster/lingnet'
const fixturePath = resolve('tests/host-login-fixture.py')
const legacyPython = process.env.LINGNET_TEST_LEGACY_PYTHON
const legacyRoot = process.env.LINGNET_TEST_LEGACY_ROOT

async function checked(response: Response, status: number) {
  if (response.status !== status) {
    const failure = await response.json().catch(() => ({}))
    const detail = Array.isArray(failure.detail)
      ? failure.detail.map(({ loc, msg }: { loc?: (string | number)[]; msg?: string }) =>
          `${loc?.join('.') ?? 'input'}: ${msg ?? 'invalid'}`).join(', ')
      : failure.detail ?? ''
    throw new Error(`${new URL(response.url).pathname}: expected ${status}, received ${response.status} ${detail}`)
  }
  return response
}

for (const host of hosts) {
  test(`${host.name} login grants and revokes access to LingNet through the real host page`, async ({ page, isMobile }) => {
    test.skip(!host.directory, 'Host repository path is not configured')
    test.setTimeout(240_000)
    const installedDist = process.env['LINGNET_TEST_' + host.kind.toUpperCase() + '_LEGACY_DIST']
    const releaseDist = process.env['LINGNET_TEST_' + host.kind.toUpperCase() + '_RELEASE_DIST']
    if (installedDist || releaseDist) {
      if (!installedDist || !releaseDist || !legacyPython || !legacyRoot) throw new Error('构建产物演练需要两个产物和旧版服务')
    }
    using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-host-login-'))
    const accounts = join(scratch.path, 'accounts')
    mkdirSync(accounts)
    const password = 'T!8pm-' + randomUUID()
    let proxy: RequestListener | undefined
    const gateway = createServer((req, res) => {
      if (proxy) proxy(req, res)
      else res.writeHead(503).end()
    })
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    const socket = gateway.address()
    if (!socket || typeof socket === 'string') throw new Error('隔离网关未启动')
    const origin = `http://127.0.0.1:${socket.port}`
    let backend: ReturnType<typeof spawn> | undefined
    let backendExit: Promise<unknown> | undefined
    let legacy: ReturnType<typeof spawn> | undefined
    let legacyExit: Promise<unknown> | undefined
    let mirror: { child: ReturnType<typeof spawn>; exit: Promise<unknown> } | undefined
    let runtime: ReturnType<typeof spawn> | undefined
    let runtimeExit: Promise<unknown> | undefined
    let web: { close(): Promise<void> } | undefined
    const keys = ['LINGNET_PREVIEW_TARGET', 'LINGNET_PREVIEW_CANONICAL', host.target, 'CODEHUB_LINGNET_TARGET']
    const previous = keys.map(key => [key, process.env[key]] as const)
    try {
      const identityFile = join(scratch.path, 'host-identity-url')
      const legacyData = join(scratch.path, 'legacy-data')
      const mirrorData = join(scratch.path, 'legacy-mirror')
      const legacyHold = join(scratch.path, 'legacy.hold')
      let legacyOrigin: string | undefined
      async function startLegacy(port?: string) {
        legacy = spawn(legacyPython!, ['tests/peer-legacy-fixture.py', 'serve-history'], {
          windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: {
            ...process.env, PYTHONUTF8: '1', PYTHONPATH: legacyRoot,
            LINGNET_FIXTURE_TOKEN: fixtureToken, LINGNET_FIXTURE_HOST_IDENTITY_FILE: identityFile,
            LINGNET_FIXTURE_ACL_EXPORT_TOKEN: fixtureAclExportToken,
            LINGNET_FIXTURE_HISTORY_DATA: legacyData, LINGNET_FIXTURE_HOST_ISSUER: host.kind,
            LINGNET_FIXTURE_MIGRATION_HOLD: legacyHold,
            ...(port ? { LINGNET_FIXTURE_HISTORY_PORT: port, LINGNET_FIXTURE_HISTORY_RESTART: '1' } : {}),
          },
        })
        legacyExit = once(legacy, 'close')
        return listening(legacy)
      }
      async function stopLegacy() {
        if (mirror) {
          mirror.child.kill()
          await mirror.exit
          mirror = undefined
          return
        }
        legacy?.stdin?.end()
        await legacyExit
      }
      if (legacyPython && legacyRoot) legacyOrigin = await startLegacy()
      backend = spawn('uv', ['run', '--no-sync', 'python', '-u', fixturePath, host.kind, accounts, password], {
        cwd: host.directory!, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env, LINGNET_FIXTURE_LEGACY_TARGET: legacyOrigin ?? '' },
      })
      backendExit = once(backend, 'close')
      const backendOrigin = await listening(backend)
      writeFileSync(identityFile, backendOrigin + identityPath)
      const call = (path: string, method = 'GET', data?: unknown, token?: string) => fetch(backendOrigin + path, {
        method, headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: data === undefined ? undefined : JSON.stringify(data),
      })
      await expect.poll(async () => call(identityPath).then(res => res.status).catch(() => 0), { timeout: 20_000 }).toBe(401)
      const register = (username: string) => host.kind === 'codehub'
        ? { real_name: username, username: '', password, confirm_password: password }
        : { username, nickname: username, password }
      const adminName = 'previewadmin'
      if (host.kind === 'codehub') await checked(await call('/api/auth/register', 'POST', register(adminName)), 201)
      const login = async (username: string) => (await checked(await call('/api/auth/login/json', 'POST', { username, password }), 200))
        .json().then(value => value.access_token as string)
      const admin = await login(adminName)
      async function registerMember(name: string) {
        if (host.kind === 'codehub') await checked(await call('/api/admin/registration-whitelist', 'POST',
          { real_name: name, username: name, role: 'user', note: '' }, admin), 201)
        const result = await (await checked(await call('/api/auth/register', 'POST', register(name)),
          host.kind === 'codehub' ? 201 : 200)).json()
        return { id: String(result.id), token: await login(name) }
      }
      const user = 'previewmember'
      const member = await registerMember(user)
      const token = member.token
      const ancestors = host.kind === 'codeyun' ? { 'cluster-tools': 'allow' } : {}
      const grant = (decision: 'allow' | 'deny', id = member.id) =>
        call('/api/admin/feature-access/subjects/users/' + id, 'PUT', { overrides: { ...ancestors, [host.feature]: decision } }, admin)
      const accountPath = identityPath + '/accounts/'
      await checked(await call(accountPath + member.id), 401)
      await checked(await call(accountPath + member.id, 'GET', undefined, token), 403)
      const readTarget = async (id: string) => {
        const response = await checked(await call(accountPath + id, 'GET', undefined, admin), 200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        return response.json()
      }
      expect(await readTarget('9223372036854775807')).toEqual({
        issuer: host.kind, id: '9223372036854775807', exists: false,
      })
      await checked(await grant('deny'), 200)
      await checked(await call(identityPath, 'GET', undefined, token), 403)
      expect(await readTarget(String(member.id))).toMatchObject({ active: true, preview: false, canonical: false })
      await checked(await grant('allow'), 200)
      const verified = await (await checked(await call(identityPath, 'GET', undefined, token), 200)).json()
      expect(verified).toEqual({ id: String(member.id), name: user, issuer: host.kind, superuser: false })
      expect(await readTarget(String(member.id))).toEqual({
        id: String(member.id), issuer: host.kind, exists: true, active: true,
        preview: true, canonical: host.kind === 'codeyun', superuser: false,
      })
      const startRuntime = (path: string, directory: string) =>
        spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
          ...process.env, LINGNET_IN_MEMORY: '0', LINGNET_DATA_DIR: join(scratch.path, directory), LINGNET_NATIVE: '0',
          LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_PORT: '0', LINGNET_MOUNT_PATH: mount,
          LINGNET_HOST_VERIFY_URL: backendOrigin + path, LINGNET_HOST_ORIGIN: origin,
        } })
      runtime = startRuntime(identityPath, 'lingnet')
      runtimeExit = once(runtime, 'close')
      process.env.LINGNET_PREVIEW_TARGET = await listening(runtime)
      process.env[host.target] = backendOrigin
      if (host.kind === 'codehub') process.env.CODEHUB_LINGNET_TARGET = legacyOrigin ?? backendOrigin
      const frontend = join(host.directory!, 'frontend')
      const viteModule = await import(pathToFileURL(join(frontend, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href)
      async function closeFrontend() {
        proxy = undefined
        await web?.close()
        web = undefined
      }
      async function startFrontend(cutover: boolean) {
        await closeFrontend()
        process.env.LINGNET_PREVIEW_CANONICAL = cutover ? '1' : '0'
        const frontendServer = await viteModule.createServer({
          root: frontend, configFile: join(frontend, 'vite.config.ts'), cacheDir: join(scratch.path, 'vite'),
          build: { outDir: join(scratch.path, 'vite-static') },
          server: { middlewareMode: true, ws: false, watch: null },
        })
        web = frontendServer
        proxy = (req, res) => frontendServer.middlewares(req, res, () => res.writeHead(404).end())
      }
      async function startPackagedFrontend(dist: string, cutover: boolean) {
        await closeFrontend()
        if (host.kind === 'codehub') {
          const child = spawn('uv', ['run', '--no-sync', 'python', '-u', fixturePath, host.kind, accounts, password], {
            cwd: host.directory!, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: {
              ...process.env, LINGNET_FIXTURE_LEGACY_TARGET: legacyOrigin!, LINGNET_FIXTURE_CODEHUB_DIST: dist,
              LINGNET_FIXTURE_CODEHUB_PREVIEW: cutover ? process.env.LINGNET_PREVIEW_TARGET! : '',
            },
          })
          const exited = once(child, 'close')
          web = { async close() { child.stdin?.end(); await exited } }
          const target = new URL(await listening(child))
          await expect.poll(() => fetch(new URL('/api/health', target)).then(response => response.status).catch(() => 0)).toBe(200)
          proxy = (req, res) => {
            const upstream = request(target, { path: req.url, method: req.method, headers: req.headers }, response => {
              res.writeHead(response.statusCode!, response.rawHeaders)
              response.once('error', () => res.destroy())
              response.pipe(res)
            })
            upstream.once('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy() })
            res.once('close', () => upstream.destroy())
            req.pipe(upstream)
          }
          return
        }
        const frontendServer = await viteModule.preview({
          root: frontend, configFile: join(frontend, 'vite.config.ts'),
          build: { outDir: dist }, preview: { host: '127.0.0.1', port: 0, strictPort: true },
        })
        web = frontendServer
        proxy = (req, res) => frontendServer.middlewares(req, res, () => res.writeHead(404).end())
      }
      await startFrontend(false)

      async function signIn(name: string, destination: string) {
        await page.goto(origin + '/login?redirect=' + encodeURIComponent(destination))
        await expect(page.getByRole('heading', { name: '登录 ' + host.name })).toBeVisible({ timeout: 45_000 })
        await page.locator('input[autocomplete="username"]').fill(name)
        await page.locator('input[autocomplete="current-password"]').fill(password)
        await page.getByRole('button', { name: '登录', exact: true }).click()
      }
      await signIn(user, preview)
      const frame = page.frameLocator('iframe[title="灵网隔离预演"]')
      await expect(frame.locator('main.workspace')).toBeVisible({ timeout: 30_000 })
      if (!(await frame.getByRole('complementary', { name: '会话列表' }).isVisible())) {
        await frame.getByRole('button', { name: '会话列表', exact: true }).click({ timeout: 10_000 })
      }
      await (await openSidebarMenu(page, isMobile, frame)).getByRole('menuitem', { name: '新建分组' }).click()
      const editor = frame.getByRole('dialog', { name: '新建分组' })
      await editor.getByRole('textbox', { name: '分组名称' }).fill('隔离登录验收')
      await editor.getByRole('button', { name: '创建', exact: true }).click()
      await expect(frame.getByText('隔离登录验收', { exact: true })).toBeVisible()
      const overview = origin + mount + '/api/overview'
      const state = await page.request.get(overview)
      expect(state.status()).toBe(200)
      const workspace = await state.json()
      expect(workspace.viewer).toEqual({ id: String(member.id), name: user, superuser: false })
      expect(workspace.folders).toEqual([expect.objectContaining({ name: '隔离登录验收', permission: 'manage' })])
      await checked(await grant('deny'), 200)
      const revoked = await page.request.get(overview)
      expect(revoked.status()).toBe(401)

      if (!legacyOrigin) return
      await test.step('canonical entry switches to LingNet and rolls back to the real old frontend', async () => {
        const oldIdentity = async (address = origin) => {
          const manifests = []
          for (const prefix of ['lingnet', 'device-agent']) {
            const response = await page.request.get(address + '/api/' + prefix + '/manifest', {
              headers: { Authorization: 'Bearer ' + fixtureToken },
            })
            expect(response.status()).toBe(200)
            const manifest = await response.json()
            expect(manifest.lingnet.node_id).toBe('ln-legacy-fixture')
            manifests.push([manifest.lingnet.node_id, manifest.agent.implementation, manifest.agent.version])
          }
          return manifests
        }
        await checked(await grant('allow'), 200)
        const legacyIdentity = await oldIdentity()
        if (host.kind === 'codehub') {
          await page.goto(origin + canonical)
          await expect(page.getByText('当前账号无权访问该功能')).toBeVisible()
          await page.evaluate(() => localStorage.clear())
          await page.context().clearCookies()
          await signIn(adminName, canonical)
        } else await page.goto(origin + canonical)
        const oldPage = host.kind === 'codeyun' ? page.getByRole('navigation', { name: '灵网主导航' })
          : page.locator('.lingnet-page')
        await expect(oldPage).toBeVisible({ timeout: 35_000 })
        await expect(page.locator('iframe[title="灵网隔离预演"]')).toHaveCount(0)

        // Retire the existing page's asynchronous navigation before replacing its frontend.
        await page.goto('about:blank')
        await startFrontend(true)
        await page.goto(origin + canonical)
        await expect(frame.locator('main.workspace')).toBeVisible({ timeout: 30_000 })
        expect(new URL(page.url()).pathname).toBe(canonical)
        expect(await oldIdentity()).toEqual(legacyIdentity)
        const account = await page.request.get(overview)
        expect(account.status()).toBe(200)
        const owner = (await account.json()).viewer.id
        const target = { ai: 'codex', id: 'canonical-cutover' }
        const submitted = await page.request.post(origin + mount + '/api/submissions', {
          headers: { Origin: origin }, multipart: { payload: JSON.stringify({
            id: 'canonical-smoke', text: '隔离切换投递', owner,
            target: { draft: { ...target, folder: workspace.folders[0].id, parent: null } },
          }) },
        })
        expect(submitted.status(), await submitted.text()).toBe(200)
        const conversation = async () => {
          const response = await page.request.get(origin + mount + '/api/sessions/codex/' + target.id)
          expect(response.status()).toBe(200)
          return response.json()
        }
        await expect.poll(async () => (await conversation()).messages.length).toBe(2)
        const sent = (await conversation()).messages
        await page.goto(origin + canonical + '#sessions/codex/' + target.id)
        await page.reload()
        await expect(frame.locator('article.message.user').getByText('隔离切换投递', { exact: true })).toBeVisible()

        await page.goto('about:blank')
        await startFrontend(false)
        await page.goto(origin + canonical)
        await expect(oldPage).toBeVisible({ timeout: 35_000 })
        await expect(page.locator('iframe[title="灵网隔离预演"]')).toHaveCount(0)
        expect(await oldIdentity()).toEqual(legacyIdentity)
        await page.goto(origin + preview)
        await expect(frame.locator('main.workspace')).toBeVisible()
        expect(await conversation()).toMatchObject({ messages: sent, queue: [] })

        if (installedDist && releaseDist) {
          await test.step('packaged frontend activates and rolls back at the same address', async () => {
            const openPackage = async (dist: string, cutover = false, hash = '') => {
              await page.goto('about:blank')
              await startPackagedFrontend(dist, cutover)
              const entry = await page.goto(origin + canonical + hash)
              expect(entry?.status()).toBe(200)
              expect(await entry!.text()).not.toContain('/@vite/client')
            }
            const checkLegacyPackage = async () => {
              if (host.kind === 'codehub') {
                const headers = (credential: string) => ({ Authorization: 'Bearer ' + credential })
                for (const prefix of ['lingnet', 'device-agent']) {
                  const response = await page.request.get(origin + '/api/' + prefix + '/manifest', { headers: headers(admin) })
                  expect(response.status()).toBe(404)
                }
                const sessions = origin + '/api/lingnet/admin/sessions'
                expect((await page.request.get(sessions, { headers: headers(admin) })).status()).toBe(200)
                expect((await page.request.get(sessions, { headers: headers(token) })).status()).toBe(403)
              }
              expect(await oldIdentity(host.kind === 'codehub' ? legacyOrigin : origin)).toEqual(legacyIdentity)
            }
            await openPackage(installedDist)
            await expect(oldPage).toBeVisible({ timeout: 35_000 })
            await expect(page.locator('iframe[title="灵网隔离预演"]')).toHaveCount(0)
            await checkLegacyPackage()
            await openPackage(releaseDist, true, '#sessions/codex/' + target.id)
            await expect(frame.locator('article.message.user').getByText('隔离切换投递', { exact: true })).toBeVisible({ timeout: 30_000 })
            await checkLegacyPackage()
            expect(await conversation()).toMatchObject({ messages: sent, queue: [] })
            if (host.kind === 'codehub') {
              const identity = await (await checked(await call(productionIdentityPath, 'GET', undefined, admin), 200)).json()
              await checked(await call(productionIdentityPath, 'GET', undefined, token), 403)
              const previewRuntime = process.env.LINGNET_PREVIEW_TARGET!
              const production = startRuntime(productionIdentityPath, 'codehub-production')
              const productionExit = once(production, 'close')
              try {
                process.env.LINGNET_PREVIEW_TARGET = await listening(production)
                await openPackage(releaseDist, true)
                await expect(frame.locator('main.workspace')).toBeVisible({ timeout: 30_000 })
                const verified = await page.request.get(overview)
                expect(verified.status(), await verified.text()).toBe(200)
                const account = await verified.json()
                expect(account.viewer).toMatchObject({ id: identity.id, superuser: true })
              } finally {
                try {
                  await page.goto('about:blank')
                  await closeFrontend()
                }
                finally {
                  process.env.LINGNET_PREVIEW_TARGET = previewRuntime
                  production.kill()
                  await productionExit
                }
              }
            }
            await openPackage(installedDist)
            await expect(oldPage).toBeVisible({ timeout: 35_000 })
            await expect(page.locator('iframe[title="灵网隔离预演"]')).toHaveCount(0)
            await checkLegacyPackage()
            if (host.kind === 'codehub') {
              const unmounted = await page.request.get(origin + mount + '/api/health')
              expect(unmounted.headers()['content-type']).toContain('text/html')
            }
          })
        }
      })
      if (hostedPeerFixtureAvailable) await test.step('hosted native node reception mounts and rolls back independently', async () => {
        await rehearseHostedPeerTasks({ page, scratch: scratch.path, origin, mount, verifier: backendOrigin + identityPath, admin, member: token,
          previousRuntime: process.env.LINGNET_PREVIEW_TARGET!, async mountCandidate(runtime) {
            process.env.LINGNET_PREVIEW_TARGET = runtime
            await startFrontend(false)
          },
        })
      })
      await test.step('legacy ACL migrates to the isolated host accounts', async () => {
        const accounts = { manage: member, edit: await registerMember('previeweditor'),
          read: await registerMember('previewreader'), outside: await registerMember('previewoutside') }
        for (const { id } of Object.values(accounts)) await checked(await grant('allow', id), 200)
        await rehearseHostAcl({ page, scratch: scratch.path, origin, mount, legacy: legacyOrigin,
          legacyPython: legacyPython!, legacyRoot: legacyRoot!, legacyData,
          issuer: host.kind, verifier: backendOrigin + identityPath, admin, accounts,
          async mountCandidate(runtime, cutover = false) {
            process.env.LINGNET_PREVIEW_TARGET = runtime
            await startFrontend(cutover)
          },
          stopLegacy,
          async startLegacyMirror(accounts) {
            const status = async () => (await checked(await fetch(legacyOrigin! + '/_runtime/migration-hold',
              { signal: AbortSignal.timeout(5000) }), 200)).json()
            const holdId = randomUUID().replaceAll('-', '')
            const open = await status()
            expect(open.state).toBe('open')
            writeFileSync(legacyHold, holdId, { flag: 'wx' })
            const seal = { state: 'held', holdId, instance: open.instance, writes: 0 }
            await expect.poll(status).toMatchObject(seal)
            const write = await fetch(legacyOrigin! + '/api/lingnet/admin/sessions/folders', {
              method: 'POST', signal: AbortSignal.timeout(5000),
              headers: { Authorization: 'Bearer ' + fixtureAclExportToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: '停写期间禁止新增' }),
            })
            expect(write.status).toBe(503)
            expect(write.headers.get('Retry-After')).toBe('5')
            const { stdout } = await promisify(execFile)(legacyPython!, ['-m', 'lingnet', '--data-dir', legacyData,
              'stage-migration-mirror', mirrorData, '--source-stopped', '--runner-home', join(scratch.path, 'legacy-runner-home'),
              '--runtime-hold-port', new URL(legacyOrigin!).port, '--runtime-hold-id', holdId], {
              cwd: legacyRoot, windowsHide: true, timeout: 30_000, env: { ...process.env, PYTHONUTF8: '1' },
            })
            expect(JSON.parse(stdout)).toMatchObject({ mode: 'stopped-copy', sourceRuntimeInstance: seal.instance,
              runner_history: { files: { '.codex': host.kind === 'codeyun' ? 2 : 1 } } })
            expect(await status()).toMatchObject(seal)
            await stopLegacy()
            const runnerHome = join(mirrorData, 'runner-home')
            const child = spawn(legacyPython!, ['-m', 'lingnet', '--data-dir', mirrorData, 'serve-migration-mirror', '--port', '0',
              '--host-identity', backendOrigin + identityPath, '--host-issuer', host.kind, '--host-accounts', accounts], {
              cwd: legacyRoot, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: {
                ...process.env, PYTHONUTF8: '1', HOME: runnerHome, USERPROFILE: runnerHome,
                CODEX_HOME: join(runnerHome, '.codex'), CLAUDE_CONFIG_DIR: join(runnerHome, '.claude'), DSH_HOME: join(runnerHome, '.dsh'),
              },
            })
            mirror = { child, exit: once(child, 'close') }
            const lines: string[] = []
            for await (const line of createInterface({ input: child.stderr! })) {
              const endpoint = /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1]
              if (endpoint) return { origin: endpoint, data: mirrorData }
              lines.push(line)
              if (lines.length > 5) lines.shift()
            }
            throw new Error('宿主迁移镜像未启动：' + lines.join('\n'))
          },
          async restoreLegacy() {
            unlinkSync(legacyHold)
            expect(await startLegacy(new URL(legacyOrigin!).port)).toBe(legacyOrigin)
            await startFrontend(false)
            await page.goto(origin + canonical)
            const oldPage = host.kind === 'codeyun' ? page.getByRole('navigation', { name: '灵网主导航' })
              : page.locator('.lingnet-page')
            await expect(oldPage).toBeVisible({ timeout: 35_000 })
            await expect(page.locator('iframe[title="灵网隔离预演"]')).toHaveCount(0)
          },
        })
      })
    } finally {
      gateway.closeAllConnections()
      await new Promise<void>(done => gateway.close(() => done()))
      await web?.close()
      runtime?.kill()
      await runtimeExit
      backend?.stdin?.end()
      await backendExit
      mirror?.child.kill()
      await mirror?.exit
      legacy?.stdin?.end()
      await legacyExit
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
}
