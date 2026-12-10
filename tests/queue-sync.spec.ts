import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('a sent message stays visible until the server queue snapshot confirms it', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `queue-sync-${info.project.name}` } as const
  const held = target.id + '-held'
  await api.send({ id: held, target: { draft: { ...target, folder: 'default', parent: null } },
    text: `队列占位-${info.project.name}`, files: [], notBefore: Date.now() + 60 * 60_000 })
  await api.pauseQueue(target, true)
  await page.goto('/#sessions/codex/' + target.id)
  const queue = page.getByLabel('消息队列')
  await expect(queue.locator(`[data-queue-id="${held}"]`)).toBeVisible()

  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/sessions/codex/${target.id}`, async route => {
    if (route.request().method() === 'GET') await gate
    await route.fallback()
  })

  const text = `发送后保持显示-${info.project.name}`
  await page.getByRole('textbox', { name: '消息' }).fill(text)
  const posted = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/submissions')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await posted

  const row = queue.locator('.queue-row').filter({ hasText: text })
  await expect(row).toHaveCount(1)
  await expect(row.locator('.queued-state')).toHaveText('发送中')
  // 控件提前占位，同步完成前保持禁用，避免正文和缩略图左右跳动。
  await expect(row.getByRole('button')).toHaveCount(2)
  await expect(row.getByRole('button', { name: '引导' })).toBeDisabled()
  await expect(row.getByRole('button', { name: '移除待发消息' })).toBeDisabled()
  const guideWidth = await row.getByRole('button', { name: '引导' }).evaluate(node => node.getBoundingClientRect().width)
  const contentRight = await row.locator('.queue-content').evaluate(node => node.getBoundingClientRect().right)

  release()
  await expect(row.locator('.queued-state')).toHaveAttribute('title', /排队中/)
  await expect(row).toHaveCount(1)
  await expect(row.locator('.queued-state')).not.toHaveText('发送中')
  await expect(row.getByRole('button', { name: '引导' })).toBeVisible()
  await expect(row.getByRole('button', { name: '引导' })).toBeDisabled()
  await expect(row.getByRole('button', { name: '移除排队消息' })).toBeEnabled()
  expect(Math.abs(await row.getByRole('button', { name: '引导' }).evaluate(node => node.getBoundingClientRect().width) - guideWidth)).toBeLessThanOrEqual(1)
  expect(Math.abs(await row.locator('.queue-content').evaluate(node => node.getBoundingClientRect().right) - contentRight)).toBeLessThanOrEqual(1)
})
