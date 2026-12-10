import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'
import { openSidebarSettings } from './context-menu.ts'

test('failed outbox writes preserve the composer and allow one successful retry', async ({ page }, info) => {
  await page.goto('/#sessions/codex/workbench')
  const composer = page.locator('.composer-area')
  const input = composer.getByRole('textbox', { name: '消息', exact: true })
  const send = composer.getByRole('button', { name: '发送', exact: true })
  const prompt = '发件箱恢复验收 ' + info.project.name
  await composer.locator('input[type=file]:not([accept])').setInputFiles({
    name: '说明.txt', mimeType: 'text/plain', buffer: Buffer.from('原始附件'),
  })
  await input.fill(prompt)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args)
      if (this.name === 'outbox') {
        IDBObjectStore.prototype.put = put
        this.transaction.abort()
      }
      return request
    }
  })
  await send.click()
  await expect(composer.getByText('本机未能保存待发消息，请重试')).toBeVisible()
  await expect(input).toHaveValue(prompt)
  await expect(composer.getByRole('list', { name: '草稿附件' }).getByText('说明.txt')).toBeVisible()
  await send.click()
  await expect(input).toHaveValue('')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'workbench' } as const
  await expect.poll(async () => (await api.conversation(target)).messages
    .filter(row => row.role === 'user' && row.text === prompt)
    .map(row => row.attachments?.map(file => file.name))).toEqual([['说明.txt']])
})

test('pasted screenshots use clipboard items when the file list has no usable bytes', async ({ page }, info) => {
  await page.goto('/#sessions/codex/workbench')
  const input = page.getByRole('textbox', { name: '消息', exact: true })
  const original = await input.evaluate(element => {
    const clipboard = new DataTransfer()
    const canvas = document.createElement('canvas')
    const image = canvas.toDataURL('image/png').split(',')[1]!
    const bytes = Uint8Array.from(atob(image), character => character.charCodeAt(0))
    clipboard.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }))
    Object.defineProperty(clipboard, 'files', { value: [new File([], 'clipboard.png', { type: 'image/png' })] })
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
    return image
  })
  const files = page.getByRole('list', { name: '草稿附件' })
  await expect(files.getByRole('img', { name: 'clipboard.png' })).toBeVisible()
  await page.reload()
  await expect(files.getByRole('img', { name: 'clipboard.png' })).toBeVisible()
  const prompt = '截图原件粘贴验收 ' + info.project.name
  await input.fill(prompt)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'workbench' } as const
  const sent = async () => (await api.conversation(target)).messages.find(row => row.text === prompt)?.attachments
  await expect.poll(async () => (await sent())?.map(file => [file.name, file.type])).toEqual([['clipboard.png', 'image/png']])
  const [file] = (await sent())!
  const uploaded = await api.attachmentBlob(file!, new AbortController().signal)
  expect(Buffer.from(await uploaded.arrayBuffer())).toEqual(Buffer.from(original, 'base64'))
})

test('pasted images insert [Image #n] at the caret and stay inline in the sent question', async ({ page }, info) => {
  await page.goto('/#sessions/codex/workbench')
  const composer = page.locator('.composer-area')
  const input = composer.getByRole('textbox', { name: '消息', exact: true })
  const suffix = info.project.name
  await input.fill(`前${suffix}后`)
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(1, 1))
  const paste = (name: string, color: string) => input.evaluate((element, { name, color }) => {
    const canvas = document.createElement('canvas')
    canvas.width = 8
    canvas.height = 8
    canvas.getContext('2d')!.fillStyle = color
    canvas.getContext('2d')!.fillRect(0, 0, 8, 8)
    const bytes = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]!), character => character.charCodeAt(0))
    const clipboard = new DataTransfer()
    clipboard.items.add(new File([bytes], name, { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
  }, { name, color })

  await paste('一.png', '#5285bb')
  await expect(input).toHaveValue(`前[Image #1]${suffix}后`)
  // 光标落在标识后面，紧接着输入的文字留在原位置。
  await page.keyboard.type('，')
  await expect(input).toHaveValue(`前[Image #1]，${suffix}后`)

  // 回到开头再粘一张：编号和附件顺序一起调整，正文标识仍按出现顺序对应图片。
  await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0))
  await paste('二.png', '#d0905c')
  await expect(input).toHaveValue(`[Image #1]前[Image #2]，${suffix}后`)
  await composer.getByRole('button', { name: '移除 [Image #1]', exact: true }).click()
  await expect(input).toHaveValue(`前[Image #1]，${suffix}后`)

  const prompt = `前[Image #1]，${suffix}后`
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'workbench' } as const
  await expect.poll(async () => (await api.conversation(target)).messages
    .find(row => row.role === 'user' && row.text === prompt)?.attachments?.length).toBe(1)
  await expect(page.locator('article.message.user').filter({ hasText: `，${suffix}后` })
    .getByText('[Image #1]', { exact: true })).toBeVisible()
})

test('unreadable clipboard images do not add an empty attachment or interrupt plain text paste', async ({ page }) => {
  await page.goto('/#sessions/codex/workbench')
  const input = page.getByRole('textbox', { name: '消息', exact: true })
  const pasted = await input.evaluate(element => {
    const clipboard = new DataTransfer()
    clipboard.items.add(new File([], 'empty.png', { type: 'image/png' }))
    clipboard.setData('text/plain', '普通文本')
    return element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }))
  })
  expect(pasted).toBe(true)
  await expect(page.getByText('剪贴板没有可读取的图片', { exact: false })).toBeVisible()
  await expect(page.getByRole('list', { name: '草稿附件' })).toHaveCount(0)
})

test('unsent attachments preview their originals after reload without changing the outgoing files', async ({ page, isMobile }, info) => {
  await page.goto('/#sessions/codex/workbench')
  const target = { ai: 'codex', id: 'workbench' } as const
  const api = createClient(new URL('/api', page.url()).href)
  const images = await page.evaluate(() => ['#5285bb', '#d0905c'].map(color => {
    const element = document.createElement('canvas')
    element.width = 240
    element.height = 160
    const ctx = element.getContext('2d')!
    ctx.fillStyle = color
    ctx.fillRect(0, 0, element.width, element.height)
    return element.toDataURL('image/png').split(',')[1]!
  }))
  const first = { name: '图一.png', mimeType: 'image/png', buffer: Buffer.from(images[0]!, 'base64') }
  const second = { name: '图二.png', mimeType: 'image/png', buffer: Buffer.from(images[1]!, 'base64') }
  const textFile = { name: '随附说明.txt', mimeType: 'text/plain', buffer: Buffer.from('原始文本') }
  const unrecognized = { name: '损坏图片.png', mimeType: 'image/png', buffer: Buffer.from('not an image') }
  const composer = page.locator('.composer-area')
  const files = composer.getByRole('list', { name: '草稿附件' })
  await composer.locator('input[type=file]:not([accept])').setInputFiles([first, textFile, unrecognized, second])
  await expect(files.getByRole('img')).toHaveCount(2)
  // 图片编号内嵌在正文里，附件卡片只留缩略图；非图片附件仍按文件名展示。
  await expect(composer.getByRole('textbox', { name: '消息' })).toHaveValue('[Image #1][Image #2][Image #3]')
  await expect(files.getByText(textFile.name)).toBeVisible()
  await page.reload()
  // 草稿里的图片点开是标注编辑器；这里只验收刷新后原件仍能正常解码。
  const picture = files.getByRole('img', { name: second.name, exact: true })
  await expect.poll(() => picture.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(240)
  await expect(picture).toHaveAttribute('src', /^blob:/)
  await files.getByRole('button', { name: '移除 [Image #1]', exact: true }).click()
  // 图片按当前顺序重新编号：移除第一张后，损坏图片成为 #1，再移除它，第二张仍保留。
  await files.getByRole('button', { name: '移除 [Image #1]', exact: true }).click()
  await expect(files.getByRole('img')).toHaveCount(1)
  const text = '草稿原件验收 ' + info.project.name
  await composer.getByRole('textbox', { name: '消息' }).fill(text)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  const sentFiles = async () => (await api.conversation(target)).messages.find(row => row.text === text)?.attachments
  await expect.poll(async () => (await sentFiles())?.map(file => file.name)).toEqual([textFile.name, second.name])
  for (const [file, expected] of (await sentFiles())!.map((file, index) => [file, [textFile, second][index]!] as const)) {
    const blob = await api.attachmentBlob(file, new AbortController().signal)
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(expected.buffer)
  }
  // 本用例验收附件字节和浏览器缓存，不验收标识样式；切到内联图片让消息里的 <img> 真正加载。
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const settings = await openSidebarSettings(page, isMobile, sidebar)
  await settings.getByRole('radio', { name: '内联图片' }).check()
  await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
  // 同一浏览器刚发出的图片直接用本地字节显示，不重新向服务器取图；刷新后才回源。
  const sentImage = page.locator(`article.message.user img[data-image-name="${second.name}"]`).first()
  await expect(sentImage).toHaveAttribute('src', /^blob:/)
  await page.reload()
  await expect(sentImage).toHaveAttribute('src', /^\/api\/attachments\//)
  // 附件内容按 ID 固定，再次打开页面时直接复用浏览器缓存，不再重复下载。
  const source = new URL((await sentImage.getAttribute('src'))!, page.url()).href
  const cached = await page.request.get(source)
  expect(cached.headers()['cache-control']).toBe('private, max-age=31536000, immutable')
  expect(cached.headers().vary).toBe('Cookie')
  await page.reload()
  await expect(sentImage).toBeVisible()
  // 资源计时里 transferSize 为 0 表示直接用了本地缓存，没有再次走网络。
  await expect.poll(() => page.evaluate(url => performance.getEntriesByName(url).map(entry => {
    const timing = entry as PerformanceResourceTiming
    return { transferSize: timing.transferSize, decodedBodySize: timing.decodedBodySize }
  }), source)).toContainEqual({ transferSize: 0, decodedBodySize: second.buffer.length })
})
