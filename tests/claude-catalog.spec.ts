import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'
import { chooseComposerOption, openComposerList } from './composer-select.ts'

test('Claude effort choices follow discovered aliases and reach the native runner', async ({ page, isMobile }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-web-claude-catalog-'))
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path,
    LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
    LINGNET_WORKDIR: root.path, LINGNET_WORKDIRS: '[]',
    LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    LINGNET_CLAUDE_HOME: join(root.path, 'claude'), LINGNET_CLAUDE_EXECUTABLE: resolve('tests/claude-catalog-fixture.mjs'),
    LINGNET_CLAUDE_MODEL: 'sonnet', LINGNET_CLAUDE_MODELS: 'haiku', LINGNET_CLAUDE_DISCOVER: '1',
    LINGNET_CLAUDE_EFFORTS: '', LINGNET_CLAUDE_MODEL_EFFORTS: '',
  } })
  const exited = once(child, 'close')
  try {
    const output = createInterface({ input: child.stdout })
    let port: string | undefined
    for await (const line of output) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(base + '/api')
    await page.goto(base)
    await expect.poll(async () => (await api.overview()).runtimeModels?.['claude-code']?.modelEfforts).toEqual({
      sonnet: { efforts: ['medium', 'high', 'max'] }, haiku: { efforts: ['low'] },
    })
    await page.getByRole('button', { name: '新建 Claude Code 会话', exact: true }).click()
    const effort = page.getByRole('combobox', { name: '思考强度', exact: true })
    const model = page.getByRole('combobox', { name: '会话模型' })
    await expect(effort).toHaveCount(1)
    // 选择当前默认项只是收起菜单（不会重新固定模型），先切走再切回，把 sonnet 真正固定下来。
    await chooseComposerOption(model, 'haiku')
    await chooseComposerOption(model, 'sonnet')
    await chooseComposerOption(effort, 'max')
    await chooseComposerOption(model, 'haiku')
    await expect(effort).toHaveAttribute('data-value', '')
    const effortMenu = await openComposerList(effort)
    await expect(effortMenu.locator('[role="option"][data-value="max"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(effortMenu).toHaveCount(0)
    await chooseComposerOption(effort, 'low')
    await chooseComposerOption(model, 'sonnet')
    await expect(effort).toHaveAttribute('data-value', 'max')
    await page.reload()
    await expect(effort).toHaveAttribute('data-value', 'max')
    // 手机上刷新后会展开会话列表抽屉，挡住底栏，先收起再操作。
    if (isMobile && await page.getByRole('complementary', { name: '会话列表' }).isVisible())
      await page.getByRole('button', { name: '会话列表', exact: true }).tap()
    await chooseComposerOption(model, 'haiku')
    await expect(effort).toHaveAttribute('data-value', 'low')
    await page.getByRole('textbox', { name: '消息' }).fill('Claude 档位验收')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('Claude 档位已验证', { exact: true })).toBeVisible()
    const { sessions } = await api.overview()
    const session = sessions.find(item => item.name === 'Claude 档位验收')
    expect(session).toMatchObject({ model: 'haiku', effort: 'low' })
    await chooseComposerOption(model, 'sonnet')
    await expect(effort).toHaveAttribute('data-value', 'max')
    await expect.poll(async () => (await api.conversation(session!)).session.effort).toBe('max')
    await chooseComposerOption(model, 'haiku')
    await expect(effort).toHaveAttribute('data-value', 'low')
    await expect.poll(async () => (await api.conversation(session!)).session.effort).toBe('low')
  } finally {
    child.kill()
    await exited
    root.remove()
  }
})
