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

test('a loop card sends its prompt on the configured interval', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面循环任务面板')
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-loops-browser-'))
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
    ui = await createViteServer({ server: { middlewareMode: true, hmr: false, proxy: { '/api': origin } } })
    frontend.on('request', ui.middlewares)
    frontend.listen(0, '127.0.0.1')
    await once(frontend, 'listening')
    const socket = frontend.address()
    if (!socket || typeof socket === 'string') throw new Error('测试前端未取得回环端口')
    const address = 'http://127.0.0.1:' + socket.port + '/'
    const api = createClient(origin + '/api')
    const target = { ai: 'codex', id: 'loops-browser' } as const
    await api.send({ id: 'loops-initial', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '建立原会话', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
    const base = origin + '/api/sessions/codex/' + target.id + '/triggers'
    const prompt = '检查 lingnet 中绑定本地配置的模块，选一个解耦；不存在则本轮跳过。'

    await page.goto(address + '#sessions/codex/' + target.id)
    const button = page.getByRole('button', { name: '循环任务', exact: true })
    const panel = page.getByRole('complementary', { name: '循环任务' })
    await button.click()

    expect(await (await page.request.get(base)).json()).toEqual([])
    await panel.getByRole('button', { name: '新建循环任务' }).click()
    const form = panel.getByRole('form', { name: '新建循环任务' })
    await form.getByRole('textbox', { name: '消息' }).fill(prompt)
    // 间隔就是一行“每 2 小时”：双击数字就地输入，双击单位弹出下拉。
    await form.getByRole('button', { name: /间隔数值/ }).dblclick()
    await form.getByRole('spinbutton', { name: '间隔数值' }).fill('2')
    await page.keyboard.press('Enter')
    await form.getByRole('button', { name: /间隔单位/ }).dblclick()
    await form.getByRole('option', { name: '小时', exact: true }).click()
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect(form).toBeHidden()

    const card = panel.locator('.loop-card', { hasText: prompt })
    await expect(card).toContainText('每 2 小时')
    await expect(card).toContainText(prompt)
    const created = (await (await page.request.get(base)).json()).find((item: { message: string }) => item.message === prompt)
    expect(created.schedule).toMatchObject({ kind: 'interval', seconds: 7200 })
    expect(created.message).toBe(prompt)
    expect(created.next_time).toBeGreaterThan(Date.now() / 1000)

    await panel.getByRole('button', { name: '暂停' + created.label }).click()
    await expect(card).toHaveAttribute('data-paused', 'true')
    await panel.getByRole('button', { name: '恢复' + created.label }).click()
    await expect(card).not.toHaveAttribute('data-paused', 'true')

    const stored = (await (await page.request.get(base)).json()).find((item: { message: string }) => item.message === prompt)
    const forced = await page.request.put(base + '/' + encodeURIComponent(stored.name) + '/next-time', { data: {
      next_time: Math.floor(Date.now() / 1000), expected_revision: stored.revision,
    } })
    expect(forced.status(), await forced.text()).toBe(200)
    await expect(page.locator('.message.user').getByText(prompt, { exact: true })).toHaveCount(1)
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(4)
    const runs = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(runs.map(({ prompt: text, resumed }) => [text, resumed])).toEqual([
      ['建立原会话', false], [prompt, true],
    ])

    await card.dblclick()
    const editor = panel.getByRole('form', { name: '编辑循环任务' })
    await editor.getByRole('button', { name: /间隔数值/ }).dblclick()
    await editor.getByRole('spinbutton', { name: '间隔数值' }).fill('3')
    await page.keyboard.press('Enter')
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toBeHidden()
    await expect(card).toContainText('每 3 小时')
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
