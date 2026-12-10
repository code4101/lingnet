import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('message actions quote, preserve draft content, duplicate files and toggle excerpts', async ({ page, context, isMobile, baseURL }) => {
  const api = createClient(new URL('/api', baseURL!).href)
  const target = { ai: 'codex', id: randomUUID() } as const
  const id = randomUUID()
  const seed = '这是一条带附件的原提问'
  const file = new File(['original file bytes'], '原附件.txt', { type: 'text/plain' })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBIGYfgAAAABJRU5ErkJggg==', 'base64')
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: seed + ' [Image #1]',
    files: [file, new File([new Uint8Array(png)], '原图片.png', { type: 'image/png' })] })
  await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
  await page.goto('/#sessions/codex/' + target.id)
  const article = page.locator(`article.message.user[id="message-${id}"]`)
  const bubble = article.locator('.user-text')
  const menu = page.getByRole('menu', { name: '消息操作' })
  const quote = menu.getByRole('menuitem', { name: '引用这条消息' })
  const draft = page.getByRole('textbox', { name: '消息' })
  const draftQuotes = page.getByRole('list', { name: '消息引用' })
  const copy = menu.getByRole('menuitem', { name: '复制并修改提问' })
  await expect(bubble).toBeVisible()
  const touch = isMobile ? await context.newCDPSession(page) : undefined
  async function openMenu() {
    if (!touch) { await bubble.click({ button: 'right' }); return }
    await bubble.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    const box = (await bubble.boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await expect.poll(() => bubble.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point)).toBe(true)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    try { await expect(menu).toBeVisible() }
    finally { await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  }
  if (!isMobile) {
    await article.hover()
    await expect(article.getByRole('button', { name: '消息评论' })).toBeVisible()
    await expect(article.getByRole('button', { name: '收藏消息' })).toBeVisible()
    await expect(article.getByRole('button', { name: '从此条消息分支' })).toHaveCount(0)
    await article.focus()
    await page.keyboard.press('Shift+F10')
    await expect(quote).toBeFocused()
    await expect(menu.getByRole('menuitem', { name: '加入会话摘录' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(article).toBeFocused()
  }
  await draft.fill('草稿要保留')
  await openMenu()
  await quote.click()
  await expect(draftQuotes.getByRole('listitem')).toHaveCount(1)
  await expect(draft).toHaveValue('草稿要保留')
  await openMenu()
  await quote.click()
  await expect(draftQuotes.getByRole('listitem')).toHaveCount(1)
  await page.reload()
  await expect(draftQuotes.getByRole('listitem')).toHaveCount(1)
  await expect(draft).toHaveValue('草稿要保留')

  await openMenu()
  await copy.click()
  const confirmation = page.getByRole('group', { name: '复制并修改提问' })
  await confirmation.getByRole('button', { name: '取消' }).click()
  await expect(draft).toHaveValue('草稿要保留')
  await openMenu()
  await copy.click()
  await confirmation.getByRole('button', { name: '替换草稿' }).click()
  await expect(draft).toHaveValue(seed + ' [Image #1]')
  await expect(page.getByRole('button', { name: '移除 原附件.txt' })).toBeVisible()
  await expect(page.getByRole('button', { name: '移除 [Image #1]' })).toBeVisible()
  await expect(draftQuotes).toHaveCount(0)
  await draft.fill('再问一次')
  await openMenu()
  await quote.click()
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const expected = `引用前文message_id=${id}：${seed} [Image #1]\n\n再问一次`
  await expect.poll(async () => (await api.conversation(target)).messages.find(message => message.text === expected)?.attachments?.[0]?.name)
    .toBe('原附件.txt')
  const sent = (await api.conversation(target)).messages.find(message => message.text === expected)!
  expect(await (await api.attachmentBlob(sent.attachments![0]!, new AbortController().signal)).text()).toBe('original file bytes')
  await expect(draftQuotes).toHaveCount(0)

  await expect.poll(async () => (await api.conversation(target)).messages.filter(message => message.role === 'assistant').length).toBe(2)
  const assistant = page.locator('article.message.assistant').last()
  const assistantId = (await assistant.getAttribute('id'))!.replace('message-', '')
  await assistant.hover()
  await assistant.getByRole('button', { name: '添加会话摘录' }).click()
  await expect.poll(async () => (await api.conversation(target)).excerpts.map(excerpt => excerpt.messageId)).toEqual([assistantId])
  const pane = page.getByRole('complementary', { name: '会话摘录' })
  await pane.getByRole('button', { name: '关闭面板' }).click()
  await expect(pane).toBeHidden()
  await assistant.hover()
  await assistant.getByRole('button', { name: '移除会话摘录' }).click()
  await expect.poll(async () => (await api.conversation(target)).excerpts).toEqual([])
  await touch?.detach()
})

test('copy an image-only question keeps the screenshot and enables sending', async ({ page, baseURL }) => {
  const api = createClient(new URL('/api', baseURL!).href)
  const target = { ai: 'codex', id: randomUUID() } as const
  const id = randomUUID()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBIGYfgAAAABJRU5ErkJggg==', 'base64')
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '[Image #1]',
    files: [new File([new Uint8Array(png)], '截图.png', { type: 'image/png' })] })
  await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
  await page.goto('/#sessions/codex/' + target.id)
  const article = page.locator(`article.message.user[id="message-${id}"]`)
  const draft = page.getByRole('textbox', { name: '消息' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await article.hover()
  await article.locator('.message-meta time').click({ button: 'right' })
  await page.getByRole('menu', { name: '消息操作' }).getByRole('menuitem', { name: '复制并修改提问' }).click()
  await expect(draft).toHaveValue('[Image #1]')
  await expect(page.getByRole('button', { name: '移除 [Image #1]' })).toBeVisible()
  await expect(send).toBeEnabled()
})

test('quotes only the selected part of an assistant reply', async ({ page, baseURL }) => {
  const api = createClient(new URL('/api', baseURL!).href)
  const target = { ai: 'codex', id: randomUUID() } as const
  const id = randomUUID()
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '局部引用验收', files: [] })
  await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
  const assistant = (await api.conversation(target)).messages.find(message => message.role === 'assistant')!
  await page.goto('/#sessions/codex/' + target.id)
  const article = page.locator(`article.message.assistant[id="message-${assistant.id}"]`)
  const content = article.locator('.message-content')
  const picked = await content.evaluate(node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    let text = walker.nextNode()
    while (text && !(text.textContent ?? '').trim()) text = walker.nextNode()
    const value = text?.textContent ?? ''
    const start = value.search(/\S/)
    const selected = value.slice(start, Math.min(value.length, start + 8))
    const range = document.createRange()
    range.setStart(text!, start)
    range.setEnd(text!, start + selected.length)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const rect = range.getBoundingClientRect()
    // 选区与右键事件在同一帧派发，避免读取/滚动期间被浏览器折叠。
    node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }))
    return { text: selected }
  })
  const menu = page.getByRole('menu', { name: '消息操作' })
  await expect(menu.getByRole('menuitem', { name: '引用选中内容' })).toBeVisible()
  await menu.getByRole('menuitem', { name: '引用选中内容' }).click()
  const quotes = page.getByRole('list', { name: '消息引用' })
  await expect(quotes).toContainText(picked.text)
  await expect(quotes).toContainText('局部引用')
  await page.getByRole('textbox', { name: '消息' }).fill('按标注重点解释')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const expected = `引用前文message_id=${assistant.id}的选中片段（重点标注；完整上下文仍在上文）：${picked.text}\n\n按标注重点解释`
  await expect.poll(async () => (await api.conversation(target)).messages.some(message => message.text === expected)).toBe(true)
})
