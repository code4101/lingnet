import { expect, test, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Repository } from '../server/repository.ts'
import { stageLegacyHostedTakeover } from '../server/legacy-acl.ts'
import { workspaceFileDigest } from '../server/storage-snapshot.ts'
import { listening } from './peer-fixture.ts'
import { openComposerOptions } from './composer-options.ts'
import { chooseComposerOption } from './composer-select.ts'
import { openContext, openSidebarSettings } from './context-menu.ts'

for (const ownerNative of [false, true]) test(ownerNative ? 'the verified owner uses original Claude permission on new and continued chats'
  : 'a Claude draft can send with runner defaults when its migrated folder permission is unavailable', async ({ page, context, isMobile }) => {
  test.setTimeout(90_000)
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-permission-'))
  let runtime: string | undefined
  const host = createServer((req, res) => {
    if (req.url === '/identity') {
      const id = req.headers.authorization === 'Bearer fixture-admin' ? 'admin'
        : req.headers.authorization === 'Bearer fixture-editor' ? 'editor' : undefined
      if (!id) return res.writeHead(401).end()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id, name: id, superuser: true, issuer: 'codeyun',
      }))
    }
    if (!runtime || !req.url) return res.writeHead(404).end()
    const url = new URL(req.url, runtime)
    const upstream = request(url, { method: req.method, headers: { ...req.headers, host: url.host } }, result => {
      res.writeHead(result.statusCode!, result.headers)
      result.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end() })
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('隔离身份服务未监听')
  const origin = 'http://127.0.0.1:' + address.port
  const binding = { issuer: 'codeyun', origin, verifier: origin + '/identity' } as const
  const source = join(scratch.path, 'source'), destination = join(scratch.path, 'native')
  const suggestionGate = join(scratch.path, 'release-suggestion')
  const file = join(source, 'preview.sqlite'), evidence = 'b'.repeat(64)
  const directories = [join(scratch.path, 'after-anchor'), join(scratch.path, 'at-tail')] as const
  const codexLog = join(scratch.path, 'codex-workdirs.jsonl')
  const codexFolder = { id: 'codex-queue-group', name: '队列目录', harness: 'codex', color: '#516e90', writable: true } as const
  try {
    mkdirSync(source)
    if (ownerNative) directories.forEach(path => mkdirSync(path))
    const repo = new Repository(file)
    try {
      const batch = repo.beginLegacyBatch()
      batch.add({
        session: { ai: 'claude-code', id: 'previous-session', folder: 'legacy-group', name: '原会话',
          parent: null, archived: false, updatedAt: 1000, status: 'idle', memoCount: 0, queueCount: 0,
          legacyPermissionMode: 'bypassPermissions' },
        folder: { id: 'legacy-group', name: '灵网', harness: 'claude-code', color: '#6e8099', writable: true,
          permissionDefaults: { 'claude-code': 'bypassPermissions' } },
        messages: [], receipts: [],
      })
      if (ownerNative) for (const id of ['queue-directory', 'queue-directory-other']) {
        batch.add({
          session: { ai: 'codex', id, folder: codexFolder.id, name: id, model: 'gpt-5.4', cwd: scratch.path,
            parent: null, archived: false, updatedAt: 1000, status: 'idle', memoCount: 0, queueCount: 0,
            legacyPermissionMode: 'read-only' },
          folder: codexFolder, messages: [], receipts: [],
        })
      }
      batch.seal(evidence)
    } finally { repo.close() }
    const folderIds = ownerNative ? ['legacy-group', codexFolder.id] : ['legacy-group']
    Repository.sealLegacyAcl(file, binding, evidence, folderIds.map(id =>
      ({ id, owner: 'admin', grants: { manage: ['admin'], edit: ['editor'], read: [] } })))
    writeFileSync(join(source, 'legacy-acl.json'), JSON.stringify({
      format: 'lingnet-legacy-hosted-acl-v1', target: binding, evidenceSha256: evidence,
      databaseSha256: await workspaceFileDigest(file), sessions: ownerNative ? 3 : 1, folders: folderIds.length,
    }))
    await stageLegacyHostedTakeover(source, destination, true)
    const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0',
      LINGNET_LEGACY_URL: '', LINGNET_MOUNT_PATH: '', LINGNET_DATA_DIR: destination, LINGNET_WORKDIR: scratch.path,
      LINGNET_LEGACY_HOSTED_TAKEOVER: '1', LINGNET_LEGACY_WRITE_REHEARSAL: '0', LINGNET_HOST_TOOL_APPROVALS: '1',
      LINGNET_CLAUDE_APPROVALS: '1',
      LINGNET_ACL_REHEARSAL_ISSUER: binding.issuer, LINGNET_HOST_VERIFY_URL: binding.verifier, LINGNET_HOST_ORIGIN: origin,
      LINGNET_CLAUDE_EXECUTABLE: resolve('tests/claude-catalog-fixture.mjs'), LINGNET_CLAUDE_HOME: join(scratch.path, 'claude'),
      LINGNET_CLAUDE_MODEL: 'fixture-haiku', LINGNET_CLAUDE_DISCOVER: '0',
      LINGNET_CLAUDE_SUPPLIERS: ownerNative ? '[{"id":"backup","label":"备用供应"}]' : '[]',
      LINGNET_CLAUDE_SUPPLIER_BACKUP_MODEL: 'fixture-haiku',
      LINGNET_CLAUDE_SUPPLIER_BACKUP_HOME: join(scratch.path, 'claude-backup'),
      LINGNET_CLAUDE_ENV_CATALOG_TEST_MODE: ownerNative ? 'owner-native' : 'continuation',
      LINGNET_CLAUDE_ENV_SUGGESTION_GATE: suggestionGate,
      LINGNET_LEGACY_WEB_OWNER: ownerNative ? 'admin' : '',
      LINGNET_WORKDIRS: JSON.stringify(ownerNative ? directories : []), LINGNET_WORKDIR_ROOTS: '[]',
      LINGNET_CODEX_HOME: ownerNative ? join(scratch.path, 'codex') : '',
      LINGNET_CODEX_EXECUTABLE: ownerNative ? resolve('tests/session-renewal-fixture.mjs') : '',
      LINGNET_CODEX_MODEL: 'gpt-5.4', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
      LINGNET_CODEX_ENV_CODEX_QUEUE_TEST_LOG: codexLog, LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
      LINGNET_LEGACY_HOSTED_PERMISSION_MODES: ownerNative
        ? '{"claude-code":["default","acceptEdits","plan","auto","bypassPermissions"]}' : '{}',
    } })
    const exited = once(child, 'close')
    try {
      runtime = await listening(child)
      await context.setExtraHTTPHeaders({ authorization: 'Bearer fixture-admin' })
      const overview = async () => (await page.request.get(origin + '/api/overview')).json()
      const original = { mode: 'bypassPermissions', available: ownerNative, ...(ownerNative ? { direct: true } : {}) }
      const claudeFolder = (view: { folders: Array<{ id: string; draftPermissions: Record<string, unknown> }> }) =>
        view.folders.find(folder => folder.id === 'legacy-group')!
      expect(claudeFolder(await overview()).draftPermissions['claude-code']).toEqual(original)
      await page.goto(origin)
      await page.getByRole('button', { name: '新建 灵网 会话', exact: true }).click()
      if (!ownerNative) {
        // 未开放任何 Claude 档位时不显示会话级权限，运行器按默认权限执行。
        await expect(page.getByRole('combobox', { name: '运行权限' })).toHaveCount(0)
        await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
      }
      // 工作目录不按运行器区分，草稿和已有会话都默认展示。
      await expect(page.getByLabel('会话工作目录', { exact: true })).toBeVisible()
      await page.getByRole('textbox', { name: '消息' }).fill('新会话续问权限验收')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText(ownerNative ? 'Claude 原生权限已验证' : 'Claude 运行权限已验证', { exact: true })).toBeVisible()
      const after = await overview()
      expect(after.sessions.find((session: { name: string }) => session.name === '新会话续问权限验收'))
        .toMatchObject({ ai: 'claude-code', folder: 'legacy-group' })
      expect(claudeFolder(after).draftPermissions['claude-code']).toEqual(original)
      const fresh = after.sessions.find((session: { name: string }) => session.name === '新会话续问权限验收')
      const conversation = async () => (await page.request.get(origin + '/api/sessions/claude-code/' + fresh.id)).json()
      await expect.poll(async () => (await conversation()).turn).toBe(null)
      expect((await conversation()).promptSuggestion).toBeUndefined()
      const editor = page.getByRole('textbox', { name: '消息' })
      await editor.fill('自己写的草稿')
      writeFileSync(suggestionGate, '')
      await expect.poll(async () => (await conversation()).promptSuggestion?.text).toBe('请展开下一步的做法')
      await expect(editor).toHaveValue('自己写的草稿')
      await expect(page.getByRole('button', { name: '填入下一句建议' })).toHaveCount(0)
      await editor.fill('')
      if (isMobile) await page.getByRole('button', { name: '填入下一句建议' }).tap()
      else {
        await expect(editor).toHaveAttribute('placeholder', '请展开下一步的做法（Tab 填入）')
        await editor.press('Tab')
      }
      await expect(editor).toHaveValue('请展开下一步的做法')
      expect((await conversation()).messages.filter((message: { role: string }) => message.role === 'user')).toHaveLength(1)
      if (ownerNative) {
        unlinkSync(suggestionGate)
        const send = page.getByRole('button', { name: '发送', exact: true })
        const answerCount = async () => (await conversation()).messages.filter((message: { role: string }) => message.role === 'assistant').length
        await editor.fill('第二轮续问权限验收')
        await send.click()
        await expect.poll(answerCount).toBe(2)
        expect((await conversation()).promptSuggestion).toBeUndefined()
        await editor.fill('第三轮续问权限验收')
        await send.click()
        await expect.poll(answerCount, { timeout: 4500 }).toBe(3)
        writeFileSync(suggestionGate, '')
      }
      await page.goto(origin + '/#sessions/claude-code/previous-session')
      await page.getByRole('textbox', { name: '消息' }).fill('旧会话续问权限验收')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText(ownerNative ? 'Claude 原生权限已验证' : 'Claude 运行权限已验证', { exact: true })).toBeVisible()
      if (ownerNative) {
        const otherView = await (await page.request.get(origin + '/api/overview', { headers: { Authorization: 'Bearer fixture-editor' } })).json()
        expect(otherView.ownerNativeDefaults).toBeUndefined()
        // 档位已在接管运行器中开放，非所有者的管理员可分组成员也能显式继承。
        expect(claudeFolder(otherView).draftPermissions['claude-code'])
          .toEqual({ mode: 'bypassPermissions', available: true, direct: true })

        const sessionPath = origin + '/api/sessions/claude-code/previous-session'
        const permission = page.getByRole('combobox', { name: '运行权限' })
        const sessionDirectory = page.getByLabel('会话工作目录', { exact: true })
        if (isMobile) {
          // 底栏放不下时运行权限最优先省略；当前档位始终显示在会话标题栏。
          // 加号合并后空间足够时按钮会保留，这里只核对标题栏和目录仍可用。
          await expect(page.getByText(/运行权限 跳过审批/)).toBeVisible()
          await expect(sessionDirectory).toBeVisible()
          await expect(sessionDirectory).toBeEnabled()
        } else {
          await expect(permission).toBeVisible()
          await expect(permission).toHaveCount(1)
          await expect(page.getByLabel(/^本条权限/)).toHaveCount(0)
          // 会话栏贴在窗口底部，权限列表必须向上展开，不能被窗口下边缘裁掉。
          await permission.click()
          const permissionMenu = page.getByRole('listbox', { name: '运行权限' })
          await expect(permissionMenu).toBeVisible()
          expect(await permissionMenu.getByRole('option').evaluateAll(options => options.map(option => option.getAttribute('data-value'))))
            .toEqual(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'])
          const triggerBox = await permission.boundingBox()
          const menuBox = await permissionMenu.boundingBox()
          expect(triggerBox && menuBox && menuBox.y + menuBox.height <= triggerBox.y + 1).toBe(true)
          await permissionMenu.getByRole('option', { name: '计划模式' }).click()
          await expect.poll(async () => (await (await page.request.get(sessionPath)).json()).session.legacyPermissionMode).toBe('plan')
          await page.reload()
          await expect(page.getByRole('combobox', { name: '运行权限' })).toHaveAttribute('data-value', 'plan')
          // 迁移会话也是 Claude，但工作目录入口默认展示，不再只给 Codex。
          await expect(sessionDirectory).toBeVisible()
          await expect(sessionDirectory).toBeEnabled()
          await chooseComposerOption(page.getByRole('combobox', { name: '运行权限' }), 'bypassPermissions')
          await expect.poll(async () => (await (await page.request.get(sessionPath)).json()).session.legacyPermissionMode)
            .toBe('bypassPermissions')
          // 只有会话栏配置里显式选择隐藏时，运行权限按钮才消失；恢复后立即回到默认展示。
          const sidebar = page.getByRole('complementary', { name: '会话列表' })
          const settings = await openSidebarSettings(page, false, sidebar)
          const permissionSetting = settings.getByRole('region', { name: '运行权限按钮' })
          await permissionSetting.getByRole('radio', { name: '隐藏' }).check()
          await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
          await expect(page.getByRole('combobox', { name: '运行权限' })).toHaveCount(0)
          await openSidebarSettings(page, false, sidebar)
          await permissionSetting.getByRole('radio', { name: '显示' }).check()
          await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
          await expect(page.getByRole('combobox', { name: '运行权限' })).toBeVisible()
        }
        const originalConversation = async () => (await page.request.get(sessionPath)).json()
        await expect.poll(async () => (await originalConversation()).turn).toBeNull()
        expect((await page.request.put(sessionPath + '/queue/paused', { data: { paused: true } })).ok()).toBe(true)
        expect((await page.request.put(sessionPath + '/model', { data: { supplier: 'backup', model: 'fixture-haiku' } })).ok()).toBe(true)
        await page.getByRole('textbox', { name: '消息' }).fill('排队设置验收')
        await page.getByRole('button', { name: '发送', exact: true }).click()
        const queue = page.getByLabel('消息队列')
        const anchor = queue.locator('.queue-row').filter({ hasText: '排队设置验收' })
        // 等乐观行换成正式队列行再开右键菜单：菜单项取自界面快照，只确认服务端队列会早一步。
        await expect.poll(async () => {
          if (await anchor.count() !== 1) return false
          return !(await anchor.evaluate(row => row.classList.contains('queue-row-pending')))
        }, { timeout: 15_000 }).toBe(true)
        await expect.poll(async () => {
          const id = await anchor.getAttribute('data-queue-id')
          return !!id && (await originalConversation()).queue.some((row: { id: string }) => row.id === id)
        }).toBe(true)
        const menu = page.getByRole('menu', { name: '队列操作' })
        await openContext(page, anchor.locator('.queued-state'), menu, isMobile)
        await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
        await menu.getByRole('menuitem', { name: '在此后切换当前模型' }).click()
        const snapshot = { captured: true, supplier: 'backup', cwd: scratch.path, permissionMode: 'bypassPermissions' }
        await expect.poll(async () => (await originalConversation()).queue[1]?.control).toEqual({
          kind: 'model', model: 'fixture-haiku', effort: null, runtime: snapshot,
        })
        const control = queue.locator('.queue-row').filter({ hasText: '切换模型 · fixture-haiku' })
        await expect(control.locator('.queued-text')).toHaveAttribute('title', /备用供应/)
        await control.locator('.queued-text').dblclick()
        const edit = page.getByRole('dialog', { name: '编辑队列控制项', exact: true })
        const supplier = edit.getByRole('combobox', { name: '切换到供应' })
        await expect(supplier).toHaveValue('backup')
        // 只改已排队项的模型档位，核对捕获的运行权限快照随编辑保留。
        await edit.getByRole('combobox', { name: '切换到模型' }).selectOption('@default')
        await edit.getByRole('button', { name: '保存', exact: true }).click()
        await expect(edit).toHaveCount(0)
        const saved = await originalConversation()
        expect(saved.queue[1].control).toEqual({ kind: 'model', model: null, effort: null, runtime: snapshot })
        expect(saved.session.supplier).toBe('backup')
        expect(saved.messages.filter((message: { role: string }) => message.role === 'user')).toHaveLength(1)
        await verifyQueuedDirectories(page, origin, scratch.path, directories, codexLog, isMobile)
      }
    } finally {
      child.kill()
      await exited
    }
  } finally {
    host.closeAllConnections()
    await new Promise<void>(done => host.close(() => done()))
  }
})

async function verifyQueuedDirectories(page: Page, origin: string, original: string, [anchored, tail]: readonly [string, string],
  log: string, isMobile: boolean) {
  const id = 'queue-directory'
  const path = origin + '/api/sessions/codex/' + id
  const conversation = async () => (await page.request.get(path)).json()
  const queue = page.getByLabel('消息队列')
  const directory = page.getByLabel('会话工作目录', { exact: true })
  async function chooseDirectory(path: string) {
    await directory.click()
    await page.getByRole('menuitemradio', { name: path.split(/[\\/]/).filter(Boolean).at(-1)!, exact: true }).click()
  }
  async function append(name: string) {
    await openComposerOptions(page, '添加')
    await page.getByRole('button', { name, exact: true }).click()
  }
  async function queueMessage(text: string) {
    await page.getByRole('textbox', { name: '消息', exact: true }).fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(queue.getByText(text, { exact: true })).toBeVisible()
    // 乐观行先在界面上出现；右键菜单读的是界面快照，要等它换成正式队列行。
    const row = queue.locator('.queue-row').filter({ hasText: text })
    await expect.poll(async () => {
      if (await row.count() !== 1) return false
      return !(await row.evaluate(item => item.classList.contains('queue-row-pending')))
    }, { timeout: 15_000 }).toBe(true)
    await expect.poll(async () => {
      const id = await row.getAttribute('data-queue-id')
      return !!id && (await conversation()).queue.some((item: { id: string }) => item.id === id)
    }).toBe(true)
  }

  await page.goto(origin + '/#sessions/codex/' + id)
  await append('暂停器')
  await expect(queue.getByText('暂停在此处')).toBeVisible()
  await queueMessage('使用原目录')
  await chooseDirectory(anchored)
  const menu = page.getByRole('menu', { name: '队列操作' })
  const row = queue.locator('.queue-row').filter({ hasText: '使用原目录' })
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await menu.getByRole('menuitem', { name: '在此后切换当前模型', exact: true }).click()
  await expect.poll(async () => (await conversation()).queue[2]?.control?.runtime?.cwd).toBe(anchored)
  await queueMessage('使用插入位置的目录')
  await chooseDirectory(tail)
  await append('模型切换')
  await expect.poll(async () => (await conversation()).queue[4]?.control?.runtime?.cwd).toBe(tail)
  await queueMessage('使用队尾目录')
  await expect.poll(async () => (await conversation()).queue.length).toBe(6)
  const before = await conversation()
  expect(before.session.cwd).toBe(original)
  expect(before.messages).toEqual([])
  expect(before.queue.map((row: { text: string; control?: { kind: string } }) => row.control?.kind ?? row.text))
    .toEqual(['pause', '使用原目录', 'model', '使用插入位置的目录', 'model', '使用队尾目录'])

  const post = (id: string, cwd: string) => page.request.post(path + '/queue/controls', { data: { id, control: { kind: 'current-model', cwd } } })
  expect((await post(before.queue[4].id, tail)).status()).toBe(200)
  expect((await post(before.queue[4].id, anchored)).status()).toBe(409)
  expect((await post('outside-directory', resolve(original, '..'))).status()).toBe(422)
  expect((await conversation()).queue).toHaveLength(6)
  await queue.getByRole('button', { name: '删除暂停器并立即继续', exact: true }).click()
  await expect.poll(async () => (await conversation()).messages.length).toBe(6)
  expect((await conversation()).session.cwd).toBe(tail)
  expect(readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row).cwd)).toEqual([original, anchored, tail])

  await page.goto(origin + '/#sessions/codex/queue-directory-other')
  await expect(directory).toContainText(original.split(/[\\/]/).filter(Boolean).at(-1)!)
  await expect(directory).toHaveAttribute('title', original)
}
