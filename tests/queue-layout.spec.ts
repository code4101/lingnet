import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('queued rows keep the message and image thumbnails on one line', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `queue-layout-${info.project.name}` } as const
  await api.send({ id: `${target.id}-first`, target: { draft: { ...target, folder: 'default', parent: null } },
    text: '队列排版验收', files: [] })
  await api.pauseQueue(target, true)
  const png = new Uint8Array(await page.screenshot())
  // 两张图片最容易被挤成第二行：标签、正文、状态必须保持单行。
  await api.send({ id: `${target.id}-image`, target: { session: target },
    text: '手机端队列排版应该压缩到一行才对注意美观问题电脑端也要对齐', files: [
      new File([png], '队列截图-一.png', { type: 'image/png' }),
      new File([png], '队列截图-二.png', { type: 'image/png' }),
    ], notBefore: Date.now() + 3600_000 })
  await page.goto('/#sessions/codex/' + target.id)
  const row = page.getByLabel('消息队列').locator('.queue-row').filter({ hasText: '手机端队列排版' })
  await expect(row).toHaveCount(1)
  const thumbs = row.locator('.queued-image-thumb')
  await expect(thumbs).toHaveCount(2)
  await expect(thumbs.first().locator('img')).toHaveCount(1)
  await expect(row).not.toContainText('[Image #1]')
  const thumb = await thumbs.first().evaluate(node => {
    const rect = node.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  expect(thumb.width).toBeGreaterThanOrEqual(22)
  expect(thumb.width).toBeLessThanOrEqual(28)
  expect(thumb.height).toBe(thumb.width)

  const layout = await row.evaluate(node => {
    const line = node.querySelector('.queued-message-line')!.getBoundingClientRect()
    const files = node.querySelector('.queued-file-list')!.getBoundingClientRect()
    const text = node.querySelector('.queued-text')!.getBoundingClientRect()
    return { row: node.getBoundingClientRect().height, line: line.height, files: files.height,
      textTop: text.top, filesTop: files.top }
  })
  expect(layout.row).toBeLessThan(34)
  expect(layout.line).toBeLessThan(28)
  // 缩略图整行显示，不再把附件拆成第二行。
  expect(layout.files).toBeLessThan(28)
  expect(Math.abs(layout.textTop - layout.filesTop)).toBeLessThan(6)
})
