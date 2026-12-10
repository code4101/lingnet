import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('the composer bar keeps one compact row and drops low-priority controls when space runs out', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `composer-bar-${info.project.name}` } as const
  await api.send({ id: target.id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '底栏排版', files: [] })
  await page.goto('/#sessions/codex/' + target.id)
  const bar = page.locator('.composer-bar')
  const turnStyle = bar.locator('.composer-turn-style')
  const model = bar.locator('.composer-select[aria-label="会话模型"]')
  const send = bar.getByRole('button', { name: '发送' })
  await expect(turnStyle).toBeVisible()
  await expect(model).toBeVisible()
  // 底栏不再用原生 select：安卓点原生下拉会弹出系统单选窗口，点开还有箭头占位。
  await expect(bar.locator('select')).toHaveCount(0)
  await expect(model).toContainText('demo-standard')

  await page.screenshot({ path: info.outputPath('composer-bar-wide.png'), animations: 'disabled' })
  // 特别窄时先收掉优先级最低的提问偏好，模型和发送仍保留。
  await page.setViewportSize({ width: 240, height: 720 })
  await expect(turnStyle).toBeHidden()
  await expect(model).toBeVisible()
  await expect(send).toBeVisible()
  await page.screenshot({ path: info.outputPath('composer-bar-tight.png'), animations: 'disabled' })

  // 恢复宽度后重新量自然尺寸，隐藏项自动回来。
  await page.setViewportSize({ width: info.project.name === 'phone' ? 412 : 1440, height: 900 })
  await expect(turnStyle).toBeVisible()
})
