import { expect, test } from '@playwright/test'
import { openComposerOptions } from './composer-options.ts'
import { openComposerList } from './composer-select.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { createClient } from '../src/client.ts'
import { sealCombinationStage } from '../server/runtime-combination.ts'
import { listening } from './peer-fixture.ts'

test('change supplier, refresh its catalog and resume a quota-blocked message', async ({ page }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-'))
  const log = join(root.path, 'attempts.jsonl')
  const staged = join(root.path, 'preview-combination.json')
  writeFileSync(staged, JSON.stringify(sealCombinationStage({ sourceDigest: '0'.repeat(64),
    policies: { codex: { model: 'fixture-fast', routes: { 'fixture-fast': ['default', 'backup'] } } },
    unsupportedHarnesses: [], emptyHarnesses: [], blockedModels: [] })))
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path, LINGNET_WORKDIR: root.path,
    LINGNET_CODEX_HOME: join(root.path, 'primary'), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_MODELS: '', LINGNET_CODEX_DISCOVER: '0',
    LINGNET_CODEX_MODEL_EFFORTS: '', LINGNET_CODEX_EFFORTS: '', LINGNET_CODEX_ENV_MODEL_TEST_LOG: log,
    LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用供应"}]',
    LINGNET_CODEX_COMBINATION: '', LINGNET_COMBINATION_FILE: staged,
    LINGNET_CODEX_LABEL: 'ChatGPT 账号',
    LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(root.path, 'backup'),
    LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'fixture-fast', LINGNET_CODEX_SUPPLIER_BACKUP_MODELS: 'fixture-retired',
    LINGNET_CODEX_SUPPLIER_BACKUP_ENV_MODEL_TEST_LOG: log, LINGNET_CODEX_SUPPLIER_BACKUP_ENV_SUPPLIER_TEST_PROFILE: 'backup',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const exited = once(child, 'close')
  try {
    let port: string | undefined
    for await (const line of createInterface({ input: child.stdout })) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(base + '/api')
    const target = { ai: 'codex', id: 'supplier-session' } as const
    const send = (id: string, text: string) => api.send({ id, target: { session: target }, text, files: [] })
    const attempts = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    await api.send({ id: 'seed', target: { draft: { ...target, folder: 'default', parent: null } }, text: '供应测试初始轮', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
    await api.pauseQueue(target, true)
    await send('prior-supplier', '已经入队的旧供应消息')
    await page.goto(base + '/#sessions/codex/supplier-session')
    await openComposerOptions(page, /^供应与额度/)
    const supplier = page.getByRole('group', { name: '会话供应', exact: true })
    await supplier.getByRole('menuitemradio', { name: '备用供应', exact: false }).first().click()
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.conversation(target)).session.supplier).toBe('backup')
    const model = page.getByRole('combobox', { name: '会话模型' })
    const modelList = await openComposerList(model)
    await expect(modelList.locator('[role="option"][data-value="fixture-retired"]')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.overview()).runtimeSuppliers?.codex?.find(item => item.id === 'backup')
      ?.catalog.modelEfforts?.['fixture-retired']?.efforts).toEqual(['medium'])
    expect(attempts()).toHaveLength(1)
    await page.getByRole('textbox', { name: '消息' }).fill('备用供应新消息')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => (await api.conversation(target)).queue.map(item => item.supplier)).toEqual([undefined, 'backup'])
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    expect(attempts().map(row => [row.supplier, row.resumed])).toEqual([[undefined, false], [undefined, true], ['backup', false]])
    expect(attempts().at(-1).prompt).toContain('已经入队的旧供应消息')

    await openComposerOptions(page, /^供应与额度/)
    await supplier.getByRole('menuitemradio', { name: 'ChatGPT 账号', exact: true }).click()
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.conversation(target)).session.supplier ?? null).toBeNull()
    await send('quota-blocked', '模拟供应额度')
    await expect(page.getByText('等待续接：模型额度暂不可用')).toBeVisible()
    await page.getByRole('combobox', { name: '更换待发供应并重试' }).selectOption({ label: '备用供应' })
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    expect((await api.conversation(target)).messages.filter(message => message.id === 'quota-blocked')).toHaveLength(1)
    expect(attempts().at(-1)).toMatchObject({ supplier: 'backup', resumed: false })

    await openComposerOptions(page, /^供应与额度/)
    await supplier.getByRole('menuitemradio', { name: 'ChatGPT 账号', exact: true }).click()
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.conversation(target)).session.supplier ?? null).toBeNull()
    await expect(model.locator('option[value="fixture-retired"]')).toHaveCount(0)
    const rateLimited = { ai: 'codex', id: 'ordinary-rate-limit' } as const
    const start = attempts().length
    await api.send({ id: 'rate-limit-check', target: { draft: { ...rateLimited, folder: 'default', parent: null } },
      text: '模拟组合限流', supplier: '@combination', files: [] })
    await expect.poll(async () => (await api.conversation(rateLimited)).queue[0]?.state).toBe('pending')
    await expect.poll(() => attempts().length).toBe(start + 1)
    expect(attempts().at(-1)?.supplier).toBeUndefined()
    // The pending combination supplier UI test only applies in @combination mode.
    // After switching to default, the remaining combination-supplier flow is skipped.
    // Clear the queue before the next section.
    await api.pauseQueue(target, false)

    const group = await api.createFolder('分组默认供应验收', 'codex', 'fixture-fast', undefined, undefined, 'backup')
    const fixed = { ai: 'codex', id: 'folder-fixed-supplier' } as const
    const fixedRequest = { id: 'new-folder-fixed', target: { draft: { ...fixed, folder: group.id, parent: null } },
      text: '继承分组固定供应', files: [] }
    await api.send(fixedRequest)
    await expect.poll(async () => (await api.conversation(fixed)).messages.length).toBe(2)
    expect(attempts().at(-1)).toMatchObject({ supplier: 'backup', model: 'fixture-fast' })
    await api.updateFolder(group.id, undefined, undefined, 'fixture-retired')
    await page.goto(base)
    await page.getByRole('button', { name: `新建 ${group.name} 会话` }).click()
    await expect(model).toHaveAttribute('data-value', 'fixture-retired')
    await openComposerOptions(page, /^供应与额度/)
    await expect(supplier.getByRole('menuitemradio', { name: /备用供应/ })).toHaveAttribute('aria-checked', 'true')
    await supplier.getByRole('menuitemradio', { name: 'ChatGPT 账号', exact: true }).click()
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.overview()).folders.find(folder => folder.id === group.id)?.draftSuppliers?.codex)
      .toEqual({ supplier: null })
    await supplier.getByRole('menuitemradio', { name: /备用供应/ }).click()
    await openComposerOptions(page, /^供应与额度/)
    await expect(model).toHaveAttribute('data-value', 'fixture-retired')
    await page.reload()
    await expect(model).toHaveAttribute('data-value', 'fixture-retired')
    await page.keyboard.press('Escape')
    await openComposerOptions(page, /^供应与额度/)
    await expect(supplier.getByRole('menuitemradio', { name: /备用供应/ })).toHaveAttribute('aria-checked', 'true')
    await supplier.getByRole('menuitemradio', { name: 'ChatGPT 账号', exact: true }).click()
    await openComposerOptions(page, /^供应与额度/)
    await expect.poll(async () => (await api.overview()).folders.find(folder => folder.id === group.id)?.draftSuppliers?.codex)
      .toEqual({ supplier: null })
    const primary = { ai: 'codex', id: 'folder-primary-supplier' } as const
    await api.send({ id: 'folder-primary', target: { draft: { ...primary, folder: group.id, parent: null } },
      text: '继承分组主供应', files: [] })
    await expect.poll(async () => (await api.conversation(primary)).messages.length).toBe(2)
    expect((await api.conversation(primary)).session.supplier ?? null).toBeNull()
    await openComposerOptions(page, /^供应与额度/)
    await supplier.getByRole('menuitemradio', { name: '组合供应', exact: true }).click()
    await expect.poll(async () => (await api.overview()).folders.find(folder => folder.id === group.id)?.draftSuppliers?.codex)
      .toEqual({ supplier: '@combination' })
    const combined = { ai: 'codex', id: 'folder-combination-supplier' } as const
    await api.send({ id: 'folder-combination', target: { draft: { ...combined, folder: group.id, parent: null } },
      text: '继承分组组合供应', files: [] })
    await expect.poll(async () => (await api.conversation(combined)).messages.length).toBe(2)
    expect((await api.conversation(combined)).session.supplier).toBe('@combination')
    await api.send(fixedRequest)
    expect((await api.conversation(fixed)).session.supplier).toBe('backup')
  } finally {
    child.kill()
    await exited
    root.remove()
  }
})

test('disabling a shared supplier holds fixed work until the same supplier returns', async ({ page }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-stop-'))
  const log = join(root.path, 'attempts.jsonl')
  const token = 'shared-supplier-availability-fixture'
  let enabled = true
  let resolutions = 0
  const feed = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end()
    const path = req.url?.split('?', 1)[0]
    if (path === '/supplier') resolutions++
    if (path === '/supplier' && !enabled) return res.writeHead(503).end()
    const payload = path === '/policies' ? { policies: { codex: { model: '', routes: {} } },
      suppliers: { codex: enabled ? { 'legacy-fixed': { label: '共享固定供应', models: ['fixture-fast'],
        availability: { phase: 'offpeak', phase_label: '闲时 5 折', phase_title: '测试忙闲档位' } } } : {} } }
      : { harness: 'codex', resource: 'legacy-fixed', model: 'fixture-fast', wireModel: 'fixture-fast', account: false,
        provider: 'openai', codexProviderId: 'lingnet_1234567890abcdef', baseUrl: 'http://127.0.0.1:1', key: 'fixture-key' }
    const bytes = Buffer.from(JSON.stringify(payload))
    return res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes.length }).end(bytes)
  }).listen(0, '127.0.0.1')
  await once(feed, 'listening')
  const address = feed.address()
  if (!address || typeof address === 'string') throw new Error('Shared supplier fixture is unavailable')
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path, LINGNET_WORKDIR: root.path,
    LINGNET_MANAGED_SUPPLIERS: '1', LINGNET_MANAGED_SUPPLIER_HOME: join(root.path, 'managed'),
    LINGNET_LEGACY_SUPPLIER_URL: `http://127.0.0.1:${address.port}/supplier`, LINGNET_LEGACY_SUPPLIER_TOKEN: token,
    LINGNET_CODEX_HOME: join(root.path, 'primary'), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_COMBINATION: '', LINGNET_COMBINATION_FILE: '',
    LINGNET_CODEX_SUPPLIERS: '[{"id":"fixed","label":"共享固定供应"}]',
    LINGNET_CODEX_SUPPLIER_FIXED_HOME: join(root.path, 'fixed'), LINGNET_CODEX_SUPPLIER_FIXED_MODEL: 'fixture-fast',
    LINGNET_CODEX_SUPPLIER_FIXED_LEGACY_RESOURCE: 'legacy-fixed', LINGNET_CODEX_SUPPLIER_FIXED_ENV_MODEL_TEST_LOG: log,
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    LINGNET_RETRY_DELAY_MS: '600000',
  } })
  const exited = once(child, 'close')
  try {
    const base = await listening(child)
    const api = createClient(base + '/api')
    const target = { ai: 'codex', id: 'disabled-supplier' } as const
    const send = (id: string) => api.send({ id, target: { session: target }, text: id, files: [] })
    const read = () => api.conversation(target)
    const fixed = async () => (await api.overview()).runtimeSuppliers?.codex?.find(supplier => supplier.id === 'fixed')
    await api.send({ id: 'seed', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '共享固定供应初始轮', files: [], supplier: 'fixed' })
    await expect.poll(async () => (await read()).messages.length).toBe(2)
    await api.pauseQueue(target, true)
    await send('already-queued')
    await page.goto(base + '/#sessions/codex/' + target.id)
    const message = page.getByRole('textbox', { name: '消息' })
    const sendButton = page.getByRole('button', { name: '发送', exact: true })
    await message.fill('继续输入的草稿')
    await expect(sendButton).toBeEnabled()

    // 供应列表沿用宿主的实时忙闲档位，打开弹层就能直接比较。
    await openComposerOptions(page, /^供应与额度/)
    await expect(page.getByRole('group', { name: '会话供应', exact: true }).getByText('闲时 5 折'))
      .toBeVisible({ timeout: 10_000 })
    await page.locator('.composer-options > summary').and(page.getByLabel(/^供应与额度/)).click()

    enabled = false
    await expect.poll(async () => (await fixed())?.unavailable).toBe(true)
    await expect(page.getByText('会话原供应不可用，请选择供应。')).toBeVisible()
    await expect(sendButton).toBeDisabled()
    await openComposerOptions(page, /^供应与额度/)
    const supplier = page.getByRole('group', { name: '会话供应', exact: true })
    await expect(supplier.getByRole('menuitemradio', { name: /共享固定供应/, checked: true })).toBeVisible()
    await expect(supplier.getByRole('menuitemradio', { name: /共享固定供应/ })).toBeDisabled()
    await expect(send('must-not-enqueue')).rejects.toMatchObject({ status: 422 })
    await api.pauseQueue(target, false)
    await expect.poll(async () => (await read()).queue[0]?.modelBlocked).toBe('model')
    expect((await read()).queue).toMatchObject([{ id: 'already-queued', supplier: 'fixed', state: 'pending' }])
    expect(resolutions).toBe(1)

    enabled = true
    await expect.poll(async () => (await read()).queue.length).toBe(0)
    expect((await read()).session.supplier).toBe('fixed')
    expect((await read()).messages.filter(item => item.id === 'already-queued')).toHaveLength(1)
    expect(resolutions).toBe(2)
    await expect(sendButton).toBeEnabled()
    await expect(message).toHaveValue('继续输入的草稿')
  } finally {
    child.kill()
    await exited
    const closed = new Promise<void>(done => feed.close(() => done()))
    feed.closeAllConnections()
    await closed
    root.remove()
  }
})
