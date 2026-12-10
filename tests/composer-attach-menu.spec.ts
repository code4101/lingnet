import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('the plus menu groups attachments and queue items, and a blank sketch becomes an image', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `attach-menu-${info.project.name}` } as const
  await api.send({ id: target.id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '添加菜单', files: [] })
  await page.goto('/#sessions/codex/' + target.id)

  const trigger = page.locator('.composer-options > summary').and(page.getByLabel('添加', { exact: true }))
  await trigger.click()
  const menu = page.locator('.composer-options[open] > .composer-popover')
  for (const name of ['图片', '文件', '文件夹', '绘制草图', '暂停器', '模型切换']) {
    await expect(menu.getByRole('button', { name, exact: true })).toBeVisible()
  }
  // 图片直达相册，文件直达手机文件系统；两个入口不共用同一个系统选择器。
  await expect(page.getByLabel('图片', { exact: true })).toHaveAttribute('accept', 'image/*')
  await expect(page.getByLabel('文件', { exact: true })).not.toHaveAttribute('accept')
  await expect(page.getByLabel('文件夹', { exact: true })).toHaveAttribute('webkitdirectory', '')

  await menu.getByRole('button', { name: '绘制草图', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '绘制草图' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('标注画布')).toBeVisible()
  await dialog.getByRole('button', { name: '保存为图片', exact: true }).click()
  await expect(dialog).toBeHidden()

  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('[Image #1]')
  await expect(page.getByRole('list', { name: '草稿附件' }).getByRole('img')).toHaveCount(1)
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
})
