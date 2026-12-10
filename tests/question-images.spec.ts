import { expect, test } from '@playwright/test'
import { crc32, deflateSync } from 'node:zlib'
import { createClient } from '../src/client.ts'
import { openSidebarSettings } from './context-menu.ts'

// 1×1 PNG，用于确认 <img> 真的渲染。
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

/** 大图预览要能看出是否被窗口边缘裁掉，1×1 的图太小了。 */
function solidPng(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const row = Buffer.alloc(1 + width * 3, 0xcc)
  row[0] = 0
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('提问图片默认是一代的文本标识，可切换为内联图片', async ({ page, isMobile }, info) => {
  const target = { ai: 'codex', id: `question-images-${info.project.name}` } as const
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const submit = (id: string, text: string, bytes = png) => api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text,
    files: [new File([bytes], 'image.png', { type: 'image/png' })] })
  await submit(target.id + '-tagged', '看图 [Image #1] 效果', solidPng(900, 600))
  await submit(target.id + '-loose', '只有附件没有标识')
  await page.goto(`/#sessions/${target.ai}/${target.id}`)

  // 一代风格：正文里的 [Image #n] 是蓝色文本标识；未被正文引用的图片也收成标识，不展开图片。
  const tagged = page.locator('article.message.user').filter({ hasText: '看图' })
  await expect(tagged.locator('.image-tag')).toHaveText('[Image #1]')
  await expect(tagged.locator('.inline-image-tag')).toHaveCount(0)
  const loose = page.locator('article.message.user').filter({ hasText: '只有附件没有标识' })
  await expect(loose.locator('.image-tag')).toHaveText('[Image #1]')
  await expect(loose.locator('.attachment-image-thumb')).toHaveCount(0)
  await expect(loose.locator('.attachment-image')).toHaveCount(0)
  await expect(loose.locator('.image-tag > img')).toBeHidden()

  // 悬停预览是固定定位的视口浮层：贴近窗口边缘的标识也不会把预览顶出屏幕。
  if (!isMobile) {
    const preview = page.locator('.queued-image-preview')
    const tag = tagged.locator('.image-tag')
    const inside = async (width: number, height: number) => {
      const box = (await preview.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
      expect(box.y + box.height).toBeLessThanOrEqual(height)
    }
    await tag.hover()
    await expect(preview.locator('img')).toBeVisible()
    await inside(1440, 960)
    await page.mouse.move(0, 0)
    await expect(preview).toBeHidden()

    // 窄窗口 + 大图会复现“预览被窗口右边裁掉”的场景，浮层应整体收进视口。
    await page.setViewportSize({ width: 380, height: 640 })
    await tag.hover()
    await expect(preview.locator('img')).toBeVisible()
    await inside(380, 640)
    await page.mouse.move(0, 0)
    await page.setViewportSize({ width: 1440, height: 960 })
  }

  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  const openSidebar = async () => {
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(sidebar).toBeVisible()
  }
  await openSidebar()
  const settings = await openSidebarSettings(page, isMobile, sidebar)
  await expect(settings.getByRole('radio', { name: '文本标识' })).toBeChecked()

  // 切到内联图片：标识位置直接显示图片，未引用的图片也直接展开。
  await settings.getByRole('radio', { name: '内联图片' }).check()
  await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
  await expect(tagged.locator('.inline-image-tag img')).toHaveAttribute('src', /view=image/)
  await expect(tagged.locator('.image-tag')).toHaveCount(0)
  await expect(loose.locator('.attachment-image img')).toHaveAttribute('src', /view=image/)
  await expect(loose.locator('.attachment-image-thumb')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('question-images-inline.png'), animations: 'disabled' })

  // 刷新后沿用本浏览器的选择。
  await page.reload()
  await expect(tagged.locator('.inline-image-tag img')).toBeVisible()
  await openSidebar()
  await openSidebarSettings(page, isMobile, sidebar)
  await expect(settings.getByRole('radio', { name: '内联图片' })).toBeChecked()
})

test('a failed question image retries and falls back to a single-line file card', async ({ page, isMobile }, info) => {
  test.skip(isMobile, '触屏没有悬停预览，文本标识里的图片只在悬停取图时才可能失败')
  const target = { ai: 'codex', id: `question-image-retry-${info.project.name}` } as const
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  await api.send({ id: target.id + '-item', target: { draft: { ...target, folder: 'default', parent: null } },
    text: '图片暂时读不到时不要折行', files: [new File([png], 'image.png', { type: 'image/png' })] })
  let requests = 0
  await page.route('**/attachments/*', route => {
    requests++
    return route.fulfill({ status: 401, body: '' })
  })
  await page.goto(`/#sessions/${target.ai}/${target.id}`)
  const loose = page.locator('article.message.user').filter({ hasText: '不要折行' })
  const tag = loose.locator('.image-tag')
  await expect(tag).toHaveText('[Image #1]')
  // 文本标识默认不加载图片；悬停要看原图时才取，宿主登录衔接失效时拿不到 401 的具体原因，
  // 先按退避重试，仍失败就换成文件名卡片。
  await tag.hover()
  await expect(tag).toHaveClass(/image-fallback/)
  await expect(tag.locator('.image-fallback-name')).toHaveText('image.png')
  await expect(tag.locator('.image-fallback-name')).toHaveCSS('white-space', 'nowrap')
  await expect(tag.locator('.image-fallback-name')).toHaveCSS('text-overflow', 'ellipsis')
  // 只剩一个不可见的探测图，不会再显示折行的 alt。
  await expect(tag.locator('img')).toHaveAttribute('alt', '')
  await expect(tag.locator('img')).toHaveCSS('width', '1px')
  await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThanOrEqual(4)

  // 登录衔接恢复后点击卡片重试，图片立即回填，不需要刷新整页。
  await page.unroute('**/attachments/*')
  await tag.click()
  await expect(tag.locator('img')).toHaveAttribute('src', /view=image/)
})
