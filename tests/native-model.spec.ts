import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'
import { chooseComposerOption, openComposerList } from './composer-select.ts'
import { openSidebarMenu } from './context-menu.ts'

test('a retired model waits on the same job until explicitly changed, then picks up the unsent prompt', async ({ page, isMobile }, info) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-model-'))
  const projects = join(realpathSync(root), 'Projects')
  const project = join(projects, '项目 A')
  const team = join(projects, '团队')
  mkdirSync(projects)
  mkdirSync(project)
  mkdirSync(join(project, '.git'))
  mkdirSync(team)
  const log = join(root, 'attempts.jsonl')
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root,
    LINGNET_WORKDIRS: '[]', LINGNET_WORKDIR_ROOTS: JSON.stringify([projects]), LINGNET_PROJECT_ROOTS: JSON.stringify([projects]),
    LINGNET_CODEX_HOME: root, LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-fast', LINGNET_CODEX_MODELS: 'fixture-retired', LINGNET_RETRY_DELAY_MS: '10',
    LINGNET_CODEX_DISCOVER: '1', LINGNET_CODEX_MODEL_EFFORTS: '', LINGNET_CODEX_EFFORTS: '',
    LINGNET_CODEX_ENV_MODEL_TEST_LOG: log, LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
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
    const api = createClient(`${base}/api`)
    await page.goto(base)
    await expect.poll(async () => (await api.overview()).runtimeModels?.codex?.modelEfforts?.['fixture-retired']?.efforts)
      .toEqual(['medium'])
    await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: '新建分组' }).click()
    await page.getByRole('textbox', { name: '分组名称' }).fill('模型隔离组')
    await chooseComposerOption(page.getByRole('combobox', { name: '新会话默认模型' }), 'fixture-retired')
    const folderEffort = page.getByRole('combobox', { name: '新会话默认强度' })
    const folderEffortList = await openComposerList(folderEffort)
    await expect(folderEffortList.locator('[role="option"][data-value="medium"]')).toHaveCount(1)
    await expect(folderEffortList.locator('[role="option"][data-value="high"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(api.directories(root, '')).rejects.toMatchObject({ status: 404 })
    expect(await api.projectDirectories()).toEqual({ paths: [project] })
    await page.getByRole('combobox', { name: '新会话工作目录' }).selectOption('browse')
    const browser = page.getByRole('dialog', { name: '选择工作目录' })
    await expect(browser).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(browser).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '分组名称' })).toHaveValue('模型隔离组')
    await page.getByRole('combobox', { name: '新会话工作目录' }).selectOption('browse')
    const pathField = browser.getByRole('textbox', { name: '目录路径' })
    await pathField.fill(root)
    await pathField.press('Enter')
    await expect(browser.getByRole('alert')).toHaveText('目录不存在或不在开放范围内')
    await pathField.fill(team)
    await browser.getByRole('button', { name: '前往' }).click()
    await browser.getByRole('button', { name: '使用当前目录' }).click()
    await expect(page.getByRole('combobox', { name: '新会话工作目录' })).toHaveValue(team)
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await page.getByRole('button', { name: '新建 模型隔离组 会话' }).click()
    const selection = page.getByRole('combobox', { name: '会话模型', exact: true })
    await expect(selection).toHaveAttribute('data-value', 'fixture-retired')
    const directory = page.getByLabel('会话工作目录', { exact: true })
    await expect(directory).toContainText('团队')
    await directory.click()
    await page.getByRole('button', { name: '浏览目录…', exact: true }).click()
    await browser.getByRole('textbox', { name: '筛选本层目录' }).fill('项目')
    await expect(browser.getByRole('button', { name: '团队', exact: true })).toHaveCount(0)
    await expect(browser.getByRole('button', { name: '项目 A', exact: true })).toBeVisible()
    await browser.getByRole('combobox', { name: '工程快捷入口' }).selectOption(project)
    await expect(browser.getByRole('navigation', { name: '目录路径' }).getByRole('button', { name: 'Projects' })).toBeVisible()
    await browser.getByRole('button', { name: '使用当前目录' }).click()
    await expect(directory).toHaveAttribute('title', project)
    await page.getByRole('textbox', { name: '消息' }).fill('模型恢复验证')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const replace = page.getByRole('combobox', { name: '更换待发模型并重试' })
    await expect(replace).toBeVisible()
    await expect(page.getByText('等待续接：所选模型不可用')).toBeVisible()
    await page.screenshot({ path: info.outputPath('model-wait.png'), animations: 'disabled' })
    const before = (await api.overview()).sessions.find(session => session.name === '模型恢复验证')!
    expect(before.cwd).toBe(project)
    await api.updateFolder(before.folder, '模型隔离组', undefined, undefined, null)
    await expect(directory).toHaveAttribute('title', project)
    await expect(directory).toHaveAttribute('aria-disabled', 'true')
    const queued = (await api.conversation(before)).queue[0]!
    expect(queued).toMatchObject({ model: 'fixture-retired', modelBlocked: 'model', state: 'pending' })
    expect(queued.retryAt).toBeGreaterThan(Date.now() + 250_000)
    // 默认模型就是列表第一项，不再单独占一行。
    const modelList = await openComposerList(selection)
    expect(await modelList.getByRole('option').evaluateAll(options => options.map(option => option.getAttribute('data-value'))))
      .toEqual(['fixture-fast', 'fixture-retired'])
    await page.keyboard.press('Escape')
    await chooseComposerOption(selection, 'fixture-fast')
    await expect(selection).toBeEnabled()
    await expect(selection).toHaveAttribute('data-value', 'fixture-fast')
    const effort = page.getByRole('combobox', { name: '思考强度', exact: true })
    const effortList = await openComposerList(effort)
    await expect(effortList.locator('[role="option"][data-value="medium"]')).toHaveCount(0)
    await expect(effortList.locator('[role="option"][data-value="high"]')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(replace).toHaveAttribute('data-value', 'fixture-retired')
    const attempts = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(attempts()).toMatchObject([{ model: 'fixture-retired', resumed: false, prompt: '模型恢复验证', cwd: project }])
    await chooseComposerOption(replace, 'fixture-fast')
    await expect(page.getByText('模型更换后完成', { exact: true })).toBeVisible()
    await expect.poll(async () => (await api.conversation(before)).queue).toEqual([])
    const final = await api.conversation(before)
    expect(final.session.model).toBe('fixture-fast')
    expect(final.queue).toEqual([])
    expect(final.messages.map(message => [message.role, message.text])).toEqual([
      ['user', '模型恢复验证'], ['assistant', '模型更换后完成'],
    ])
    expect(attempts().at(-1)).toMatchObject({ model: 'fixture-fast', resumed: true, prompt: '模型恢复验证', cwd: project })
    rmdirSync(join(project, '.git'))
    rmdirSync(project)
    await api.send({ id: 'working-dir-absent', target: { session: before }, text: '等待目录归来', files: [] })
    await expect(page.getByText('等待续接：固定工作目录暂不可用')).toBeVisible()
    expect(attempts()).toHaveLength(2)

    await api.updateFolder(before.folder, undefined, undefined, 'fixture-fast', team)
    await page.reload()
    const newDraft = page.getByRole('button', { name: '新建 模型隔离组 会话', exact: true })
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await newDraft.click()
    await expect(directory).toHaveAttribute('title', team)
    await api.updateFolder(before.folder, undefined, undefined, undefined, projects)
    await page.reload()
    await expect(directory).toHaveAttribute('title', team)
    await page.keyboard.press('Escape')
    const snapshot = '草稿保留创建时的默认目录'
    await page.getByRole('textbox', { name: '消息' }).fill(snapshot)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => (await api.overview()).sessions.find(item => item.name === snapshot)?.cwd).toBe(team)
    await expect.poll(() => attempts().at(-1)).toMatchObject({ prompt: snapshot, cwd: team })
    await expect(page.getByRole('heading', { name: snapshot, exact: true })).toBeVisible()
    await expect(directory).not.toHaveAttribute('aria-disabled', 'true')
    await directory.click()
    await page.getByRole('button', { name: '浏览目录…', exact: true }).click()
    await browser.getByRole('button', { name: '使用当前目录' }).click()
    const followup = 'Codex 换目录续聊'
    await page.getByRole('textbox', { name: '消息' }).fill(followup)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => attempts().at(-1)).toMatchObject({ prompt: followup, cwd: projects, resumed: true })
    await expect.poll(async () => (await api.overview()).sessions.find(item => item.name === snapshot)?.cwd).toBe(projects)
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await newDraft.click()
    await expect(directory).toHaveAttribute('title', projects)
  } finally {
    child.kill()
    await exited
    if (readdirSync(projects).includes('项目 A')) {
      if (readdirSync(project).includes('.git')) rmdirSync(join(project, '.git'))
      rmdirSync(project)
    }
    rmdirSync(team)
    rmdirSync(projects)
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})
