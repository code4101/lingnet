import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Locator } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('message images have an in-page viewer and the same menu from thumbnails and the viewer', async ({ page, context, isMobile, baseURL }, info) => {
  const origin = new URL(baseURL!).origin
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  await page.goto('/')
  const pictures = await page.evaluate(() => ['#5285bb', '#d0905c'].map(color => {
    const image = document.createElement('canvas')
    image.width = 240; image.height = 160
    const ctx = image.getContext('2d')!
    ctx.fillStyle = color; ctx.fillRect(0, 0, image.width, image.height)
    return image.toDataURL('image/png').split(',')[1]!
  }))
  const images = pictures.map(image => new Uint8Array(Buffer.from(image, 'base64')))
  const api = createClient(origin + '/api')
  const target = { ai: 'codex', id: randomUUID() } as const
  await api.send({ id: randomUUID(), target: { draft: { ...target, folder: 'default', parent: null } }, text: '图片验收',
    files: images.map((data, index) => new File([data], `示例图-${index + 1}.png`, { type: 'image/png' })) })
  await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
  await page.goto('/#sessions/codex/' + target.id)
  const thumb = page.getByRole('img', { name: '示例图-1.png' })
  await expect(thumb).toBeVisible()
  const menu = page.getByRole('menu', { name: '图片操作' })
  const cdp = isMobile ? await context.newCDPSession(page) : undefined
  async function openMenu(image: Locator) {
    if (!cdp) { await image.click({ button: 'right' }); return }
    await image.scrollIntoViewIfNeeded()
    const box = (await image.boundingBox())!
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] })
    try { await expect(menu).toBeVisible() }
    finally { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  }
  const src = await thumb.evaluate(image => (image as HTMLImageElement).src)
  await openMenu(thumb)
  await menu.getByRole('menuitem', { name: '复制图片地址' }).click()
  await expect(page.getByText('已复制图片地址', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(src)

  const trigger = thumb.locator('xpath=ancestor::a[1]')
  if (isMobile) await thumb.tap()
  else { await trigger.focus(); await page.keyboard.press('Enter') }
  const gallery = page.getByRole('dialog', { name: '消息原图' })
  const visibleImage = gallery.getByRole('img')
  await expect(gallery).toBeVisible()
  await expect(gallery.getByText('1 / 2')).toBeVisible()
  await gallery.screenshot({ path: info.outputPath('message-gallery.png'), animations: 'disabled' })
  await gallery.getByRole('button', { name: '放大', exact: true }).click()
  await expect(visibleImage).toHaveAttribute('style', /scale\(1\.2\)/)
  await gallery.getByRole('button', { name: '顺时针旋转', exact: true }).click()
  await expect(visibleImage).toHaveAttribute('style', /rotate\(90deg\)/)
  await gallery.getByRole('button', { name: '按原始大小查看', exact: true }).click()
  await expect(gallery).toHaveAttribute('data-natural', 'true')
  await gallery.getByRole('button', { name: '适应窗口', exact: true }).click()
  await gallery.getByRole('button', { name: '下一张' }).click()
  await expect(gallery.getByRole('img', { name: '示例图-2.png' })).toBeVisible()
  await expect(gallery.getByText('2 / 2')).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(gallery.getByText('1 / 2')).toBeVisible()
  if (!isMobile) {
    const box = (await visibleImage.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 15)
    await page.mouse.up()
    await expect(visibleImage).toHaveAttribute('style', /translate\(30px, 15px\)/)
    await page.keyboard.press('0')
  }

  await openMenu(visibleImage)
  await expect(gallery.getByRole('menu', { name: '图片操作' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(gallery).toBeVisible()
  await gallery.getByRole('button', { name: '复制图片', exact: true }).click()
  await expect(gallery.getByText('已复制图片，可直接粘贴')).toBeVisible()
  expect(await page.evaluate(async () => (await navigator.clipboard.read()).some(item => item.types.includes('image/png')))).toBe(true)
  await openMenu(visibleImage)
  const downloadPending = page.waitForEvent('download')
  await menu.getByRole('menuitem', { name: '下载图片' }).click()
  const download = await downloadPending
  expect(download.suggestedFilename()).toBe('示例图-1.png')
  expect(await readFile((await download.path())!)).toEqual(Buffer.from(images[0]!))
  await page.keyboard.press('Escape')
  await expect(gallery).toHaveCount(0)
  await expect(trigger).toBeFocused()

  const view = await api.conversation(target)
  const reply = view.messages.find(item => item.role === 'assistant')!
  reply.text += `\n\n![回复中的图片](${src})`
  await page.route('**/api/sessions/codex/' + target.id, route => route.fulfill({ json: view }))
  await page.reload()
  await page.getByRole('img', { name: '回复中的图片' }).click()
  await expect(gallery.getByRole('img')).toBeVisible()
  await gallery.getByRole('button', { name: '关闭原图' }).click()
  await cdp?.detach()
})
