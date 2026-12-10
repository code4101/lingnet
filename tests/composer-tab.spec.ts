import { expect, test } from '@playwright/test'

test('Tab inserts a literal tab in the composer instead of moving focus', async ({ page }) => {
  await page.goto('/#sessions/codex/workbench')
  const editor = page.getByRole('textbox', { name: '消息' })
  await editor.click()
  await editor.fill('abc')
  await page.keyboard.press('Tab')
  await expect(editor).toHaveValue('abc\t')
  await expect(editor).toBeFocused()
  // 光标留在制表符之后，继续输入不会跳到末尾以外的位置。
  await page.keyboard.type('d')
  await expect(editor).toHaveValue('abc\td')
})
