import { expect, test } from '@playwright/test'

const route = '/#sessions/codex/workbench'

async function layout(page: import('@playwright/test').Page) {
  return {
    panel: await page.locator('.composer-panel').boundingBox(),
    input: await page.getByRole('textbox', { name: '消息' }).boundingBox(),
    send: await page.getByRole('button', { name: '发送', exact: true }).boundingBox(),
    scroll: await page.locator('.message-scroll').boundingBox(),
  }
}

test('composer warnings float above the composer without moving any existing layout', async ({ page }) => {
  await page.goto(route)
  const editor = page.getByRole('textbox', { name: '消息' })
  await expect(editor).toBeVisible()
  await editor.fill('布局稳定性验收')
  const before = await layout(page)

  // 真实触发输入区错误：不可信的图片粘贴会落到“读取剪贴板图片失败”分支。
  await editor.evaluate(element => {
    const data = new DataTransfer()
    data.setData('image/png', 'not-a-real-image')
    element.closest('form')!.dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: data, bubbles: true, cancelable: true,
    }))
  })
  const notice = page.getByText('剪贴板没有可读取的图片，请重新截图或选择文件。', { exact: true })
  await expect(notice).toBeVisible()

  const after = await layout(page)
  expect(after.panel).toEqual(before.panel)
  expect(after.input).toEqual(before.input)
  expect(after.send).toEqual(before.send)
  expect(after.scroll).toEqual(before.scroll)

  // 提示浮在输入区上方，而不是插入到表单末尾。
  const noticeBox = (await notice.boundingBox())!
  expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(before.panel!.y + 1)
  await expect(page.locator('.composer-notices')).toHaveCount(1)

  // 旁路提示展示几秒后自动收起，不需要用户手动关闭。
  await expect(notice).toHaveCount(0, { timeout: 8000 })
})
