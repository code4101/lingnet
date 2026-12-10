import { expect, test } from '@playwright/test'
import { openContext } from './context-menu.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'

test('queue menu planning and continuous scheduling respect queue barriers', async ({ page, isMobile }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-web-plan-'))
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path,
    LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
    LINGNET_WORKDIR: root.path, LINGNET_WORKDIRS: '[]', LINGNET_CODEX_DISCOVER: '0',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
    LINGNET_CODEX_HOME: join(root.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/queue-plan-fixture.mjs'),
    LINGNET_CODEX_MODEL: 'fixture-plan', LINGNET_CODEX_MODELS: '', LINGNET_CODEX_MODEL_EFFORTS: '',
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
    const target = { ai: 'codex', id: 'plan-preview' } as const
    await api.send({ id: 'seed', target: { draft: { ...target, folder: 'default', parent: null } }, text: '准备发件箱', files: [] })
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    await api.pauseQueue(target, true)
    const ids = ['plan-one', 'plan-two', 'plan-three', 'plan-four', 'plan-five']
    for (const [index, id] of ids.entries()) await api.send({ id, target: { session: target }, text: `任务 ${index + 1}`, files: [] })
    await api.addQueueControl(target, 'order-barrier', { kind: 'pause', resumeAt: null }, { anchor: 'plan-three', side: 'after' })
    await page.goto(base + '/#sessions/codex/plan-preview')
    const queueMenu = page.getByRole('menu', { name: '队列操作', exact: true })
    const planMenu = (id: string) => openContext(page, page.locator(`[data-queue-id="${id}"] .queued-state`), queueMenu, isMobile)
    const openPlan = async (id: string) => {
      await planMenu(id)
      await queueMenu.getByRole('menuitem', { name: 'AI 排程', exact: true }).click()
    }
    await openPlan('plan-one')
    await queueMenu.getByRole('menuitem', { name: '立即排程', exact: true }).click()
    await expect(page.getByText('优先级建议已生成')).toBeVisible()
    await expect(page.locator('[data-queue-id="plan-five"] .queued-text')).toHaveAttribute('title', /AI 排程：先准备依赖/)
    const after = await api.conversation(target)
    expect(after.queuePlan).toMatchObject({ state: 'applied', immediate: true, moved: 4 })
    expect(after.queuePaused).toBe(true)
    expect(after.queue.map(item => item.id)).toEqual(['plan-three', 'plan-two', 'plan-one', 'order-barrier', 'plan-five', 'plan-four'])
    expect(after.messages.map(item => item.text)).toEqual(['准备发件箱', '准备完成'])
    await page.getByRole('button', { name: '收起', exact: true }).click()
    await expect(page.getByText('优先级建议已生成')).toHaveCount(0)
    await openPlan('plan-three')
    await queueMenu.getByRole('menuitem', { name: '立即排程', exact: true }).click()
    await expect(page.getByText(/另开 1 个会话并行：合并执行任务 3 和任务 2/)).toBeVisible()
    const immediate = await api.conversation(target)
    expect(immediate.queuePlan).toMatchObject({ state: 'applied', immediate: true })
    expect(immediate.queuePaused).toBe(true)
    expect(immediate.queue.map(item => item.id)).toEqual(['plan-one', 'order-barrier', 'plan-four', 'plan-five'])
    const branch = immediate.queuePlan?.branches?.[0]
    expect(branch?.ids).toEqual(['plan-three', 'plan-two'])
    const childView = await api.conversation(branch!.session)
    expect(childView.queuePaused).toBe(true)
    expect(childView.queue.map(item => item.text)).toEqual(['合并执行任务 3 和任务 2'])
    for (const id of ['plan-one', 'order-barrier']) await api.removeQueued(target, id)
    await page.reload()
    await expect(page.getByLabel('消息队列').locator('[data-queue-id]')).toHaveCount(2)
    await openPlan('plan-four')
    await expect(queueMenu.getByRole('menuitem', { name: '立即排程', exact: true })).toBeDisabled()
    await expect(queueMenu.getByRole('note')).toHaveText('AI 排程至少需要 5 条可编辑的排队消息，当前 2 条。')
    await queueMenu.getByRole('menuitemcheckbox', { name: '自动调度', exact: true }).click()
    await expect.poll(async () => (await api.conversation(target)).queueAutoPlan).toBe(true)
    await page.reload()
    await expect(page.getByLabel('消息队列').locator('[data-queue-id]')).toHaveCount(2)
    await openPlan('plan-four')
    await expect(queueMenu.getByRole('menuitemcheckbox', { name: '自动调度', exact: true })).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    expect((await api.conversation(target)).queue.map(item => item.id)).toEqual(['plan-four', 'plan-five'])
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await expect.poll(async () => (await api.conversation(target)).queue.length).toBe(0)
    const finished = await api.conversation(target)
    expect(finished.queuePlan).toMatchObject({ state: 'applied', automatic: true, moved: 2 })
    expect(finished.messages.filter(item => item.role === 'user').map(item => item.id)).toEqual(['seed', 'plan-five', 'plan-four'])
  } finally {
    child.kill()
    await exited
    root.remove()
  }
})
