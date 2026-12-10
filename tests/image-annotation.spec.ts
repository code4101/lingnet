import { expect, test } from '@playwright/test'

test('composer images can be annotated and the new image is what gets sent', async ({ page, isMobile }, info) => {
  await page.goto('/#sessions/codex/workbench')
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  // 桌面和手机会共用演示会话，文件名带上端别，避免互相看到对方发出的图片。
  const name = `问题截图-${isMobile ? '手机' : '桌面'}`
  // 画布按原图像素 1:1 显示，用一张小图确保整张都落在对话框里。
  const png = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 240
    const context = canvas.getContext('2d')!
    context.fillStyle = '#eef2f7'
    context.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png').split(',')[1]!
  }), 'base64')
  await page.locator('input[aria-label="图片"]').setInputFiles({ name: `${name}.png`, mimeType: 'image/png', buffer: png })
  const annotate = page.getByRole('button', { name: /^标注图片/ })
  await expect(annotate).toBeVisible()
  await annotate.click()

  const dialog = page.getByRole('dialog', { name: '标注图片' })
  await expect(dialog).toBeVisible()
  const canvas = page.getByLabel('标注画布')
  await expect(canvas).toBeVisible()
  await expect.poll(() => canvas.evaluate(node => (node as HTMLCanvasElement).width)).toBeGreaterThan(300)
  // 显示尺寸等于原图像素，打开标注时不缩放原图。
  const naturalWidth = await canvas.evaluate(node => (node as HTMLCanvasElement).width)
  await expect.poll(async () => Math.round((await canvas.boundingBox())!.width)).toBe(naturalWidth)
  const before = await canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())
  await page.screenshot({ path: info.outputPath('annotator-open.png'), animations: 'disabled' })

  // 先画方框，再切箭头画一条；画布像素必须变化。
  const box = (await canvas.boundingBox())!
  const drag = async (fromX: number, fromY: number, toX: number, toY: number) => {
    await page.mouse.move(box.x + box.width * fromX, box.y + box.height * fromY)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * toX, box.y + box.height * toY, { steps: 6 })
    await page.mouse.up()
  }
  await drag(.15, .15, .55, .45)
  await dialog.getByRole('button', { name: '箭头' }).click()
  await dialog.getByRole('button', { name: '黄色' }).click()
  await drag(.2, .8, .8, .6)
  const after = await canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())
  expect(after).not.toBe(before)
  await page.screenshot({ path: info.outputPath('annotator-drawn.png'), animations: 'disabled' })

  // 撤销只影响最后一笔，保存后草稿换成新的图片文件。
  await dialog.getByRole('button', { name: '撤销' }).click()
  await dialog.getByRole('button', { name: '保存为图片' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.composer-area').getByRole('img', { name: `${name}-标注.png` })).toBeVisible()

  await page.getByRole('button', { name: '发送', exact: true }).click()
  // 文本标识模式下消息里的图片不展开；用 img 的 data-image-name 确认发送的是标注后的新图。
  await expect(page.locator(`.message.user img[data-image-name="${name}-标注.png"]`)).toHaveCount(1)
  await expect(page.locator(`.message.user img[data-image-name="${name}.png"]`)).toHaveCount(0)
})

test('annotator closes without changing the draft image', async ({ page, isMobile }) => {
  await page.goto('/#sessions/codex/workbench')
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  const name = `取消演示-${isMobile ? '手机' : '桌面'}`
  const png = await page.screenshot()
  await page.locator('input[aria-label="图片"]').setInputFiles({ name: `${name}.png`, mimeType: 'image/png', buffer: png })
  await page.getByRole('button', { name: /^标注图片/ }).click()
  const dialog = page.getByRole('dialog', { name: '标注图片' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.composer-area').getByRole('img', { name: `${name}.png` })).toBeVisible()
  await expect(page.getByRole('img', { name: `${name}-标注.png` })).toHaveCount(0)
})
