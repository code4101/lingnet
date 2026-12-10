import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'
import { openComposerOptions } from './composer-options.ts'
import { openContext } from './context-menu.ts'
import { dragTouch } from './touch-drag.ts'
import { localDate } from '../src/PauseScheduleForm.tsx'

for (const outcome of ['request failed', 'acknowledgement lost', 'original changed', 'lease released'] as const) {
  test(`refresh recovers a submitted queue edit when ${outcome}`, async ({ page }, info) => {
    if (outcome === 'request failed') await page.route('**/api/events', route => route.abort())
    await page.goto('/')
    const api = createClient(new URL('/api', page.url()).href)
    const target = { ai: 'codex', id: 'edit-recovery-' + outcome.replaceAll(' ', '-') + '-' + info.project.name } as const
    const id = target.id + '-item'
    await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '编辑前正文',
      files: [], notBefore: Date.now() + 10 * 60_000 })
    await page.goto('/#sessions/codex/' + target.id)
    const row = page.getByLabel('消息队列').locator(`[data-queue-id="${id}"]`)
    let attempts = 0
    let originalToken: string | undefined
    const originalPath = '/queue/' + id + '/edit'
    await page.route('**' + originalPath, async route => {
      if (route.request().method() === 'POST' && !originalToken) {
        const response = await route.fetch()
        originalToken = (await response.json()).token
        return route.fulfill({ response })
      }
      if (route.request().method() !== 'PUT' || ++attempts > 1) return route.fallback()
      if (outcome === 'acknowledgement lost') expect((await route.fetch()).ok()).toBe(true)
      return route.fulfill({ status: 503, json: { detail: '测试保存回执暂时不可用' } })
    })
    await row.locator('.queued-text').dblclick()
    const editor = row.getByRole('form', { name: '编辑排队消息' })
    await editor.getByRole('textbox', { name: '消息正文' }).fill('保留下来的本机改稿')
    await editor.getByLabel('添加附件').setInputFiles({ name: '原始编辑文件.txt', mimeType: 'text/plain', buffer: Buffer.from('recover bytes') })
    await editor.getByRole('textbox', { name: '消息正文' }).press('Enter')
    await expect(editor.getByRole('alert')).toHaveText('测试保存回执暂时不可用')
    const before = (await api.conversation(target)).queue[0]!
    if (outcome === 'original changed' || outcome === 'lease released') {
      await api.cancelQueueEdit(target, id, originalToken!)
    }
    if (outcome === 'original changed') {
      const other = await api.beginQueueEdit(target, id)
      await api.saveQueueEdit(target, id, { token: other.token, text: '另一个窗口的修改', retain: [], files: [], notBefore: other.notBefore })
    }
    await page.reload()
    const recovery = page.getByRole('region', { name: '待同步的排队改稿' })
    if (outcome === 'original changed') {
      await expect(recovery.getByRole('status')).toHaveText('排队改稿待核对')
      await recovery.getByRole('button', { name: '查看改稿' }).click()
      await expect(recovery.getByLabel('本机改稿')).toHaveValue('保留下来的本机改稿')
      await expect(recovery.getByRole('link', { name: '原始编辑文件.txt' })).toHaveAttribute('href', /^blob:/)
      await recovery.getByRole('button', { name: '继续编辑' }).click()
      await expect(editor.getByRole('alert')).toContainText('原排队消息已变化')
      await editor.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(row.getByText('另一个窗口的修改')).toBeVisible()
      await expect(recovery).toBeVisible()
    } else {
      if (outcome === 'lease released') {
        await expect(recovery.getByRole('status')).toHaveText('排队改稿待核对')
        await recovery.getByRole('button', { name: '继续编辑' }).click()
        await expect(editor.getByRole('textbox', { name: '消息正文' })).toHaveValue('保留下来的本机改稿')
        await expect(editor.getByText('原始编辑文件.txt')).toBeVisible()
        await editor.getByRole('textbox', { name: '消息正文' }).press('Enter')
        await expect(editor).toHaveCount(0)
      }
      await expect(row.getByText('保留下来的本机改稿')).toBeVisible()
      await expect(recovery).toHaveCount(0)
      const after = (await api.conversation(target)).queue[0]!
      expect(after.id).toBe(id)
      expect(after.attachments).toHaveLength(1)
      if (outcome === 'acknowledgement lost') expect(after.attachments).toEqual(before.attachments)
      expect(await fetch(api.attachmentUrl(after.attachments![0]!)).then(response => response.text())).toBe('recover bytes')
    }
    await expect.poll(() => attempts).toBe(outcome === 'lease released' ? 3 : 2)
    if (outcome !== 'original changed') await expect(recovery).toHaveCount(0)
  })
}

test('queued attachments stay visible and preview saved and draft images without applying queue edits', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `queue-files-${info.project.name}` } as const
  const id = target.id + '-message'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '正文和附件同时显示',
    files: [new File(['queue text'], '队列资料.txt', { type: 'text/plain' }), new File([png], '原图.png', { type: 'image/png' })],
    notBefore: Date.now() + 5 * 60_000 })
  await page.goto('/#sessions/codex/' + target.id)
  const row = page.getByLabel('消息队列').locator(`[data-queue-id="${id}"]`)
  const files = row.getByRole('group', { name: '排队附件' })
  const preview = files.getByRole('button', { name: '预览 原图.png', exact: true })
  const tooltip = page.getByRole('tooltip')
  await expect(row.getByText('正文和附件同时显示', { exact: true })).toBeVisible()
  await expect(files.getByRole('link', { name: '队列资料.txt', exact: true })).toBeVisible()
  const saved = (await api.conversation(target)).queue[0]!.attachments![1]!
  expect(Buffer.from(await (await fetch(api.attachmentUrl(saved, true))).arrayBuffer())).toEqual(png)
  await page.route('**/attachments/*?view=image', route => route.fulfill({ status: 404 }), { times: 1 })
  if (isMobile) await preview.tap()
  else await preview.hover()
  await expect(tooltip).toHaveText('无法加载图片')
  if (isMobile) await preview.tap()
  else await row.locator('.queued-text').hover()
  await expect(tooltip).toHaveCount(0)
  if (isMobile) await preview.tap()
  else await preview.hover()
  await expect(tooltip.getByRole('img', { name: '原图.png' })).toBeVisible()
  if (isMobile) await preview.tap()
  else await preview.press('Escape')
  await expect(tooltip).toHaveCount(0)

  await row.locator('.queued-text').dblclick()
  const edit = row.getByRole('form', { name: '编辑排队消息' })
  const input = edit.getByRole('textbox', { name: '消息正文' })
  await expect(input).toBeFocused()
  await input.fill('还未保存的修改')
  await edit.getByLabel('添加附件').setInputFiles({ name: '新图.png', mimeType: 'image/png', buffer: png })
  const draft = edit.getByRole('button', { name: '预览 新图.png', exact: true })
  if (isMobile) await draft.tap()
  else await draft.hover()
  await expect(tooltip.getByRole('img', { name: '新图.png' })).toHaveAttribute('src', /^blob:/)
  await expect(tooltip.getByRole('img', { name: '新图.png' })).toBeVisible()
  await expect(input).toHaveValue('还未保存的修改')
  if (isMobile) await draft.tap()
  else await draft.press('Escape')
  await expect(tooltip).toHaveCount(0)
  await input.press('Escape')
  await expect(edit).toHaveCount(0)
  const after = await api.conversation(target)
  expect(after.queue[0]?.text).toBe('正文和附件同时显示')
  expect(after.queue[0]?.attachments?.map(attachment => attachment.name)).toEqual(['队列资料.txt', '原图.png'])
})

test('blur autosave closes the inline editor and syncs the edit in the background', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const session = { ai: 'codex', id: `queue-autosave-${info.project.name}` } as const
  const id = session.id + '-item'
  await api.send({ id, target: { draft: { ...session, folder: 'default', parent: null } }, text: '自动保存前正文',
    files: [], notBefore: Date.now() + 5 * 60_000 })
  await page.goto('/#sessions/codex/' + session.id)
  const queue = page.getByLabel('消息队列')
  const row = queue.locator(`[data-queue-id="${id}"]`)
  await row.locator('.queued-text').dblclick()
  const editor = row.getByRole('form', { name: '编辑排队消息' })
  await editor.getByRole('textbox', { name: '消息正文' }).fill('失焦后自动保存的正文')

  // 拦住后台同步请求，确认编辑区不是等它完成才收起。
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let hit!: () => void
  const requested = new Promise<void>(resolve => { hit = resolve })
  await page.route(`**/queue/${id}/edit`, async route => {
    if (route.request().method() !== 'PUT') return route.fallback()
    hit()
    await gate
    return route.fallback()
  })
  await page.getByRole('textbox', { name: '消息', exact: true }).click()
  await expect(editor).toHaveCount(0)
  await requested
  // 编辑区已经收起，改稿仍在本机日志里等待后台同步。
  await expect(page.getByRole('region', { name: '待同步的排队改稿' })).toBeVisible()
  release()
  await expect(row.locator('.queued-text')).toContainText('失焦后自动保存的正文')
  await expect(page.getByRole('region', { name: '待同步的排队改稿' })).toHaveCount(0)
  expect((await api.conversation(session)).queue.find(item => item.id === id)?.text).toBe('失焦后自动保存的正文')
})

test('images sent from this page preview from the local file instead of downloading again', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const session = { ai: 'codex', id: `local-image-${info.project.name}` } as const
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
  const text = '本地图片预览 ' + info.project.name
  await api.send({ id: session.id, target: { draft: { ...session, folder: 'default', parent: null } }, text: '占位消息',
    files: [], notBefore: Date.now() + 10 * 60_000 })
  await page.goto('/#sessions/codex/' + session.id)
  await api.pauseQueue(session, true)
  await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible()
  await page.getByLabel('图片', { exact: true }).setInputFiles({ name: '本地预览.png', mimeType: 'image/png', buffer: png })
  await expect(page.getByRole('list', { name: '草稿附件' }).getByRole('img', { name: '本地预览.png' })).toBeVisible()
  await page.getByRole('textbox', { name: '消息' }).fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const queued = async () => (await api.conversation(session)).queue.find(item => item.text === text)
  await expect.poll(async () => (await queued())?.attachments?.map(file => file.name)).toEqual(['本地预览.png'])
  const row = page.getByLabel('消息队列').locator(`[data-queue-id="${(await queued())!.id}"]`)
  await expect(row).toBeVisible()
  let downloads = 0
  await page.route('**/attachments/*?view=image', route => {
    downloads++
    return route.fulfill({ status: 404 })
  })
  const preview = row.getByRole('button', { name: '预览 本地预览.png', exact: true })
  const tooltip = page.getByRole('tooltip')
  if (isMobile) await preview.tap()
  else await preview.hover()
  await expect(tooltip.getByRole('img', { name: '本地预览.png' })).toHaveAttribute('src', /^blob:/)
  await expect(tooltip.getByRole('img', { name: '本地预览.png' })).toBeVisible()
  await expect(tooltip).not.toContainText('加载中')
  expect(downloads).toBe(0)
  if (isMobile) await preview.tap()
  else await preview.press('Escape')

  // 刷新后本地文件已不在内存里，才回源服务器取图。
  await page.reload()
  await expect(row).toBeVisible()
  if (isMobile) await preview.tap()
  else await preview.hover()
  await expect(tooltip).toHaveText('无法加载图片')
  expect(downloads).toBeGreaterThan(0)
})

test('queue row shortcuts insert controls, preserve text selection and open comments', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: `queue-menu-${info.project.name}` } as const
  const id = target.id + '-first'
  const text = '未发送的排队消息\n' + '完整正文'.repeat(35)
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } },
    text, files: [], notBefore: Date.now() + 5 * 60_000 })
  await api.pauseQueue(target, true)
  await api.setSessionModel(target, 'demo-fast')
  await page.goto('/#sessions/codex/' + target.id)
  const queue = page.getByLabel('消息队列')
  const row = queue.locator(`[data-queue-id="${id}"]`)
  const body = row.locator('.queued-text')
  const menu = page.getByRole('menu', { name: '队列操作', exact: true })
  await expect(body).toHaveAttribute('title', text)
  if (!isMobile) {
    await body.evaluate(element => {
      const selection = window.getSelection()!
      const range = document.createRange()
      range.selectNodeContents(element)
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await body.click({ button: 'right' })
    await expect(menu).toHaveCount(0)
    await page.evaluate(() => window.getSelection()?.removeAllRanges())
    await body.dblclick()
    const editor = row.getByRole('form', { name: '编辑排队消息', exact: true })
    await expect(editor.getByRole('textbox', { name: '消息正文' })).toHaveValue(text)
    await editor.getByRole('textbox', { name: '消息正文' }).press('Escape')
    await expect(row).toHaveAttribute('tabindex', '0')
  }
  await row.press('Shift+F10')
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitem', { name: '评论', exact: true }).press('Escape')
  await expect(row).toBeFocused()
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await menu.getByRole('menuitem', { name: '在此前暂停', exact: true }).click()
  await expect.poll(async () => (await api.conversation(target)).queue[0]?.control).toEqual({ kind: 'pause', resumeAt: null })
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await menu.getByRole('menuitem', { name: '在此后切换当前模型', exact: true }).click()
  await expect.poll(async () => (await api.conversation(target)).queue[2]?.control).toMatchObject({ kind: 'model', model: 'demo-fast' })
  const modelRow = queue.locator('.queue-row').filter({ hasText: '切换模型 · demo-fast' })
  await openContext(page, modelRow.locator('.queued-state'), menu, isMobile)
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await menu.getByRole('menuitem', { name: '删除控制项', exact: true }).click()
  await expect(modelRow).toHaveCount(0)
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await menu.getByRole('menuitem', { name: '评论', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '消息评论' })).toBeVisible()
  const conversation = await api.conversation(target)
  expect(conversation.messages).toEqual([])
  expect(conversation.queue.map(item => item.control?.kind ?? item.id)).toEqual(['pause', id])
})

test('pause and model controls can be inserted, edited and released without sending control text', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const first = `控制项起点-${info.project.name}`
  const followup = `只发正文-${info.project.name}`
  await page.getByRole('button', { name: '新建 分组 会话', exact: true }).click()
  await page.getByRole('textbox', { name: '消息' }).fill(first)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page).toHaveURL(/#sessions\/codex\/[\w.-]+$/)
  const session = (await api.overview()).sessions.find(item => item.name === first)!
  await expect.poll(async () => (await api.conversation(session)).messages.length).toBe(2)
  await openComposerOptions(page, '添加')
  await page.getByRole('button', { name: '暂停器', exact: true }).click()
  const queue = page.getByLabel('消息队列')
  await expect(queue.getByText('暂停在此处')).toBeVisible()
  const pauseId = (await api.conversation(session)).queue[0]!.id
  const pause = queue.locator(`[data-queue-id="${pauseId}"]`)
  const appointment = pause.getByRole('button', { name: '预约', exact: true })
  const editor = pause.getByRole('form', { name: '暂停器预约', exact: true })
  const when = editor.getByLabel('预约继续时间', { exact: true })
  await appointment.click()
  await expect(when).toBeFocused()
  await expect(when).toHaveValue(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/)
  await expect(api.beginQueueEdit(session, pauseId)).rejects.toMatchObject({ status: 409 })
  await when.fill('2090-04-05T12:30')
  if (isMobile) await editor.getByRole('button', { name: '取消' }).tap()
  else await when.press('Escape')
  await expect(editor).toHaveCount(0)
  await expect(appointment).toBeFocused()
  expect((await api.conversation(session)).queue[0]?.control).toEqual({ kind: 'pause', resumeAt: null })
  let acknowledge!: () => void
  const delayed = new Promise<void>(resolve => { acknowledge = resolve })
  await page.route('**/api/submissions', async route => {
    const response = await route.fetch()
    await delayed
    await route.fulfill({ response })
  }, { times: 1 })
  try {
    await page.getByRole('textbox', { name: '消息' }).fill(followup)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const followupRows = queue.locator('.queue-row').filter({ hasText: followup })
    // The event stream can show the server queue before the POST response clears IndexedDB.
    // 一代普通待发行的状态位显示加入时间；服务端队列行以“排队中”提示区别于本地“待发送”行。
    await expect(followupRows.locator('.queued-state')).toHaveAttribute('title', /排队中/)
    await expect(followupRows).toHaveCount(1)
  } finally {
    acknowledge()
  }
  const pending = (await api.conversation(session)).queue.find(item => item.text === followup)!
  await api.addQueueControl(session, crypto.randomUUID(), { kind: 'model', model: 'demo-fast' }, { anchor: pending.id, side: 'before' })
  // 队列前面可能还有暂停器等控制项，按内容定位这条模型控制，不依赖固定序号。
  await expect(queue.locator('.queue-row').filter({ hasText: '切换模型 · demo-fast' })).toHaveCount(1)
  // 未固定模型时显示列表第一项（运行器默认），队列控制项不会改动它。
  await expect(page.getByRole('combobox', { name: '会话模型' })).toHaveAttribute('data-value', 'demo-standard')
  if (isMobile) await appointment.tap()
  else await pause.getByText('暂停在此处', { exact: true }).dblclick()
  await expect(when).toBeFocused()
  const futureAt = Math.ceil((Date.now() + 10 * 60_000) / 60_000) * 60_000
  await when.fill(localDate(futureAt))
  if (isMobile) await editor.getByRole('button', { name: '保存', exact: true }).tap()
  else await when.press('Enter')
  await expect(editor).toHaveCount(0)
  await expect(pause.locator('time')).toHaveAttribute('datetime', new Date(futureAt).toISOString())
  expect((await api.conversation(session)).messages).toHaveLength(2)

  await appointment.click()
  await expect(when).toHaveValue(localDate(futureAt))
  await when.fill(localDate(Date.now() - 60_000))
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(async () => (await api.conversation(session)).queue.length).toBe(0)
  const final = await api.conversation(session)
  expect(final.messages.filter(item => item.role === 'user').map(item => item.text)).toEqual([first, followup])
  expect(final.messages.at(-1)?.model).toBe('demo-fast')
  await expect(page.getByRole('combobox', { name: '会话模型' })).toHaveAttribute('data-value', 'demo-fast')
})

test('schedule, pause, edit attachments and reorder the outbox before delivering once', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const first = `定时首条-${info.project.name}`
  const second = `排在前面-${info.project.name}`
  const session = { ai: 'codex', id: 'scheduled-' + info.project.name } as const
  const future = new Date(Date.now() + 5 * 60_000)
  await api.send({ id: session.id, target: { draft: { ...session, folder: 'default', parent: null } }, text: first,
    files: [new File([Buffer.from('old')], 'old.txt', { type: 'text/plain' })], notBefore: future.getTime() })
  await page.goto('/#sessions/codex/' + session.id)
  const queue = page.getByLabel('消息队列')
  const row = (text: string) => queue.locator('.queue-row').filter({ hasText: text })
  await expect(row(first)).toContainText('定时')
  await api.pauseQueue(session, true)
  await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible()
  const before = await api.conversation(session)
  const queued = before.queue[0]!
  expect(queued.notBefore).toBeGreaterThan(Date.now() + 200_000)
  expect(before.messages).toEqual([])
  await page.getByRole('textbox', { name: '消息' }).fill(second)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(row(second)).toBeVisible()

  await row(first).locator('.queued-text').dblclick()
  const firstRow = queue.locator(`[data-queue-id="${queued.id}"]`)
  const editor = firstRow.getByRole('form', { name: '编辑排队消息' })
  const body = editor.getByRole('textbox', { name: '消息正文' })
  await expect(body).toHaveValue(first)
  await expect(body).toBeFocused()
  // 行内编辑是本地操作，状态仍显示排队时间，不出现“编辑中”。
  await expect(firstRow.locator('.queued-state')).not.toContainText('编辑中')
  await expect(api.beginQueueEdit(session, queued.id)).rejects.toThrow('其他窗口')
  await body.fill('保留原件的试编辑')
  await editor.getByRole('button', { name: '移除附件 old.txt' }).click()
  await body.press('Escape')
  await expect(editor).toHaveCount(0)
  await expect(firstRow.locator('.queued-text')).toHaveAttribute('title', first)
  expect((await api.conversation(session)).queue[0]?.attachments).toHaveLength(1)
  await firstRow.locator('.queued-text').dblclick()
  await expect(body).toBeFocused()
  await body.fill('编辑后保留的消息')
  await body.press('End')
  await body.press('Shift+Enter')
  await page.keyboard.insertText('第二行')
  await expect(body).toHaveValue('编辑后保留的消息\n第二行')
  await editor.getByRole('button', { name: '移除附件 old.txt' }).click()
  await editor.getByLabel('添加附件').setInputFiles({ name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('new body') })
  await body.evaluate(input => {
    const files = new DataTransfer()
    files.items.add(new File(['pasted'], 'pasted.txt', { type: 'text/plain' }))
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files }))
  })
  await expect(editor.getByText('pasted.txt', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: '移除附件 pasted.txt' }).click()
  await page.screenshot({ path: info.outputPath('outbox-edit.png'), animations: 'disabled' })
  let attempts = 0
  await page.route(`**/queue/${queued.id}/edit`, route => {
    if (route.request().method() !== 'PUT' || ++attempts > 1) return route.fallback()
    return route.fulfill({ status: 503, json: { detail: '测试暂时无法保存' } })
  })
  await body.press('Enter')
  await expect(editor.getByRole('alert')).toHaveText('测试暂时无法保存')
  await expect(body).toHaveValue('编辑后保留的消息\n第二行')
  await expect(editor.getByText('new.txt', { exact: true })).toBeVisible()
  expect((await api.conversation(session)).queue.find(item => item.id === queued.id)?.text).toBe(first)
  await body.press('Enter')
  await expect(editor).toHaveCount(0)
  expect(attempts).toBe(2)
  const edited = row('编辑后保留的消息')
  await expect(edited).toBeVisible()
  // 一代行内编辑不提供定时字段：保存沿用原定时，解除定时只能走编辑接口。
  expect((await api.conversation(session)).queue.find(item => item.id === queued.id)?.notBefore).toBe(queued.notBefore)
  const release = await api.beginQueueEdit(session, queued.id)
  await api.saveQueueEdit(session, queued.id, { token: release.token, text: release.text,
    retain: release.attachments.map(file => file.id), files: [], notBefore: null, revision: release.revision })
  expect(await fetch(api.attachmentUrl(queued.attachments![0]!)).then(response => response.status)).toBe(404)
  if (isMobile) {
    // 手机上不再放上下箭头，直接用手指拖动状态徽标排序。
    await expect(page.getByRole('button', { name: '前移排队消息' })).toHaveCount(0)
    await dragTouch(page, row(second).locator('.queued-state'), edited)
    await expect(queue.locator('.queue-row').first()).toContainText(second)
  } else {
    await row(second).locator('.queued-state').dragTo(edited)
    await expect(queue.locator('.queue-row').first()).toContainText(second)
  }
  await page.getByRole('button', { name: '继续', exact: true }).click()
  await expect.poll(async () => (await api.conversation(session)).queue).toEqual([])
  const sent = (await api.conversation(session)).messages.filter(message => message.role === 'user')
  expect(sent.map(message => message.text)).toEqual([second, '编辑后保留的消息\n第二行'])
  expect(await fetch(api.attachmentUrl(sent[1]!.attachments![0]!)).then(response => response.text())).toBe('new body')
})

test('the queue context menu adjusts weights and keeps equal weights in order', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'queue-weight-' + info.project.name } as const
  const first = target.id + '-first'
  const second = target.id + '-second'
  const later = Date.now() + 10 * 60_000
  await api.send({ id: first, target: { draft: { ...target, folder: 'default', parent: null } }, text: '权重消息一', files: [], notBefore: later })
  await api.send({ id: second, target: { session: target }, text: '权重消息二', files: [], notBefore: later })
  await page.goto('/#sessions/codex/' + target.id)
  const queue = page.getByLabel('消息队列')
  const row = (id: string) => queue.locator(`[data-queue-id="${id}"]`)
  const menu = page.getByRole('menu', { name: '队列操作' })
  const order = () => queue.locator('.queue-row .queued-text').allTextContents()
  const bump = async (id: string, times: number) => {
    for (let index = 0; index < times; index++) {
      await openContext(page, row(id), menu, isMobile, { x: 12, y: 12 })
      await menu.getByRole('menuitem', { name: '优先级', exact: true }).click()
      await expect(menu.getByRole('note')).toContainText('队列权重')
      await menu.getByRole('menuitem', { name: '权重 +1' }).click()
      await expect(menu).toHaveCount(0)
    }
  }
  await expect.poll(order).toEqual(['权重消息一', '权重消息二'])
  await bump(second, 2)
  await expect.poll(async () => (await api.conversation(target)).queue.map(item => [item.id, item.weight ?? 0]))
    .toEqual([[second, 2], [first, 0]])
  await expect.poll(order).toEqual(['权重消息二', '权重消息一'])
  // 抬到同权重后回到原来的先后，不因刷新权重而乱序。
  await bump(first, 2)
  await expect.poll(async () => (await api.conversation(target)).queue.map(item => [item.id, item.weight ?? 0]))
    .toEqual([[first, 2], [second, 2]])
  await openContext(page, row(first), menu, isMobile, { x: 12, y: 12 })
  await menu.getByRole('menuitem', { name: '优先级', exact: true }).click()
  await menu.getByRole('menuitem', { name: '权重归零' }).click()
  await expect.poll(async () => (await api.conversation(target)).queue.map(item => [item.id, item.weight ?? 0]))
    .toEqual([[second, 2], [first, 0]])
  await expect.poll(order).toEqual(['权重消息二', '权重消息一'])
})

test('queue menu watches a message and restores the checked state after reload', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'queue-watch-' + info.project.name } as const
  const id = target.id + '-follow-up'
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } },
    text: '需要回来看的提问', files: [], notBefore: Date.now() + 10 * 60_000 })
  await page.goto('/#sessions/codex/' + target.id)
  const queue = page.getByLabel('消息队列')
  const row = queue.locator(`[data-queue-id="${id}"]`)
  const menu = page.getByRole('menu', { name: '队列操作' })
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await expect(menu.getByRole('menuitemcheckbox', { name: '关注', exact: true })).toHaveAttribute('aria-checked', 'false')
  await menu.getByRole('menuitemcheckbox', { name: '关注', exact: true }).click()
  await expect.poll(async () => (await api.conversation(target)).queue.find(item => item.id === id)?.watched).toBe(true)
  await page.reload()
  await openContext(page, row.locator('.queued-state'), menu, isMobile)
  await expect(menu.getByRole('menuitemcheckbox', { name: '关注', exact: true })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
})

test('queued images render thumbnails instead of numbered tags', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const target = { ai: 'codex', id: 'queue-image-tags-' + info.project.name } as const
  const id = target.id + '-item'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await api.send({ id, target: { draft: { ...target, folder: 'default', parent: null } }, text: '队列图片编号',
    files: [new File([png], 'first.png', { type: 'image/png' }), new File(['notes body'], 'notes.txt', { type: 'text/plain' }),
      new File([png], 'second.png', { type: 'image/png' })], notBefore: Date.now() + 10 * 60_000 })
  await page.goto('/#sessions/codex/' + target.id)
  const row = page.getByLabel('消息队列').locator(`[data-queue-id="${id}"]`)
  // 队列里直接显示图片本身，不出现编号文字、附件图标和文件名；文本附件保持原样。
  const thumbs = row.locator('.queued-image-thumb img')
  await expect(thumbs).toHaveCount(2)
  await expect(row.locator('.queued-image-tag')).toHaveCount(0)
  await expect(row).not.toContainText('[Image #1]')
  await expect(row.locator('.queued-image-only svg')).toHaveCount(0)
  await expect(row).not.toContainText('first.png')
  await expect(row).not.toContainText('second.png')
  await expect(row.getByText('notes.txt', { exact: true })).toBeVisible()
  expect(await thumbs.first().evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
  await page.screenshot({ path: info.outputPath('queue-image-thumbs.png'), animations: 'disabled' })
})
