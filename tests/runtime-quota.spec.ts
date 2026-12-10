import { expect, test } from '@playwright/test'
import { openComposerOptions } from './composer-options.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient } from '../src/client.ts'
import type { Conversation, Overview, Session } from '../src/domain.ts'
import { hahaModelDates } from '../src/quota.ts'
import { listening } from './peer-fixture.ts'

test('fresh quota evidence wakes a paused combination and older evidence preserves a runtime failure', async ({ page }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-quota-'))
  const log = join(root.path, 'runs.jsonl')
  const recovered = join(root.path, 'available')
  const token = 'isolated-quota-and-supplier-fixture-token'
  const resource = 'api:fixture'
  const now = Date.now()
  const history = { window_start: new Date(now - 9_000).toISOString(), window_end: new Date(now + 60_000).toISOString(),
    reset_at: new Date(now + 60_000).toISOString(), period_minutes: 43200,
    periods: [{ start_at: new Date(now - 10_000).toISOString(), reset_at: new Date(now + 55_000).toISOString() },
      { start_at: new Date(now - 5_000).toISOString(), reset_at: new Date(now + 60_000).toISOString() }],
    points: [{ at: new Date(now - 8_000).toISOString(), remaining_percent: 84 },
      { at: new Date(now - 6_000).toISOString(), remaining_percent: null },
      { at: new Date(now - 5_000).toISOString(), remaining_percent: 100 },
      { at: new Date(now - 2_000).toISOString(), remaining_percent: 76 }] }
  let snapshot = { resource, provider: 'opencode', data: { observed_at: now / 1000, balance: 0, monthly_window: history,
    window_histories: { rolling: history },
    windows: [{ id: 'rolling', label: '5 小时', remaining_percent: 84, reset_at: now / 1000 + 3600 }] }, stale: false }
  let dailySnapshot: unknown
  let reads = 0
  const feed = createServer((request, response) => {
    if (request.method !== 'GET' || request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(403).end()
      return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const reply = (payload: unknown) => {
      const body = JSON.stringify(payload)
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }).end(body)
    }
    if (url.pathname === '/policies') return reply({ codex: { model: 'fixture-fast', routes: { 'fixture-fast': [resource] } } })
    if (url.pathname === '/supplier' && url.searchParams.get('resource') === resource) return reply({ resource,
      harness: 'codex', model: 'fixture-fast', wireModel: 'fixture-fast', provider: 'openai', account: false,
      codexProviderId: 'lingnet_1234567890abcdef', baseUrl: 'http://127.0.0.1:1/v1', key: 'isolated-fixture-key' })
    if (url.pathname !== '/quota/api%3Afixture') return response.writeHead(404).end()
    reads++
    reply(dailySnapshot ?? snapshot)
  })
  feed.listen(0, '127.0.0.1')
  await once(feed, 'listening')
  const address = feed.address()
  if (!address || typeof address === 'string') throw new Error('额度夹具未启动')
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path, LINGNET_WORKDIR: root.path,
    LINGNET_CODEX_HOME: join(root.path, 'cli'), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_LABEL: 'ChatGPT 账号',
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_MODELS: '', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CODEX_ENV_MODEL_TEST_LOG: log, LINGNET_CODEX_ENV_QUOTA_RECOVERY_FIXTURE: recovered,
    LINGNET_CODEX_COMBINATION: '{"fixture-fast":["default"]}', LINGNET_COMBINATION_FILE: '',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    LINGNET_MANAGED_SUPPLIERS: '1', LINGNET_MANAGED_SUPPLIER_HOME: '', LINGNET_CODEX_LEGACY_RESOURCE: resource,
    LINGNET_LEGACY_SUPPLIER_URL: 'http://127.0.0.1:' + address.port + '/supplier', LINGNET_LEGACY_SUPPLIER_TOKEN: token,
    LINGNET_MANAGED_QUOTA: '1',
    LINGNET_QUOTA_URL: 'http://127.0.0.1:' + address.port + '/quota/{resource}', LINGNET_QUOTA_TOKEN: token,
    LINGNET_QUOTA_MAPPING: '{}', LINGNET_QUOTA_POLL_MS: '1000',
  } })
  const exited = once(child, 'close')
  try {
    const origin = await listening(child)
    const api = createClient(origin + '/api')
    const target = { ai: 'codex', id: 'quota-proof' } as const
    const info = () => api.conversation(target)
    const count = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0
    await api.send({ id: 'waiting-quota', target: { draft: { ...target, folder: 'default', parent: null } },
      supplier: '@combination', text: '等待额度恢复', files: [] })
    await expect.poll(async () => (await info()).queue[0]?.modelBlocked).toBe('quota')
    await expect(api.supplierQuota(target, 'unmapped', new AbortController().signal)).rejects.toMatchObject({ status: 404 })
    expect(count()).toBe(0)
    await page.goto(origin + '/#sessions/codex/quota-proof')
    // 供应与模型之间保留一代的「/」分隔。
    const separator = page.locator('.composer-runtime > .composer-sep')
    await expect(separator).toHaveText('/')
    await expect(separator).toBeVisible()
    await openComposerOptions(page, /^供应与额度/)
    const chosen = page.getByRole('group', { name: '会话供应', exact: true }).getByRole('button', { name: '组合供应', exact: true })
    const group = page.getByRole('group', { name: '组合供应', exact: true })
    const quota = group.getByRole('button', { name: 'ChatGPT 账号 额度：5 小时剩余：84%' })
    await expect(chosen).toHaveAttribute('aria-pressed', 'true')
    await expect(group.getByText('额度不足')).toBeVisible()
    await expect(quota.locator('.quota-ring-remaining')).toHaveAttribute('stroke-dasharray', '84 100')
    await expect(quota.locator('.quota-ring-theory')).toHaveCount(0)
    if (!test.info().project.use.hasTouch) {
      await quota.hover()
      const hint = page.locator('.quota-ring-tooltip')
      await expect(hint.locator('.quota-hint-summary')).toHaveText('5 小时剩余：84%')
      await expect(hint).toBeVisible()
      // 提示是顶层浮层，必须完整落在视口内，且不压在供应行上。
      expect(await hint.evaluate(element => {
        const box = element.getBoundingClientRect()
        return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
      })).toBe(true)
    }
    await quota.click()
    // 详情走势图直接复用 code4101 重置页的 ECharts 实现。
    const chart = page.getByRole('img', { name: 'ChatGPT 账号额度趋势' })
    await expect(chart).toBeVisible()
    await expect(chart.locator('canvas')).toHaveCount(1)
    // 图按容器百分比铺开、自身没有内容宽度；详情面板要给出稳定宽度，不能塌到弹层最小值。
    expect(await page.locator('.supplier-quota-chart').evaluate(element => {
      const box = element.getBoundingClientRect()
      return box.width >= Math.min(340, innerWidth - 48) - 1 && box.left >= 0 && box.right <= innerWidth
    })).toBe(true)
    // 窗口读数直接复用重置页的标题行布局，不再用“余额”占一列。
    const detailHeading = page.locator('.supplier-quota-chart .codex-quota-heading')
    await expect(detailHeading).toContainText('ChatGPT 账号')
    await expect(detailHeading).not.toContainText('余额')
    await expect(detailHeading.locator('.codex-quota-heading-actions')).toContainText(/5 小时\s*84%/)
    const windowReading = page.getByRole('button', { name: '5 小时 84%', exact: true })
    await expect(windowReading).toBeVisible()
    // 重置时间随窗口读数悬浮说明展示，不再单独占一行。
    if (!test.info().project.use.hasTouch) {
      await windowReading.hover()
      await expect(page.locator('.quota-ring-tooltip')).toContainText('重置')
    }
    expect(await chart.evaluate(element => {
      const box = element.getBoundingClientRect()
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
    })).toBe(true)
    await page.getByRole('button', { name: '返回供应列表' }).click()
    await expect(quota).toBeFocused()
    await expect(chosen).toHaveAttribute('aria-pressed', 'true')
    expect((await info()).session.supplier).toBe('@combination')
    expect((await info()).pendingCombinationSupplier).toBeUndefined()
    snapshot = { ...snapshot, data: { ...snapshot.data, balance: 1, observed_at: Date.now() / 1000 } }
    await expect.poll(count).toBe(1)
    await expect.poll(async () => (await info()).queue.length).toBe(0)
    await expect(group.getByText('额度不足')).toHaveCount(0)
    expect(JSON.stringify(await info())).not.toContain(token)

    await api.send({ id: 'runtime-quota', target: { session: target }, text: '模拟供应额度，等待更新证据', files: [] })
    await expect.poll(async () => (await info()).queue[0]?.modelBlocked).toBe('quota')
    const previousReads = reads
    writeFileSync(recovered, 'now available')
    await expect.poll(() => reads).toBeGreaterThan(previousReads)
    expect(count()).toBe(2)
    expect((await info()).queue[0]?.modelBlocked).toBe('quota')
    snapshot = { ...snapshot, data: { ...snapshot.data, balance: 1, observed_at: Date.now() / 1000 } }
    await expect.poll(count).toBe(3)
    await expect.poll(async () => (await info()).queue.length).toBe(0)
    expect((await info()).messages.filter(message => message.id === 'runtime-quota')).toHaveLength(1)

    await api.archive(target)
    expect((await info()).session.archived).toBe(true)
    snapshot = { ...snapshot, data: { ...snapshot.data, observed_at: Date.now() / 1000,
      windows: [{ id: 'monthly', label: '每月', remaining_percent: 76, reset_at: now / 1000 + 60 }] } }
    await expect.poll(async () => (await api.supplierQuota(target, null, new AbortController().signal))?.summary?.theoretical)
      .toBeGreaterThan(95)
    await page.reload()
    await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
    await openComposerOptions(page, /^供应与额度/)
    const currentQuota = group.getByRole('button', { name: 'ChatGPT 账号 额度：每月剩余：（外圈）实际 76% （内圈）匀速 95.4%' })
    await expect(currentQuota.locator('.quota-ring-theory')).toHaveCount(1)
    if (!test.info().project.use.hasTouch) {
      await currentQuota.hover()
      const hint = page.locator('.quota-ring-tooltip')
      await expect(hint.locator('.quota-hint-summary')).toContainText('（外圈）实际 76%')
      await expect(hint.locator('.quota-hint-explanation')).toHaveCount(1)
    }
    await currentQuota.click()
    await expect(chart).toBeVisible()

    const [earlier, , today] = hahaModelDates().slice(-3)
    dailySnapshot = { resource, provider: 'hahamodel', data: { observed_at: Date.now() / 1000, balance: 12, used_total: 45.23,
      daily_usage: [{ date: earlier, values: { claude: 3, gpt: 1.75 } }, { date: today, values: { claude: 1, gpt: 2.25 } }],
      codehub_errors: [{ date: earlier, error_total: 2, error_categories: { http_429: 1, timeout: 1 } },
        { date: today, error_total: 0, error_categories: {} }],
    } }
    await expect.poll(async () => (await api.supplierQuota(target, null, new AbortController().signal))?.hahaModel?.days.length).toBe(2)
    await page.getByRole('button', { name: '返回供应列表' }).click()
    await page.reload()
    await openComposerOptions(page, /^供应与额度/)
    await group.getByRole('button', { name: /ChatGPT 账号 额度：.*累计已用/ }).click()
    // 每日消耗图同样复用重置页的 ECharts 实现。
    const daily = page.getByRole('img', { name: 'ChatGPT 账号消耗图' })
    await expect(daily).toBeVisible()
    await expect(daily.locator('canvas')).toHaveCount(1)
    await expect(page.getByText('$45.23', { exact: true })).toBeVisible()
    dailySnapshot = { resource, provider: 'hahamodel', data: { observed_at: Date.now() / 1000 } }
    await expect.poll(async () => (await api.supplierQuota(target, null, new AbortController().signal))?.readings.length).toBe(0)
    await page.reload()
    await openComposerOptions(page, /^供应与额度/)
    await group.getByRole('button', { name: 'ChatGPT 账号 额度：额度未知' }).click()
    await expect(page.getByText('暂无额度数据', { exact: true })).toBeVisible()
    await expect(daily).toHaveCount(0)
  } finally {
    child.kill()
    await exited
    feed.closeAllConnections()
    await new Promise<void>(resolve => feed.close(() => resolve()))
    root.remove()
  }
})

test('a candidate ring keeps the selected plan and an existing next supplier intact', async ({ page, isMobile }) => {
  // 320px 时底栏按优先级收起供应入口；这里验证供应额度面板本身，用常见窄屏宽度即可。
  if (isMobile) await page.setViewportSize({ width: 360, height: 780 })
  const session: Session = { ai: 'codex', id: 'quota-ring-choice', folder: 'default', parent: null,
    name: '供应选项额度验收', status: 'idle', archived: false, updatedAt: Date.now(), memoCount: 0, queueCount: 0,
    supplier: '@combination', model: 'fixture-fast' }
  const catalog = { models: ['fixture-fast'], defaultModel: 'fixture-fast' }
  const overview: Overview = { mode: 'native', folders: [{ id: 'default', name: '分组', harness: 'codex', color: '#6688aa', writable: true }],
    sessions: [session], harnesses: ['codex'], runtimeModels: { codex: catalog },
    workingDirectories: { default: '/fixture', choices: ['/fixture'], browseRoots: ['/fixture'] }, codexSandboxes: ['workspace-write'],
    runtimeSuppliers: { codex: [
      { id: null, label: '首选供应', catalog, quotaAvailable: true }, { id: 'backup', label: '备用供应', catalog, quotaAvailable: true },
      { id: '@combination', label: '组合供应', catalog },
      { id: 'deepseek', label: 'deepseek', catalog,
        availability: { phase: 'peak', phase_label: '忙时', phase_title: '测试忙时档位' } },
    ] } }
  const conversation: Conversation = { session, messages: [], queue: [], turn: null, memos: [], excerpts: [],
    activeCombinationSupplier: null, pendingCombinationSupplier: 'backup', combinationSuppliers: [null, 'backup'],
    combinationQuota: [{ supplier: null, state: 'available' }, { supplier: 'backup', state: 'unknown' }] }
  const detailReads: string[] = []
  const writes: unknown[] = []
  const path = '**/api/sessions/codex/' + session.id
  await page.route('**/api/events', route => route.abort())
  await page.route('**/api/overview', route => route.fulfill({ json: overview }))
  await page.route(path, route => route.fulfill({ json: conversation }))
  await page.route(path + '/**', route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/quota')) {
      if (url.searchParams.get('view') === 'summary') return route.fulfill({ json: [{ supplier: null, summary: {
        remaining: 72, theoretical: 60, period: '每周', stale: false, readings: [],
      } }, { supplier: 'backup', summary: { stale: true, readings: [{ label: '余额', text: '$2.00' }] } }] })
      detailReads.push(url.searchParams.get('supplier') ?? '')
      return route.fulfill({ json: { stale: true, observedAt: session.updatedAt, readings: [{ label: '余额', text: '$2.00' }] } })
    }
    if (route.request().method() === 'PUT') {
      const change = route.request().postDataJSON()
      writes.push({ path: url.pathname.split('/').at(-1), change })
      conversation.pendingCombinationSupplier = change.supplier
      return route.fulfill({ json: change })
    }
    return route.fallback()
  })
  await page.goto('/#sessions/codex/' + session.id)
  const trigger = page.locator('.composer-runtime summary[aria-label^="供应与额度"]')
  await expect(trigger).toBeVisible()
  expect(await trigger.evaluate(element => {
    const box = element.getBoundingClientRect()
    const send = element.closest('.composer-runtime')!.querySelector('.send')!.getBoundingClientRect()
    const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)
    return box.right <= send.left && element.contains(hit)
  })).toBe(true)
  await openComposerOptions(page, /^供应与额度/)
  const fixed = page.getByRole('group', { name: '会话供应', exact: true })
  const combined = page.getByRole('group', { name: '组合供应', exact: true })
  const active = combined.getByRole('button', { name: '首选供应', exact: true })
  const pending = combined.getByRole('button', { name: '备用供应 下一轮', exact: true })
  await expect(active).toHaveAttribute('aria-pressed', 'true')
  await expect(pending).toBeVisible()
  // 供应行直接标出忙闲档位，不必再打开额度详情或悬停。
  await expect(fixed.getByText('忙时', { exact: true })).toBeVisible()
  const ring = combined.getByRole('button', { name: '备用供应 额度：历史快照 · 余额：$2.00' })
  await expect(ring.locator('svg')).toHaveAttribute('data-stale', 'true')
  await ring.click()
  await expect(page.getByText('$2.00', { exact: true })).toBeVisible()
  expect(detailReads).toEqual(['backup'])
  await page.getByRole('button', { name: '返回供应列表' }).press('Escape')
  await expect(ring).toBeFocused()
  await expect(pending).toBeVisible()
  await expect(fixed.getByRole('button', { name: '组合供应', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(writes).toEqual([])
  await active.click()
  expect(writes).toEqual([{ path: 'combination-supplier', change: { supplier: null } }])
})

test('switching sessions keeps the target supplier and never claims its model or effort is unavailable', async ({ page, isMobile }) => {
  // 两个会话用不同的供应目录；切换时旧会话内容仍在展示，但供应、模型必须按目标会话取。
  const sessionA: Session = { ai: 'codex', id: 'switch-a', folder: 'default', parent: null,
    name: '切换甲', status: 'idle', archived: false, updatedAt: Date.now(), memoCount: 0, queueCount: 0,
    supplier: 'a', model: 'model-a', effort: 'low' }
  const sessionB: Session = { ...sessionA, id: 'switch-b', name: '切换乙', supplier: 'b', model: 'model-b', effort: 'high' }
  const catalogA = { models: ['model-a'], defaultModel: 'model-a', efforts: ['low'] }
  const catalogB = { models: ['model-b'], defaultModel: 'model-b', efforts: ['low', 'high'] }
  const overview: Overview = { mode: 'native', folders: [{ id: 'default', name: '分组', harness: 'codex', color: '#6688aa', writable: true }],
    sessions: [sessionA, sessionB], harnesses: ['codex'], runtimeModels: { codex: catalogA },
    workingDirectories: { default: '/fixture', choices: ['/fixture'], browseRoots: ['/fixture'] },
    runtimeSuppliers: { codex: [
      { id: 'a', label: '供应 A', catalog: catalogA }, { id: 'b', label: '供应 B', catalog: catalogB },
    ] } }
  const conversation = (session: Session): Conversation => ({ session, messages: [], queue: [], turn: null, memos: [], excerpts: [] })
  await page.route('**/api/events', route => route.abort())
  await page.route('**/api/overview', route => route.fulfill({ json: overview }))
  await page.route('**/api/sessions/codex/switch-a', route => route.fulfill({ json: conversation(sessionA) }))
  await page.route('**/api/sessions/codex/switch-b', async route => {
    await new Promise(resolve => setTimeout(resolve, 2000))
    await route.fulfill({ json: conversation(sessionB) })
  })
  await page.goto('/#sessions/codex/switch-a')
  const trigger = page.locator('.composer-runtime summary[aria-label^="供应与额度"]')
  const model = page.getByRole('combobox', { name: '会话模型' })
  const modelNotice = page.getByText('所选模型不可用，请选择其他模型。')
  const effortNotice = page.getByText('所选思考强度不可用，请调整设置。')
  await expect(trigger).toContainText('供应 A')
  await expect(model).toHaveAttribute('data-value', 'model-a')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await page.getByRole('link', { name: /切换乙/ }).click()
  // 详情还没回来：立即按目标会话的行数据显示供应，不拿上一个会话的供应套新模型。
  await page.waitForTimeout(300)
  expect(await trigger.textContent()).toContain('供应 B')
  expect(await modelNotice.count()).toBe(0)
  expect(await effortNotice.count()).toBe(0)
  await expect(page.getByRole('heading', { name: '切换乙', exact: true })).toBeVisible()
  await expect(model).toHaveAttribute('data-value', 'model-b')
  await expect(trigger).toContainText('供应 B')
  await expect(modelNotice).toHaveCount(0)
  await expect(effortNotice).toHaveCount(0)
})
