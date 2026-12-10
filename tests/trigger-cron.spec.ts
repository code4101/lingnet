import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, readFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'
import { createServer as createViteServer } from 'vite'

test('a calendar wake appears once and pausing the rule cancels an unsent wake', async ({ page }) => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-cron-browser-'))
  const log = join(scratch.path, 'runner.jsonl')
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '1', LINGNET_RECOVERY: '0', LINGNET_PORT: '0',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_LEGACY_URL: '',
    LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CODEX_ENV_MODEL_TEST_LOG: log, LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_APPROVALS: '0',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const exited = once(child, 'close')
  const frontend = createHttpServer()
  let ui: Awaited<ReturnType<typeof createViteServer>> | undefined
  try {
    const origin = await listening(child)
    // Keep Vite from installing process-wide shutdown handlers in a reused Playwright worker.
    ui = await createViteServer({ server: { middlewareMode: true, hmr: false, proxy: { '/api': origin } } })
    frontend.on('request', ui.middlewares)
    frontend.listen(0, '127.0.0.1')
    await once(frontend, 'listening')
    const socket = frontend.address()
    if (!socket || typeof socket === 'string') throw new Error('测试前端未取得回环端口')
    const address = 'http://127.0.0.1:' + socket.port + '/'
    const api = createClient(origin + '/api')
    const target = { ai: 'codex', id: 'cron-browser' } as const
    await api.send({ id: 'cron-initial', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '建立原会话', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
    const base = origin + '/api/sessions/codex/' + target.id + '/triggers'
    const schedule = { kind: 'cron', expression: '0 */2 * * mon-sun', timezone: 'Asia/Shanghai' }
    await page.goto(address + '#sessions/codex/' + target.id)
    await page.getByRole('button', { name: '循环任务', exact: true }).click()
    const panel = page.getByRole('complementary', { name: '循环任务' })
    // 触发规则不再单独放“高级”入口：新建时填好消息，双击「每」换规则类型。
    await panel.getByRole('button', { name: '新建循环任务', exact: true }).click()
    const form = panel.getByRole('form', { name: '新建循环任务' })
    await form.getByRole('textbox', { name: '消息' }).fill('按日历执行维护')
    await form.getByRole('button', { name: '修改触发规则', exact: true }).dblclick()
    // 双击「每」只调时间，消息沿用新建表单里已填的内容。
    const timeEditor = page.getByRole('dialog', { name: '调整时间规则' })
    await expect(timeEditor.getByRole('textbox', { name: '定时提交的消息' })).toHaveCount(0)
    await timeEditor.getByRole('combobox', { name: '时间规则' }).selectOption('cron')
    await timeEditor.getByRole('textbox', { name: 'Cron 表达式' }).fill(schedule.expression)
    await timeEditor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(timeEditor).toBeHidden()
    const card = panel.locator('.loop-card', { hasText: '按日历执行维护' })
    await expect(card).toContainText('日历 0 */2 * * mon-sun')
    await card.getByRole('button', { name: '暂停按日历执行维护' }).click()
    await expect(card.getByText('已暂停', { exact: true })).toBeVisible()
    await card.getByRole('button', { name: '恢复按日历执行维护' }).click()
    await expect(card.getByRole('button', { name: '暂停按日历执行维护' })).toBeVisible()
    const [stored] = await (await page.request.get(base)).json()
    expect(stored.schedule).toEqual(schedule)
    expect(stored.next_time).toBeGreaterThan(Date.now() / 1000)
    const forced = await page.request.put(base + '/' + encodeURIComponent(stored.name) + '/next-time', { data: {
      next_time: Math.floor(Date.now() / 1000), expected_revision: stored.revision,
    } })
    expect(forced.status(), await forced.text()).toBe(200)
    await expect(page.locator('.message.user').getByText('按日历执行维护', { exact: true })).toHaveCount(1)
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(4)
    const runs = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(runs.map(({ prompt, resumed }) => [prompt, resumed])).toEqual([
      ['建立原会话', false], ['按日历执行维护', true],
    ])
    const [advanced] = await (await page.request.get(base)).json()
    expect(advanced.next_time).toBeGreaterThan(Date.now() / 1000)

    // 双击卡片仍是完整编辑（含消息与复制）。
    await card.dblclick()
    const editor = page.getByRole('dialog', { name: '定时入队规则' })
    await editor.getByRole('button', { name: '复制为新规则' }).click()
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toBeHidden()
    await expect(panel.getByRole('button', { name: '恢复按日历执行维护 副本', exact: true })).toBeVisible()
    await panel.getByRole('button', { name: '删除按日历执行维护 副本', exact: true }).click()
    await expect(panel.getByRole('button', { name: /按日历执行维护 副本/ })).toHaveCount(0)
    expect((await api.conversation(target)).triggers).toMatchObject([{ name: stored.name, enabled: true, schedule }])

    await api.pauseQueue(target, true)
    const wake = await page.request.post(base + '/' + encodeURIComponent(stored.name) + '/wake', { data: { reason: '待取消' } })
    expect(wake.status(), await wake.text()).toBe(200)
    expect(await wake.json()).toMatchObject({ state: 'queued' })
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(1)
    await card.getByRole('button', { name: '暂停按日历执行维护' }).click()
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    await api.pauseQueue(target, false)
    expect((await api.conversation(target)).messages).toHaveLength(4)
    expect((await readFile(log, 'utf8')).trim().split('\n')).toHaveLength(2)
  } finally {
    frontend.closeAllConnections()
    try {
      if (frontend.listening) await new Promise<void>(done => frontend.close(() => done()))
      await ui?.close()
    } finally {
      child.kill()
      await exited
    }
  }
})
