import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'
import { chooseComposerOption, openComposerList } from './composer-select.ts'
import { openSidebarMenu } from './context-menu.ts'

test('DSH keeps a single visible conversation through ACP resume and rollover', async ({ page, isMobile }) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lingnet-browser-dsh-'))
  const log = join(root, 'sessions.jsonl')
  const child = spawn(process.execPath, ['server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
      LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '1',
      LINGNET_PORT: '0', LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_WORKDIRS: '[]',
      LINGNET_DSH_EXECUTABLE: resolve('tests/dsh-acp-fixture.mjs'), LINGNET_DSH_HOME: root,
      LINGNET_DSH_MODEL: 'fixture-dsh', LINGNET_DSH_MODELS: 'fixture-fast', LINGNET_DSH_ENV_DSH_FIXTURE_LOG: log,
      LINGNET_DSH_EFFORTS: '', LINGNET_DSH_MODEL_EFFORTS: '', LINGNET_DSH_DISCOVER: '1',
      LINGNET_DSH_ENV_DSH_FIXTURE_CASE: 'rollover', LINGNET_RETRY_DELAY_MS: '100', LINGNET_THREAD_RETRIES: '3',
      LINGNET_CODEX_HOME: '', LINGNET_CODEX_EXECUTABLE: '', LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
    },
  })
  const exited = once(child, 'close')
  try {
    const output = createInterface({ input: child.stdout })
    let port: string | undefined
    for await (const line of output) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = 'http://127.0.0.1:' + port
    const api = createClient(base + '/api')
    await page.goto(base)
    await expect.poll(async () => (await api.overview()).runtimeModels?.dsh?.modelEfforts).toEqual({
      'fixture-dsh': { efforts: ['low', 'high'], defaultEffort: 'low' },
      'fixture-fast': { efforts: ['medium'], defaultEffort: 'medium' },
    })
    await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: '新建分组' }).click()
    const folder = page.getByRole('dialog', { name: '新建分组' })
    await folder.getByRole('textbox', { name: '分组名称' }).fill('强度验收')
    const folderModel = folder.getByRole('combobox', { name: '新会话默认模型' })
    const folderEffort = folder.getByRole('combobox', { name: '新会话默认强度' })
    await chooseComposerOption(folderModel, 'fixture-fast')
    const folderEffortList = await openComposerList(folderEffort)
    await expect(folderEffortList.locator('[role="option"][data-value="high"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await chooseComposerOption(folderEffort, 'medium')
    await chooseComposerOption(folderModel, 'fixture-dsh')
    await expect(folderEffort).toHaveAttribute('data-value', '')
    await chooseComposerOption(folderEffort, 'high')
    await folder.getByRole('button', { name: '创建', exact: true }).click()
    await page.getByRole('region', { name: '强度验收' }).getByRole('button', { name: '新建 强度验收 会话', exact: true }).click()
    const message = page.getByRole('textbox', { name: '消息' })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const replies = page.getByText('DSH 回复', { exact: true })
    const sessionEffort = page.getByRole('combobox', { name: '思考强度', exact: true })
    const contextMeter = page.locator('summary[aria-label="上下文窗口 17/100 （17%）"]')
    await expect(sessionEffort).toHaveAttribute('data-value', 'high')
    await message.fill('DSH 首轮')
    await send.click()
    await expect(replies).toHaveCount(1)
    await expect(contextMeter).toBeVisible()
    const ref = (await api.overview()).sessions.find(session => session.ai === 'dsh')
    expect(ref).toBeTruthy()
    const conversationUrl = page.url()
    await page.reload()
    await expect(sessionEffort).toHaveAttribute('data-value', 'high')
    await chooseComposerOption(sessionEffort, 'low')
    await expect.poll(async () => (await api.conversation(ref!)).session.effort).toBe('low')
    await contextMeter.click()
    await expect(page.getByText('17/100 （17%）', { exact: true })).toBeVisible()
    await expect(page.getByText('输入合计', { exact: true })).toHaveCount(0)
    await message.fill('DSH 续接')
    const effortList = await openComposerList(sessionEffort)
    await expect(effortList.locator('[role="option"][data-value="medium"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(api.send({ id: 'incompatible-effort', target: { session: ref! }, text: '不应送达', files: [], effort: 'medium' }))
      .rejects.toThrow('所选模型不支持')
    await send.click()
    await expect(replies).toHaveCount(2)
    await api.pauseQueue(ref!, true)
    await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible()
    await message.fill('触发换线程')
    await send.click()
    await expect.poll(async () => (await api.conversation(ref!)).queue[0]?.effort).toBe('low')
    const queued = (await api.conversation(ref!)).queue[0]!
    await api.addQueueControl(ref!, crypto.randomUUID(), { kind: 'model', effort: 'high' }, { anchor: queued.id, side: 'before' })
    await expect(page.getByText('切换强度 · 高', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await expect(replies).toHaveCount(3)
    await expect(sessionEffort).toHaveAttribute('data-value', 'high')
    expect(page.url()).toBe(conversationUrl)
    expect((await api.overview()).sessions.filter(session => session.ai === 'dsh')).toHaveLength(1)
    await expect.poll(async () => (await api.conversation(ref!)).messages.map(item => [item.role, item.text])).toEqual([
      ['user', 'DSH 首轮'], ['assistant', 'DSH 回复'], ['user', 'DSH 续接'], ['assistant', 'DSH 回复'],
      ['user', '触发换线程'], ['assistant', 'DSH 回复'],
    ])
    expect((await api.conversation(ref!)).queue).toEqual([])
    expect(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { method: 'session/new', sessionId: 'dsh-fixture-thread' },
      { method: 'session/new', sessionId: 'dsh-fixture-thread' },
      { method: 'session/resume', sessionId: 'dsh-fixture-thread' },
      ...Array.from({ length: 4 }, () => ({ method: 'session/resume', sessionId: 'dsh-fixture-thread' })),
      { method: 'session/new', sessionId: 'dsh-fixture-handoff' },
    ])
  } finally {
    child.kill()
    await exited
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})
