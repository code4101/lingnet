import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'
import { chooseSidebarCategory } from './context-menu.ts'

const route = '/#sessions/codex/workbench'

test('real tree, browser history, and scoped editable excerpts', async ({ page, isMobile }, info) => {
  test.skip(isMobile, '桌面会话树与右栏交互')
  await page.goto(route)
  await expect(page.getByRole('heading', { name: '灵网工作台', exact: true })).toBeVisible()
  await expect(page.getByText('左侧展开分组和子会话', { exact: false })).toBeVisible()
  await page.screenshot({ path: info.outputPath('desktop-workspace.png'), animations: 'disabled' })
  await page.getByRole('link', { name: '队列与断线恢复' }).click()
  await expect(page.getByRole('heading', { name: '队列与断线恢复' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: '灵网工作台', exact: true })).toBeVisible()
  await page.getByRole('link', { name: '灵网工作台' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: '新建子会话', exact: true }).click()
  await expect(page.getByText('写下第一条消息', { exact: true })).toBeVisible()
  await page.getByRole('textbox', { name: '消息' }).fill('自动验收子会话')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByRole('heading', { name: '自动验收子会话' })).toBeVisible()
  const url = new URL(page.url())
  const child = decodeURIComponent(url.hash.split('/').at(-1)!)
  expect((await createClient(new URL('/api', url).href).conversation({ ai: 'codex', id: child })).session.parent).toEqual({ ai: 'codex', id: 'workbench' })
  await expect(page.getByText('Codex 演示运行器')).toBeVisible()
  await page.getByRole('button', { name: '备忘', exact: true }).click()
  await page.getByRole('button', { name: '添加卡片' }).click()
  const memoEditor = page.getByRole('textbox', { name: '卡片正文' })
  await memoEditor.fill('核验持久化')
  await memoEditor.press('Enter')
  await expect(memoEditor).toBeHidden()
  const savedMemo = page.getByRole('complementary', { name: '备忘' }).getByRole('article')
  await expect(savedMemo.getByText('核验持久化', { exact: true })).toBeVisible()
  await page.locator('article.message.assistant').last().hover()
  await page.getByRole('button', { name: '添加会话摘录' }).click()
  await page.getByRole('complementary', { name: '会话摘录' }).locator('button[aria-expanded=false]').click()
  await expect(page.getByRole('button', { name: '跳到原消息' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('desktop-tools.png'), animations: 'disabled' })
})

test('a memo renders its draft image and opens for editing in place', async ({ page, isMobile }) => {
  const key = `备忘预览 ${isMobile ? '手机' : '桌面'}`
  await page.route('**/memo-preview-fixture.png', route => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdsAAAAASUVORK5CYII=', 'base64'),
  }))
  await page.goto(route)
  await page.getByRole('button', { name: '备忘', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '备忘' })
  await panel.locator('header').getByRole('button', { name: '添加卡片' }).click()
  const editor = panel.getByRole('textbox', { name: '卡片正文' })
  await editor.fill(`**${key}**\n\n![${key}图片](/memo-preview-fixture.png)`)
  await expect(editor).toHaveCSS('font-size', '13px')
  await panel.getByRole('button', { name: '预览', exact: true }).click()
  const image = panel.getByRole('img', { name: key + '图片' })
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
  await expect(panel.getByText(key, { exact: true })).toHaveCSS('font-size', '13px')
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  const card = panel.getByRole('article').filter({ hasText: key })
  // 对齐一代备忘卡片：列表里是限高纯文本（Markdown 源文），图片只在编辑器预览里渲染
  await expect(card).toContainText(`![${key}图片](/memo-preview-fixture.png)`)
  await card.click()
  await expect(editor).toHaveValue(`**${key}**\n\n![${key}图片](/memo-preview-fixture.png)`)
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  // 对齐一代：卡片上没有删除按钮，点开卡片在编辑器里删除
  await card.click()
  await panel.getByRole('button', { name: '删除', exact: true }).click()
  await panel.getByRole('button', { name: '返回', exact: true }).click()
  await expect(editor).toHaveValue(`**${key}**\n\n![${key}图片](/memo-preview-fixture.png)`)
  await panel.getByRole('button', { name: '删除', exact: true }).click()
  await panel.getByRole('button', { name: '确认删除', exact: true }).click()
  await expect(card).toHaveCount(0)
})

test('composer resizes temporarily and offline acceptance reconnects exactly once', async ({ page, context, isMobile }, info) => {
  await page.goto(route)
  const editor = page.getByRole('textbox', { name: '消息' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await expect(editor).toBeVisible()
  await expect(page.getByText('左侧展开分组和子会话', { exact: false })).toBeVisible()
  const text = `离线验收 ${isMobile ? '手机' : '桌面'}`
  await editor.fill(text)
  const grip = page.getByRole('separator', { name: '调整输入框高度' })
  // 拖动把手贴在输入框上沿，不再单独占一条空带把正文压下去。
  const gap = await editor.evaluate(node => node.getBoundingClientRect().top - node.closest('.composer-panel')!.getBoundingClientRect().top)
  expect(gap).toBeLessThan(16)
  const start = (await editor.boundingBox())!.height
  if (isMobile) {
    const cdp = await context.newCDPSession(page)
    const box = (await grip.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 100 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    const box = (await grip.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y - 125, { steps: 7 })
    await page.mouse.up()
  }
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(start + 65)
  if (isMobile) {
    await page.setViewportSize({ width: 390, height: 375 })
    await expect(send).toBeInViewport()
    await page.screenshot({ path: info.outputPath('phone-short-viewport.png'), animations: 'disabled' })
  }
  await context.setOffline(true)
  await expect(page.getByText('离线', { exact: true })).toBeVisible()
  await send.click()
  await expect(editor).toHaveValue('')
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeLessThan(start + 5)
  await expect(page.getByText('待发送')).toBeVisible()
  await context.setOffline(false)
  await expect(page.locator('.message.user').getByText(text, { exact: true })).toHaveCount(1)
  await expect(page.getByText('待发送')).toHaveCount(0)
  if (isMobile) {
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByText('工作中', { exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('phone-conversation.png'), animations: 'disabled' })
  }
})

test('turn preferences attach the preview exactly once or persist with the same conversation', async ({ page, context, isMobile }, info) => {
  await page.goto(route)
  const client = createClient(new URL('/api', page.url()).href)
  const editor = page.getByRole('textbox', { name: '消息' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const trigger = page.locator('.composer-options > summary[aria-label="提问偏好"]')
  const panel = page.locator('.turn-style-panel')
  async function open() {
    if (isMobile) await trigger.tap()
    else await trigger.click()
    await expect(panel).toBeVisible()
  }
  async function preview() {
    const description = panel.locator('details').filter({ hasText: '查看附加提示词' })
    if (!await description.evaluate(node => (node as HTMLDetailsElement).open)) await description.locator('summary').click()
    return (await description.locator('pre').textContent())!
  }
  async function delivered(text: string, expected: string) {
    await expect.poll(async () => (await client.conversation({ ai: 'codex', id: 'workbench' })).messages
      .filter(row => row.role === 'user' && row.text.startsWith(text)).map(row => row.text)).toEqual([expected])
  }
  await expect(trigger).toContainText('本次')
  await open()
  await panel.getByRole('radio', { name: '分析探讨' }).check()
  await panel.getByRole('slider', { name: '自主程度' }).press('End')
  await panel.getByRole('slider', { name: '规划深度' }).press('Home')
  const first = '本次偏好验收 ' + info.project.name
  const extra = await preview()
  expect(extra).toContain('自主程度（目标驱动）')
  expect(extra).toContain('规划深度（直接处理）')
  expect(extra).toContain('模式：分析探讨')
  await expect(panel).toBeInViewport()
  await editor.fill(first)
  await context.setOffline(true)
  try {
    await send.click()
    await expect(editor).toHaveValue('')
    await expect(trigger).toContainText('本次')
    await expect(page.getByText('待发送')).toBeVisible()
  } finally { await context.setOffline(false) }
  await delivered(first, first + '\n\n' + extra)
  const plain = '恢复原样 ' + info.project.name
  await editor.fill(plain)
  await send.click()
  await delivered(plain, plain)
  await open()
  await panel.getByRole('radio', { name: '本会话' }).check()
  await panel.getByRole('slider', { name: '规划深度' }).press('End')
  const persistent = await preview()
  await page.goto('/#sessions/codex/queue')
  await expect(trigger).toContainText('本次')
  await page.goto(route)
  await page.reload()
  await expect(trigger).toContainText('会话偏好')
  await open()
  await expect(panel.getByRole('radio', { name: '本会话' })).toBeChecked()
  expect(await preview()).toBe(persistent)
  const chosen = '会话偏好验收 ' + info.project.name
  await editor.fill(chosen)
  await send.click()
  await delivered(chosen, chosen + '\n\n' + persistent)
  await expect(trigger).toContainText('会话偏好')
})

test('a draft keeps the next text and attachment when its first message acquires a session', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder('首条回执验收-' + info.project.name, 'codex')
  const editor = page.getByRole('textbox', { name: '消息' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const text = '首条问题 ' + info.project.name
  const follow = '回执到达前写好的下一条 ' + info.project.name
  const contents = Buffer.from('saved before the first receipt')
  let acknowledge!: () => void
  let release!: () => void
  const submitted = new Promise<void>(resolve => { acknowledge = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  try {
    await page.getByRole('button', { name: '新建 ' + folder.name + ' 会话', exact: true }).click()
    await page.route('**/api/submissions', async request => {
      const response = await request.fetch()
      acknowledge()
      await waiting
      await request.fulfill({ response })
    }, { times: 1 })
    await editor.fill(text)
    await editor.press('Shift+Enter')
    await expect(editor).toHaveValue(text + '\n')
    await editor.fill(text)
    expect(await editor.evaluate(node => node.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
    ))).toBe(true)
    if (isMobile) {
      await editor.press('Enter')
      await expect(editor).toHaveValue(text + '\n')
      await send.click()
    } else await editor.press('Enter')
    await expect(editor).toHaveValue('')
    await submitted
    await editor.fill(follow)
    await page.locator('input[aria-label=文件]').setInputFiles({
      name: 'follow-up-proof.txt', mimeType: 'text/plain', buffer: contents,
    })
    release()

    await expect(page).toHaveURL(/#sessions\/codex\//)
    await expect(editor).toHaveValue(follow)
    await expect(page.getByRole('button', { name: '移除 follow-up-proof.txt', exact: true })).toBeVisible()
    await page.reload()
    await expect(editor).toHaveValue(follow)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '移除 follow-up-proof.txt', exact: true })).toBeVisible()
    await send.click()
    const messages = page.locator('.message.user')
    await expect(messages.getByText(text, { exact: true })).toHaveCount(1)
    await expect(messages.getByText(follow, { exact: true })).toHaveCount(1)
    const link = messages.getByRole('link', { name: 'follow-up-proof.txt', exact: true })
    await expect(link).toHaveCount(1)
    expect(await (await page.request.get((await link.getAttribute('href'))!)).body()).toEqual(contents)
  } finally {
    release()
  }
})

test('a refused local submission remains available for a manual retry', async ({ page }, info) => {
  await page.goto(route)
  await page.route('**/api/submissions', request => request.fulfill({ status: 409, json: {
    detail: '测试用拒绝回执',
  } }), { times: 1 })
  const editor = page.getByRole('textbox', { name: '消息' })
  const text = '手动重试消息 ' + info.project.name
  await editor.fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByText('测试用拒绝回执', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '重试待发消息', exact: true }).click()
  await expect(page.locator('.message.user').getByText(text, { exact: true })).toHaveCount(1)
  await expect(page.getByText('测试用拒绝回执', { exact: true })).toHaveCount(0)
})

test('phone drawer retains the heading and back navigation', async ({ page, isMobile }) => {
  test.skip(!isMobile, '手机导航布局')
  await page.goto(route)
  await expect(page.getByRole('heading', { name: '灵网工作台', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await page.getByRole('link', { name: '移动端输入体验' }).click()
  await expect(page.getByRole('heading', { name: '移动端输入体验', exact: true })).toBeVisible()
  await expect(page.getByRole('complementary', { name: '会话列表' })).toBeHidden()
  await page.goBack()
  await expect(page.getByRole('heading', { name: '灵网工作台', exact: true })).toBeVisible()
})

test('attachment body survives offline acceptance and intact delivery', async ({ page, context, isMobile }) => {
  test.skip(isMobile, '文件内容传输契约')
  await page.goto(route)
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  const bytes = Buffer.from('LingNet offline attachment')
  await context.setOffline(true)
  await page.locator('input[aria-label=文件]').setInputFiles({ name: 'offline-proof.txt', mimeType: 'text/plain', buffer: bytes })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByText('待发送')).toBeVisible()
  await context.setOffline(false)
  const link = page.getByRole('link', { name: 'offline-proof.txt', exact: true })
  await expect(link).toHaveCount(1)
  const response = await context.request.get((await link.getAttribute('href'))!)
  expect(await response.body()).toEqual(bytes)
})

test('a running background conversation is visible before the navigation refresh completes', async ({ page, context }, info) => {
  const stream = page.waitForResponse(response => response.url().endsWith('/api/events') && response.ok())
  await page.goto(route)
  await stream
  await expect(page.getByRole('heading', { name: '灵网工作台' })).toBeVisible()
  const sessionPath = '/api/sessions/claude-code/layout'
  const form = new FormData()
  const prompt = `后台会话已预载的消息 ${info.project.name}`
  form.set('payload', JSON.stringify({ id: `background-${info.project.name}`, target: { session: { ai: 'claude-code', id: 'layout' } }, text: prompt }))
  const warm = page.waitForResponse(response => response.url().endsWith(sessionPath) && response.ok())
  const sent = await context.request.post('/api/submissions', { multipart: form })
  expect(sent.ok(), await sent.text()).toBeTruthy()
  await warm
  await expect.poll(async () => {
    const response = await context.request.get(sessionPath)
    return (await response.json()).messages.some((message: { text: string }) => message.text === prompt)
  }).toBe(true)
  // Wait for completion in the same existing tab before holding the next read.
  let letRead: () => void = () => {}
  const permission = new Promise<void>(resolve => { letRead = resolve })
  await page.route(`**${sessionPath}`, async route => { await permission; await route.continue().catch(() => {}) })
  try {
    const open = page.getByRole('button', { name: '会话列表', exact: true })
    if (!(await page.getByRole('complementary', { name: '会话列表' }).isVisible())) await open.click()
    await page.getByRole('link', { name: '移动端输入体验' }).click()
    await expect(page.getByRole('heading', { name: '移动端输入体验', exact: true })).toBeVisible()
    await expect(page.getByText(prompt, { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('warm-conversation.png'), animations: 'disabled' })
  } finally { letRead() }
})

test('a restored Goal shows that continuation awaits explicit resume', async ({ page }) => {
  const session = { ai: 'codex', id: 'restored-goal', name: '恢复目标验收', folder: 'restored', parent: null,
    updatedAt: Date.now(), status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const goal = { threadId: 'restored-codex', objective: '核对原目标', status: 'active', tokenBudget: 400,
    tokensUsed: 87, timeUsedSeconds: 17, createdAt: 300, updatedAt: 301 }
  const sessionPath = '**/api/sessions/codex/' + session.id
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session],
    folders: [{ id: session.folder, name: '恢复', harness: 'codex', writable: true, color: '#6680aa' }] } }))
  await page.route(sessionPath, route => route.fulfill({ json: {
    session, messages: [], queue: [], memos: [], excerpts: [], turn: null, goalAvailable: true,
  } }))
  let resumes = 0
  await page.route(sessionPath + '/goal', route => route.fulfill({ json: { goal, ...(resumes ? {} : { continuationHeld: true }) } }))
  await page.route(sessionPath + '/goal/resume', route => {
    expect(route.request().method()).toBe('POST')
    resumes++
    return route.fulfill({ json: { goal } })
  })
  await page.goto('/#sessions/codex/' + session.id)
  await page.getByRole('button', { name: '目标', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '目标' })
  await expect(panel.getByText('恢复备份后续跑待确认')).toBeVisible()
  await expect(panel.getByText('87 / 400 tokens')).toBeVisible()
  await expect(panel.getByRole('button', { name: '暂停目标' })).toHaveCount(0)
  await panel.getByRole('button', { name: '恢复目标' }).click()
  await expect(panel.getByText('已启用')).toBeVisible()
  expect(resumes).toBe(1)
})

test('legacy history loads back to an excerpt and displays the session subagents', async ({ page, context: browser }, info) => {
  const legacy = { ai: 'codex', id: 'legacy' }
  const session = { ...legacy, name: '会话历史验收', folder: 'legacy-group', parent: null, updatedAt: Date.now(),
    status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const input = JSON.stringify({ path: 'project/AGENTS.md' })
  const recent = { id: 'latest', role: 'assistant', text: '最近的回复提到 SKILL.md', createdAt: Date.now(),
    activity: [{ id: 'tool', name: 'workspace/read_file', status: 'completed', input: { text: input, length: input.length } }] }
  const old = { id: 'anchor', role: 'user', text: '原消息保留在更早的历史', createdAt: Date.now() - 60000 }
  const excerpt = { messageId: old.id, text: '索引到原记录', updatedAt: Date.now(), summaryOnly: true,
    source: { role: old.role, createdAt: old.createdAt } }
  const fullText = '此处保存旧版完整摘录的正文，和原始问题分别保留。'
  let pages = 0
  let details = 0
  await browser.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'compatibility', sessions: [session],
    folders: [{ id: session.folder, name: '历史', harness: 'codex', writable: false, color: '#6680aa' }] } }))
  await page.route('**/api/sessions/codex/legacy', route => route.fulfill({ json: {
    session, messages: [recent], queue: [], memos: [], excerpts: [excerpt],
    agents: [{ id: 'agent-id', status: 'running', label: '整理会话索引', task: '核对历史消息与原始标识' },
      { id: 'done-id', status: 'completed', label: '检查分页记录' }],
    turn: { id: 'r', phase: 'working', text: '正在核对索引' }, nextBefore: 50,
  } }))
  await page.route('**/api/sessions/codex/legacy/excerpts/anchor', route => route.fulfill(++details === 1
    ? { status: 503, json: { detail: '正文暂不可读' } }
    : { json: { ...excerpt, text: fullText, summaryOnly: undefined } }))
  await page.route('**/history?before=*', route => {
    const before = new URL(route.request().url()).searchParams.get('before')
    pages++
    return route.fulfill({ json: before === '50' ? { messages: [], nextBefore: 10 } : { messages: [old], nextBefore: null } })
  })
  await page.goto('/#sessions/codex/legacy')
  await page.getByRole('button', { name: '会话上下文', exact: true }).click()
  const context = page.getByRole('complementary', { name: '会话上下文' })
  await expect(context.getByText('project/AGENTS.md', { exact: false })).toBeVisible()
  await expect(context.getByText('SKILL.md', { exact: false })).toHaveCount(0)
  await expect(context.getByText(/仅包含已加载的消息片段/)).toBeVisible()
  await context.getByRole('button', { name: '关闭面板' }).click()
  await page.getByRole('button', { name: '子代理', exact: true }).click()
  const tools = page.getByRole('complementary', { name: '子代理' })
  await expect(tools.getByText('1 个活动中')).toBeVisible()
  await tools.getByText('整理会话索引').click()
  await expect(tools.getByText('核对历史消息与原始标识')).toBeVisible()
  await page.screenshot({ path: info.outputPath('subagents.png'), animations: 'disabled' })
  await tools.getByRole('button', { name: '关闭面板' }).click()
  await page.getByRole('button', { name: '会话摘录', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '会话摘录' })
  const row = panel.getByRole('button', { name: /索引到原记录/ })
  await expect(row.locator('time')).toHaveAttribute('datetime', new Date(old.createdAt).toISOString())
  await expect(row).toContainText('提问')
  expect(details).toBe(0)
  await row.click()
  await expect(panel.getByRole('alert')).toContainText('正文暂不可读')
  await expect(panel.getByRole('button', { name: '复制正文' })).toHaveCount(0)
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(panel.getByText(fullText, { exact: true })).toBeVisible()
  await panel.getByRole('button', { name: '复制正文' }).click()
  await expect(panel.getByText('已复制摘录正文')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fullText)
  expect(details).toBe(2)
  await page.getByRole('button', { name: '跳到原消息' }).click()
  await expect(page.getByText(old.text, { exact: true })).toBeInViewport()
  expect(pages).toBe(2)
})

test('archiving clears the row immediately before the server confirms the write', async ({ page, context, isMobile }) => {
  test.skip(isMobile, '会话右键归档')
  await page.goto(route)
  await expect(page.getByRole('heading', { name: '灵网工作台' })).toBeVisible()
  // An archived disposable child avoids changing the demo used in other scenarios.
  await page.getByRole('link', { name: /^灵网工作台/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: '新建子会话', exact: true }).click()
  await page.getByRole('textbox', { name: '消息' }).fill('归档即时交互验收')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const child = page.getByRole('link', { name: '归档即时交互验收' })
  await expect(child).toBeVisible()
  await expect(page.locator('.working')).toHaveCount(0)
  let release: () => void = () => {}
  const wait = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/sessions/**/archive', async route => { await wait; await route.continue().catch(() => {}) })
  try {
    await child.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '归档' }).click()
    await expect(child).toHaveCount(0)
    const elsewhere = await context.request.get('/api/overview')
    expect((await elsewhere.json()).sessions.some((session: { name: string; archived: boolean }) =>
      session.name === '归档即时交互验收' && !session.archived)).toBeTruthy()
    release()
    await expect.poll(async () => {
      const overview = await (await context.request.get('/api/overview')).json() as { sessions: { name: string; archived: boolean }[] }
      return overview.sessions.find(session => session.name === '归档即时交互验收')?.archived
    }).toBe(true)
    await expect(page.getByRole('button', { name: '分组', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await chooseSidebarCategory(page, '归档', isMobile)
    await expect(page.getByRole('button', { name: 'Codex', exact: true })).toHaveAttribute('aria-expanded', 'true')
    await expect(child).toBeVisible()
    await page.reload()
    await expect(page.getByRole('button', { name: /^更多会话分类/ })).toHaveAccessibleName('更多会话分类，当前归档')
    await expect(child).toBeVisible()
  } finally { release() }
})

test('question size uses rendered image dimensions and excludes document contents', async ({ page, isMobile }) => {
  const session = { ai: 'codex', id: 'question-size', name: '提问估算验收', folder: 'history', parent: null,
    updatedAt: Date.now(), status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdsAAAAASUVORK5CYII=', 'base64')
  let releaseImage!: () => void
  const imageReady = new Promise<void>(resolve => { releaseImage = resolve })
  await page.route('**/api/attachments/delayed-question-image?view=image', async route => {
    await imageReady
    await route.fulfill({ contentType: 'image/png', body: picture })
  })
  await page.route('**/broken-question-image.png', route => route.fulfill({ status: 404, body: '' }))
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'compatibility', sessions: [session],
    folders: [{ id: session.folder, name: '历史', harness: session.ai, writable: false, color: '#6680aa' }] } }))
  await page.route('**/api/sessions/codex/question-size', route => route.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [], agents: [], nextBefore: null,
    messages: [
      { id: 'text-only', text: '中文abcd' },
      { id: 'file-only', text: '', attachments: [{ id: 'large-file', name: '原件.txt', type: 'text/plain', size: 100_000 }] },
      { id: 'with-image', text: '中文abcd[Image #1]', attachments: [{ id: 'delayed-question-image', name: '附件.png', type: 'image/png', size: picture.length }] },
      { id: 'broken-image', text: '', images: ['/broken-question-image.png'] },
    ].map((row, index) => ({ ...row, role: 'user', createdAt: 1700000000000 + index })),
  } }))
  try {
    await page.goto('/#sessions/codex/question-size')
    const detailName = '查看本条提问的 token 估算'
    const open = async (id: string, label: string) => {
      const trigger = page.locator(`#message-${id}`).getByLabel(detailName)
      await expect(trigger).toHaveText(label)
      if (isMobile) await trigger.tap()
      else { await page.locator(`#message-${id}`).hover(); await trigger.hover() }
      return trigger
    }
    const plain = page.locator('#message-text-only')
    await expect(plain.getByText('3 tokens', { exact: true })).toBeVisible()
    await expect(plain.getByLabel(detailName)).toHaveCount(0)
    const details = page.getByRole('table', { name: '本条提问的 token 估算' })
    const file = await open('file-only', '0 tokens')
    await expect(details.getByRole('row')).toHaveCount(1)
    await expect(details.getByRole('cell', { name: '0', exact: true })).toBeVisible()
    await file.press('Escape')
    const image = await open('with-image', '3 tokens')
    const imageRow = details.getByRole('row', { name: /图片 1/ })
    await expect(imageRow).toContainText('尺寸待加载')
    releaseImage()
    await expect(image).toHaveText('5 tokens')
    await expect(imageRow).toContainText('1 × 1 px')
    await expect(imageRow.getByRole('cell', { name: '2', exact: true })).toBeVisible()
    await image.press('Escape')
    await open('broken-image', '0 tokens')
    await expect(details.getByRole('row', { name: /图片 1/ })).toContainText('尺寸不可读')
    await expect(details).toBeInViewport({ ratio: 1 })
  } finally { releaseImage() }
})

test('message usage is readable without a mouse and keeps reported zeroes', async ({ page, isMobile }, info) => {
  const target = { ai: 'codex', id: 'usage-proof' }
  const session = { ...target, name: '消息用量验收', folder: 'legacy-group', parent: null, updatedAt: Date.now(),
    status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  await page.route('**/api/overview', request => request.fulfill({ json: { mode: 'compatibility', sessions: [session],
    folders: [{ id: session.folder, name: '历史', harness: 'codex', writable: false, color: '#6680aa' }] } }))
  await page.route('**/api/exchange-rates', request => request.fulfill({ json: { base: 'USD', rates: { CNY: 7 } } }))
  await page.route('**/api/sessions/codex/usage-proof', request => request.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [], agents: [], nextBefore: null,
    messages: [
      { id: 'known-price', role: 'assistant', text: '带报价的历史用量', createdAt: Date.now(), model: 'claude-sonnet-4-6',
        usage: { input: 150, output: 10, cachedInput: 0, cacheWriteInput: 20, estimatedCost: { usd: 0.0085465, breakdown: [
          { kind: 'input', label: '普通输入', tokens: 130, usd: 0.006 },
          { kind: 'cached_input', label: '缓存命中', tokens: 0, usd: 0 },
          { kind: 'cache_write_input', label: '缓存写入', tokens: 20, usd: 0.002 },
          { kind: 'output', label: '输出', tokens: 10, usd: 0.0005465 },
        ] } } },
      { id: 'known-tokens', role: 'assistant', text: '仅有令牌的用量', createdAt: Date.now(), model: 'Codex',
        usage: { input: 4854000, output: 3594, cachedInput: 4836000 } },
    ],
  } }))
  await page.goto('/#sessions/codex/usage-proof')
  const priced = page.locator('summary').filter({ hasText: '¥0.05983' })
  const details = page.getByRole('table', { name: '本轮费用明细' })
  const cacheRead = details.getByRole('row', { name: /缓存读取（命中）/ })
  // 消息下方的用量/费用控件悬浮或聚焦才显示（对齐一代），先悬浮到这条消息
  await page.locator('#message-known-price').hover()
  await expect(priced).toBeVisible()
  await expect(priced).toHaveCSS('opacity', '1')
  await expect(details).toHaveCount(0)
  if (!isMobile) {
    const adjacent = page.getByText('仅有令牌的用量', { exact: true })
    await expect(adjacent).toBeVisible()
    await expect(page.locator('.reply-markdown-fallback[aria-busy="true"]')).toHaveCount(0)
    const original = await adjacent.evaluate(node => node.getBoundingClientRect().y)
    await priced.hover()
    await expect(cacheRead.getByRole('cell', { name: '0', exact: true })).toBeVisible()
    expect(await adjacent.evaluate(node => node.getBoundingClientRect().y)).toBe(original)
    await priced.press('Escape')
    await expect(details).toHaveCount(0)
  }
  if (isMobile) await priced.tap()
  else await priced.press('Enter')
  await expect(cacheRead.getByRole('cell', { name: '0', exact: true })).toBeVisible()
  await expect(details.getByRole('row', { name: /已估算合计/ })).toContainText('0.05983')
  if (isMobile) await priced.tap()
  else await priced.press('Escape')
  const unpriced = page.locator('.message-usage summary').filter({ hasText: '—' })
  await page.locator('#message-known-tokens').hover()
  await unpriced.click()
  await expect(details).toBeInViewport({ ratio: 1 })
  await expect(details.getByRole('cell', { name: '483.6万', exact: true })).toBeVisible()
  await expect(details.getByRole('row', { name: /已估算合计/ })).toHaveCount(0)
  await unpriced.press('Escape')
  await unpriced.evaluate(anchor => {
    const scroll = anchor.closest<HTMLElement>('.message-scroll')!
    const spacer = () => {
      const element = document.createElement('div')
      element.style.cssText = `height:${scroll.clientHeight}px; flex:none`
      return element
    }
    scroll.prepend(spacer())
    scroll.append(spacer())
    scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().bottom + 44
  })
  await unpriced.press('Enter')
  await expect(details).toBeInViewport({ ratio: 1 })
  await unpriced.evaluate(anchor => {
    const scroll = anchor.closest<HTMLElement>('.message-scroll')!
    scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12
  })
  await expect(details).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('message-usage.png'), animations: 'disabled' })
})

test('composer context follows the current request and survives settlement', async ({ page, isMobile }) => {
  const target = { ai: 'codex', id: 'composer-context' }
  const session = { ...target, name: '上下文圆环验收', folder: 'context-group', parent: null,
    updatedAt: Date.now(), status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const other = { ...session, id: 'no-context', name: '没有最新占用的会话', status: 'idle' }
  const running = { id: 'runtime-request', phase: 'working', text: '正在等待测试回复' }
  const firstActivity = Date.now()
  let turn: (typeof running & { lastActivityAt?: number; contextUsage?: { used: number; size?: number } }) | null = {
    ...running, lastActivityAt: firstActivity, contextUsage: { used: 4000, size: 5000 },
  }
  const reply = { id: 'settled-reply', role: 'assistant', text: '本轮测试回复', createdAt: Date.now(),
    usage: { context: { used: 4900, size: 5000 } } }
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session, other],
    folders: [{ id: session.folder, name: '上下文测试', harness: 'codex', writable: true, color: '#6680aa' }] } }))
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream',
    body: `retry: 400\ndata: ${JSON.stringify({ type: 'activity', target })}\n\n` }))
  await page.route('**/api/sessions/codex/' + session.id, route => route.fulfill({ json: {
    session, messages: turn ? [] : [reply], turn, queue: [], memos: [], excerpts: [], agents: [],
  } }))
  await page.route('**/api/sessions/codex/' + other.id, route => route.fulfill({ json: {
    session: other, messages: [reply, { ...reply, id: 'most-recent', usage: undefined }],
    turn: null, queue: [], memos: [], excerpts: [], agents: [],
  } }))
  await page.goto('/#sessions/codex/' + session.id)
  const meter = page.locator('.composer-runtime .message-usage')
  const trigger = meter.locator('summary')
  const report = meter.locator('.context-meter-reading')
  const ring = meter.locator('.context-meter')
  const transcript = page.locator('.message-scroll')
  const activity = transcript.locator('.working time')
  await expect(activity).toHaveAttribute('datetime', new Date(firstActivity).toISOString())
  await expect(trigger).toHaveAttribute('aria-label', '上下文窗口 4000/5000 （80%）')
  await expect(transcript.locator('.context-meter')).toHaveCount(0)
  if (!isMobile) {
    await page.getByRole('button', { name: '会话上下文', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '会话上下文' }).getByText('上下文窗口')).toHaveCount(0)
  }
  await expect(ring).toHaveAttribute('data-level', 'tight')
  await expect(ring.locator('.context-used')).toHaveAttribute('stroke-dasharray', '80 100')
  if (isMobile) await trigger.tap()
  else await trigger.hover()
  await expect(report).toContainText('4000/5000 （80%）')
  await expect(report).toBeInViewport({ ratio: 1 })
  expect(await report.evaluate(node => {
    const bounds = node.closest('.dock-content')!.getBoundingClientRect()
    const popup = node.parentElement!.getBoundingClientRect()
    return popup.left >= bounds.left && popup.right <= bounds.right
  })).toBe(true)
  if (isMobile) await trigger.tap()
  else await trigger.press('Escape')
  await expect(report).toHaveCount(0)
  if (isMobile) await trigger.tap()
  else await trigger.press('Enter')
  await expect(report).toBeVisible()
  const laterActivity = firstActivity + 2000
  turn = { ...running, lastActivityAt: laterActivity, contextUsage: { used: 4250 } }
  await expect(report).toContainText('4250/未知')
  await expect(activity).toHaveAttribute('datetime', new Date(laterActivity).toISOString())
  await expect(ring.locator('.context-used')).toHaveCount(0)
  turn = { ...running }
  await expect(meter).toHaveCount(0)
  turn = null
  await expect(trigger).toHaveAttribute('aria-label', '上下文窗口 4900/5000 （98%）')
  await expect(ring).toHaveAttribute('data-level', 'full')
  await expect(transcript.locator('.message-usage')).toHaveCount(0)
  await page.reload()
  await expect(trigger).toHaveAttribute('aria-label', '上下文窗口 4900/5000 （98%）')
  await page.evaluate(hash => { location.hash = hash }, '#sessions/codex/' + other.id)
  await expect(page.getByRole('heading', { name: other.name })).toBeVisible()
  await expect(meter).toHaveCount(0)
})

test('opening a later archived session preserves pagination and its sidebar entry', async ({ page, isMobile }) => {
  const folder = { id: 'history', name: '旧版归档', harness: 'codex', writable: false, color: '#6e8099' }
  const archived = (id: string, name: string) => ({ id, ai: 'codex', folder: folder.id, name,
    parent: null, updatedAt: Date.now(), status: 'idle', archived: true, memoCount: 0, queueCount: 0 })
  const first = archived('first', '较近归档')
  const older = archived('older', '第二页归档')
  await page.route('**/api/overview', request => request.fulfill({ json: {
    mode: 'compatibility', folders: [folder], sessions: [first], nextArchiveOffset: 60,
  } }))
  await page.route('**/api/archive?offset=0&ai=codex', request => request.fulfill({ json: { sessions: [first], nextOffset: 60 } }))
  await page.route('**/api/archive?offset=60&ai=codex', request => request.fulfill({ json: { sessions: [older], nextOffset: null } }))
  await page.route('**/api/sessions/codex/older', request => request.fulfill({ json: {
    session: older, queue: [], memos: [], excerpts: [], agents: [], nextBefore: null,
    messages: [{ id: 'archive-proof', role: 'assistant', text: '更早的回复仍可读取', createdAt: Date.now() }],
  } }))
  await page.goto('/#sessions/codex/older')
  await expect(page.getByRole('heading', { name: older.name })).toBeVisible()
  await expect(page.getByText('更早的回复仍可读取')).toBeVisible()
  if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await expect(page.getByRole('link', { name: older.name })).toBeVisible()
  const more = page.getByRole('button', { name: '继续加载 Codex 归档' })
  await more.click()
  await expect(page.getByRole('link', { name: older.name })).toHaveCount(1)
  await expect(more).toHaveCount(0)
})

test('mobile plus opens the photo picker directly and sends both after reconnect', async ({ page, context, isMobile }, info) => {
  test.skip(!isMobile, '手机附件入口')
  await page.goto(route)
  const plus = page.getByRole('button', { name: '添加图片', exact: true })
  await expect(plus).toBeVisible()
  // 点加号直接进相册；系统选择器本身还能浏览文件，不再先弹三项菜单。
  await expect(page.locator('.attachment-picker')).toHaveCount(0)
  await expect(page.locator('summary[aria-label="添加附件"]')).toHaveCount(0)

  await context.setOffline(true)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAABACAIAAABeLyRFAAAAr0lEQVR4nO3QsQnCUAAA0azjSC6Y0jncwAUsLQNpUriAhaAk4f6DG+B40+3+0g5Nhx8MEmjQrUCDbgUadCvQoFt9C72smz4GGnQr0KBbgQbdCnQR+nKdDww0aNCgQYMGPQ70yIEG3Qo06FagQbcCDboV6CL047n2Ag26FWjQrUCDbgUadCvQoFuBBt3qjNAjBxp0K9CgW4EG3erP0Pox0KBbgQbdCjToVqBBtwK9U28zzW4xPO9RdAAAAABJRU5ErkJggg==', 'base64')
  const photo = page.waitForEvent('filechooser')
  await plus.tap()
  const picked = await photo
  expect(await picked.element().getAttribute('accept')).toBe('image/*')
  await picked.setFiles({ name: 'mobile-photo.png', mimeType: 'image/png', buffer: png })
  await page.screenshot({ path: info.outputPath('phone-attachment-draft.png'), animations: 'disabled' })
  const file = page.waitForEvent('filechooser')
  await plus.tap()
  const browsed = await file
  expect(await browsed.element().getAttribute('accept')).toBe('image/*')
  const text = Buffer.from('Offline snapshot attachment')
  await browsed.setFiles({ name: 'mobile-proof.txt', mimeType: 'text/plain', buffer: text })
  await page.getByRole('button', { name: '发送', exact: true }).tap()
  await expect(page.getByText('待发送', { exact: true })).toBeVisible()
  await page.close()
  await context.setOffline(false)
  const restored = await context.newPage()
  await restored.goto(route)

  const image = restored.getByRole('img', { name: 'mobile-photo.png' })
  await expect(image).toHaveCount(1)
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const download = restored.getByRole('link', { name: 'mobile-proof.txt' })
  await expect(download).toHaveCount(1)
  expect(await (await context.request.get((await download.getAttribute('href'))!)).body()).toEqual(text)
  await expect(restored.getByText('待发送', { exact: true })).toHaveCount(0)
  await restored.screenshot({ path: info.outputPath('phone-delivered-attachments.png'), animations: 'disabled' })
})

test('unsupported native file can be removed while the original draft stays editable', async ({ page, isMobile }, info) => {
  await page.route('**/api/overview', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), mode: 'native' } })
  })
  const submissions: string[] = []
  await page.route('**/api/submissions', route => { submissions.push(route.request().url()); return route.abort() })
  await page.goto(route)
  const input = page.getByRole('textbox', { name: '消息' })
  await input.fill('保留原稿')
  await page.locator('input[aria-label=文件]').setInputFiles({
    name: 'unsupported.zip', mimeType: 'application/zip', buffer: Buffer.from([0x50, 0x4b, 3, 4, 0]),
  })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('格式暂不支持')
  await expect(input).toHaveValue('保留原稿')
  await expect(page.getByText('待发送', { exact: true })).toHaveCount(0)
  expect(submissions).toHaveLength(0)
  if (isMobile) await page.screenshot({ path: info.outputPath('phone-unsupported-attachment.png'), animations: 'disabled' })
  await page.getByRole('button', { name: '移除 unsupported.zip' }).click()
  await expect(input).toHaveValue('保留原稿')
})

test('the DSH composer sends an opaque file and keeps its download bytes', async ({ page, isMobile }) => {
  const name = isMobile ? 'DSH 手机附件' : 'DSH 桌面附件'
  const created = await page.request.post('/api/folders', { data: { name, harness: 'dsh' } })
  expect(created.ok()).toBeTruthy()
  const response = await page.request.get('/api/overview')
  expect(response.ok()).toBeTruthy()
  const overview = { ...(await response.json()), mode: 'native' }
  await page.route('**/api/overview', route => route.fulfill({ json: overview }), { times: 1 })
  await page.goto(route)
  if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await page.getByRole('button', { name: `新建 ${name} 会话` }).click()
  await page.getByRole('textbox', { name: '消息' }).fill('请查看附件')
  const bytes = Buffer.from([0, 1, 255, 42])
  await page.locator('input[aria-label=文件]').setInputFiles({ name: 'opaque.bin', mimeType: 'application/octet-stream', buffer: bytes })
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const attachment = page.getByRole('link', { name: 'opaque.bin' })
  await expect(attachment).toBeVisible()
  const file = await page.request.get((await attachment.getAttribute('href'))!)
  expect(file.ok()).toBeTruthy()
  expect(await file.body()).toEqual(bytes)
})

test('legacy attachment downloads from its message without revealing a local path', async ({ page }) => {
  const ref = { ai: 'codex', id: 'file-history' }
  const folder = { id: 'legacy-group', name: '历史', harness: 'codex', writable: false, color: '#6680aa' }
  const session = { ...ref, name: '历史附件', folder: folder.id, parent: null, updatedAt: Date.now(),
    status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const url = '/api/sessions/codex/file-history/files/7/0'
  const filename = '会议纪要.csv'
  await page.route('**/api/overview', request => request.fulfill({ json: { mode: 'compatibility', folders: [folder], sessions: [session] } }))
  await page.route('**/api/sessions/codex/file-history', request => request.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [], agents: [], nextBefore: null,
    messages: [{ id: 'history-file', role: 'user', text: '会议纪要附在这里', createdAt: Date.now(),
      legacyFiles: [{ name: filename, url }] }],
  } }))
  await page.route('**' + url, request => request.fulfill({ contentType: 'application/octet-stream',
    headers: { 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(filename) }, body: 'name,topic\n' }))
  await page.goto('/#sessions/codex/file-history')
  await expect(page.getByText('会议纪要附在这里')).toBeVisible()
  const received = page.waitForEvent('download')
  const link = page.getByRole('link', { name: filename })
  await expect(link).toHaveAttribute('href', url)
  await link.click()
  expect((await received).suggestedFilename()).toBe(filename)
})
