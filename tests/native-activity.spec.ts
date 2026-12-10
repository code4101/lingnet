import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'

test('native tool activity streams, updates in place and survives reload', async ({ page, isMobile }, info) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-activity-'))
  const gate = join(root, 'release')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0',
    LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: root,
    LINGNET_CODEX_EXECUTABLE: resolve('tests/native-fixture.mjs'),
    LINGNET_CODEX_ENV_SCOPED_TEST_TOKEN: 'scoped', LINGNET_CODEX_ENV_ACTIVITY_GATE: gate,
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
  } })
  const exited = once(server, 'close')
  const output = createInterface({ input: server.stdout })
  try {
    let port: string | undefined
    for await (const line of output) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(`${base}/api`)
    await api.send({ id: 'activity-request', text: '验证', files: [],
      target: { draft: { id: 'activity-proof', ai: 'codex', folder: 'default', parent: null } } })
    await page.goto(`${base}/#sessions/codex/activity-proof`)
    await expect(page.getByRole('status').filter({ hasText: '思考中' })).toBeVisible()
    // 进行中的长思考只露出一个矮窗口，并跟随最新内容，不把整段推理铺满页面。
    const liveThinking = page.locator('.trace-thinking-body.live')
    await expect(liveThinking).toBeVisible()
    await expect.poll(async () => liveThinking.evaluate(element => element.scrollHeight > element.clientHeight &&
      element.clientHeight < 200 && element.scrollHeight - element.scrollTop - element.clientHeight < 24)).toBe(true)
    writeFileSync(gate + '.start', '')
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const spinner = sidebar.getByRole('img', { name: '运行中', exact: true })
    await expect.poll(async () => parseFloat(await spinner.evaluate(element => getComputedStyle(element).animationDuration)),
      { timeout: 8_000 }).toBeLessThan(4)
    if (isMobile) await sidebar.getByRole('button', { name: '关闭工具' }).click()
    const process = page.getByRole('group', { name: '执行记录' })
    await expect(page.getByRole('status').filter({ hasText: '正在运行' })).toBeVisible()
    await expect(page.locator('.working time')).toHaveText(/^\d{2}:\d{2}$/)
    await expect(page.locator('.working').filter({ has: page.locator('time') })).toContainText(/^\d{2}:\d{2}正在运行/)
    await process.getByRole('button', { name: /运行 1 条命令、调用 1 次工具/ }).click()
    await expect(process.getByText('正在运行', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '子代理', exact: true }).click()
    const panel = page.getByRole('complementary', { name: '子代理' })
    await expect(panel.getByText('1 个活动中')).toBeVisible()
    writeFileSync(gate, '')
    await expect(panel.getByText('已完成', { exact: true })).toBeVisible()
    await panel.locator('summary').getByText('核对样本', { exact: true }).click()
    await expect(panel.getByText('child-proof', { exact: true })).toBeVisible()
    await expect(panel.getByText('样本核对完成')).toBeVisible()
    await page.screenshot({ path: info.outputPath('native-subagent.png'), animations: 'disabled' })
    await panel.getByRole('button', { name: '关闭面板' }).click()
    await expect(page.getByText('session resumed')).toBeVisible()
    const summary = process.getByRole('button', { name: /^(用时 .+|处理过程)$/ })
    await expect(summary).toHaveAttribute('aria-expanded', 'false')
    await summary.click()
    await expect(process.getByText('运行失败', { exact: true })).toBeVisible()
    await page.reload()
    await summary.click()
    await process.getByRole('button', { name: /已运行 1 条命令、调用 2 次工具（1 次失败）/ }).click()
    await expect(process.getByText('运行失败', { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('native-tool-activity.png'), animations: 'disabled' })
    await page.getByRole('button', { name: '子代理', exact: true }).click()
    await expect(panel.getByText('已完成', { exact: true })).toBeVisible()
  } finally {
    server.kill()
    await exited
    rmSync(gate, { force: true })
    rmSync(gate + '.start', { force: true })
    rmdirSync(root)
  }
})
