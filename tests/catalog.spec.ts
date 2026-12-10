import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'
import { chooseComposerOption } from './composer-select.ts'
import { chooseSidebarCategory, openContext, openFolderSettings, openSidebarMenu, openSidebarSettings } from './context-menu.ts'
import type { Session } from '../src/domain.ts'

test('the group timeline shares a scale and applies saved lifecycle and output settings', async ({ page, isMobile }, info) => {
  const now = Date.now()
  const hour = 3_600_000
  const folder = { id: 'timeline', name: '时间轴分组', harness: 'codex', color: '#3479bf', writable: false }
  const first = { ai: 'codex', id: 'timeline-old', name: '较早的会话', folder: folder.id, status: 'idle', updatedAt: now - 8 * hour,
    archived: false, parent: null, memoCount: 0, queueCount: 0 } as const
  const running = { ...first, id: 'timeline-running', name: '仍在运行的会话', updatedAt: now, status: 'busy', sidebarState: { outputRate: 40 } }
  const current = { ...first, id: 'timeline-current', name: '刚运行的会话', updatedAt: now }
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', folders: [folder], sessions: [first, running, current] } }))
  const kinds: string[] = []
  await page.route('**/api/sidebar-activity?kind=*', route => {
    const kind = new URL(route.request().url()).searchParams.get('kind')!
    kinds.push(kind)
    return route.fulfill({ json: {
      'codex/timeline-old': [[now - 9 * hour, now - 8 * hour]],
      'codex/timeline-running': [[now - 2 * hour, now - 1.5 * hour]],
      'codex/timeline-current': kind === 'turn' ? [[now - 2 * hour, now - hour]] : [[now - 2 * hour, now - 1.95 * hour], [now - 1.2 * hour, now - 1.1 * hour]],
    } })
  })
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const group = sidebar.getByRole('region', { name: folder.name })
  const segments = (name: string) => group.getByRole('link', { name }).locator('.session-timeline i')
  const busy = group.getByRole('img', { name: '运行中', exact: true })
  await expect(segments(first.name)).toHaveCount(1)
  await expect(segments(current.name)).toHaveCount(1)
  const left = (name: string) => segments(name).first().evaluate(element => (element as HTMLElement).style.left)
  expect(await left(running.name)).toBe(await left(current.name))
  await expect(busy).toHaveCSS('animation-duration', '0.5s')

  const settings = await openSidebarSettings(page, isMobile, sidebar)
  // 一代 HelpMark：悬停问号才显示说明，移开即收起。
  await settings.getByRole('region', { name: '统计' }).getByRole('button', { name: '说明' }).hover()
  await expect(settings.getByRole('tooltip').getByText(/回复从提问计算到本轮结束/)).toBeVisible()
  await settings.getByRole('heading', { name: '会话栏设置' }).hover()
  await expect(settings.getByRole('tooltip')).toHaveCount(0)
  await settings.getByRole('radio', { name: '6 小时' }).check()
  await settings.getByRole('radio', { name: '模型输出' }).check()
  const spin = settings.getByRole('spinbutton', { name: '转速（token/圈）' })
  await spin.fill('65')
  await spin.press('Enter')
  await settings.screenshot({ path: info.outputPath('sidebar-activity-settings.png') })
  // 点对话框外围背景直接关闭，不再依赖底部“完成”按钮。
  await page.mouse.click(2, 2)
  await expect(settings).toBeHidden()
  // 关闭按钮同样可用。
  await openSidebarSettings(page, isMobile, sidebar)
  await expect(settings).toBeVisible()
  await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
  await expect(settings).toBeHidden()
  await expect(segments(first.name)).toHaveCount(0)
  await expect(segments(current.name)).toHaveCount(2)
  expect(await left(running.name)).toBe(await left(current.name))
  await expect(busy).toHaveCSS('animation-duration', '1.63s')
  expect(kinds).toEqual(expect.arrayContaining(['turn', 'model']))

  await page.reload()
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await expect(segments(first.name)).toHaveCount(0)
  await expect(segments(current.name)).toHaveCount(2)
  await expect(busy).toHaveCSS('animation-duration', '1.63s')
})

test('the sidebar menu can limit every group to sessions updated today', async ({ page, isMobile }) => {
  const now = Date.now()
  const hour = 3_600_000
  const folder = { id: 'today', name: '当天验收', harness: 'codex', color: '#3479bf', writable: true }
  const base = { ai: 'codex', folder: folder.id, status: 'idle', archived: false, parent: null, memoCount: 0, queueCount: 0 }
  const first = { ...base, id: 'today-one', name: '今天更新的会话', updatedAt: now }
  // 两条都用当前时间，避免跨越本地午夜时把「当天」写成昨天。
  const second = { ...base, id: 'today-two', name: '今天刚开的会话', updatedAt: now }
  const older = { ...base, id: 'older-one', name: '昨天更新的会话', updatedAt: now - 26 * hour }
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', folders: [folder], sessions: [first, second, older] } }))
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const group = sidebar.getByRole('region', { name: folder.name })
  const count = group.locator('.group-toggle small')
  const olderRow = group.getByRole('link', { name: /昨天更新的会话/ })
  await expect(count).toHaveText('3')
  await expect(olderRow).toBeVisible()

  const menu = page.getByRole('menu', { name: '会话侧栏菜单' })
  const openMenu = () => openContext(page, page.locator('.group-scroll'), menu, isMobile, { x: 2, y: 4 })
  await openMenu()
  const toggle = menu.getByRole('menuitemcheckbox', { name: '仅看当天会话' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(count).toHaveText('2/3')
  await expect(olderRow).toHaveCount(0)
  await expect(group.getByRole('link', { name: /今天更新的会话/ })).toBeVisible()

  // 偏好落盘：刷新后仍按当天过滤，菜单里勾选状态一致。
  await page.reload()
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await expect(count).toHaveText('2/3')
  await expect(olderRow).toHaveCount(0)
  await openMenu()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await toggle.click()
  await expect(count).toHaveText('3')
  await expect(olderRow).toBeVisible()
})

test('a prefetched reply stays unread until its conversation is visible', async ({ page, isMobile }, info) => {
  await page.goto('/')
  await expect(page.getByText('在线', { exact: true })).toBeVisible()
  const session = { ai: 'codex', id: `read-proof-${info.project.name}` } as const
  const api = createClient(new URL('/api', page.url()).href)
  const name = `未读验收-${info.project.name}`
  const folder = await api.createFolder(`${name}分组`, 'codex')
  try {
    await api.send({ id: session.id, target: { draft: { ...session, folder: folder.id, parent: null } }, text: name, files: [] })
    const unread = async () => (await api.conversation(session)).session.unreadReplyId
    await expect.poll(unread).toBeTruthy()
    const list = page.getByRole('complementary', { name: '会话列表' })
    if (isMobile && !(await list.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(list.getByRole('link', { name }).getByRole('img', { name: '有未读回复' })).toBeVisible()

    // CodeYun keeps the session iframe mounted when the user switches to another tool.
    await page.route('**/read-proof-host', route => route.fulfill({ contentType: 'text/html', body:
      `<iframe title="灵网" style="display:none;width:100%;height:640px" src="/#sessions/codex/${session.id}"></iframe>` }))
    await page.goto('/read-proof-host')
    const conversation = page.frameLocator('iframe').locator('.conversation')
    await expect(conversation.getByRole('heading', { name, exact: true, includeHidden: true })).toBeAttached()
    const iframeHidden = await conversation.evaluate(element => new Promise<boolean>(resolve => {
      const visibility = new IntersectionObserver(([entry]) => {
        visibility.disconnect()
        resolve(!entry.isIntersecting)
      })
      visibility.observe(element)
    }))
    expect(iframeHidden).toBe(true)
    expect(await unread()).toBeTruthy()

    await page.locator('iframe').evaluate(element => { element.style.display = 'block' })
    await expect(conversation).toBeVisible()
    await expect.poll(unread).toBeUndefined()
  } finally { await api.removeFolder(folder.id) }
})

test('a terminal reply clears its blue dot after the matching transcript is shown', async ({ page, isMobile }) => {
  const session: Session = { ai: 'claude-code', id: 'local-iterm-read-proof', name: '终端未读验收', parent: null,
    folder: 'local-claude-terminals', liveTerminal: 'iterm2', terminalState: 'idle', status: 'idle',
    archived: false, updatedAt: Date.now(), memoCount: 0, queueCount: 0 }
  const reply = 'terminal-1:visible-reply.0'
  let unread = true
  const view = () => unread ? { ...session, unreadReplyId: reply, sidebarState: { unseen: true } } : session
  const acknowledgements: unknown[] = []
  const path = `**/api/sessions/${session.ai}/${session.id}`
  await page.route('**/api/events', route => route.abort())
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [view()], harnesses: [session.ai],
    folders: [{ id: session.folder, name: 'iTerm2', source: 'terminal', color: '#678', harness: session.ai, writable: false }] } }))
  await page.route(path, route => route.fulfill({ json: { session: view(), queue: [], turn: null, memos: [], excerpts: [], nextBefore: null,
    messages: [{ id: reply, role: 'assistant', text: '终端原始答复', createdAt: session.updatedAt }] } }))
  await page.route(path + '/read', route => {
    acknowledgements.push(route.request().postDataJSON())
    unread = false
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/')
  const list = page.getByRole('complementary', { name: '会话列表' })
  const openSidebar = async () => {
    if (isMobile) {
      const toggle = page.getByRole('button', { name: '会话列表', exact: true })
      await expect(toggle).toBeVisible()
      if (!(await list.isVisible())) await toggle.click()
    }
    await expect(list).toBeVisible()
  }
  await openSidebar()
  await list.getByRole('button', { name: 'iTerm2', exact: true }).click()
  const row = list.getByRole('link', { name: /^终端未读验收/ })
  await expect(row.getByRole('img', { name: '有未读回复' })).toBeVisible()
  expect(acknowledgements).toEqual([])
  await row.click()
  await expect(page.getByText('终端原始答复')).toBeVisible()
  await expect.poll(() => acknowledgements).toEqual([{ message: reply }])
  await openSidebar()
  await expect(row.getByRole('img', { name: '有未读回复' })).toHaveCount(0)
})

test('folder changes appear in another browser tab and removed groups retain their archive', async ({ page, context, isMobile }, info) => {
  await page.goto('/')
  const other = await context.newPage()
  await other.goto('/')
  await expect(other.getByText('在线', { exact: true })).toBeVisible()
  const name = `组织验收-${info.project.name}`
  const sidebarMenu = await openSidebarMenu(page, isMobile)
  await sidebarMenu.getByRole('menuitem', { name: '新建分组' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '分组名称' }).fill(name)
  await page.screenshot({ path: info.outputPath('folder-editor.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: '创建', exact: true }).click()
  const otherList = other.getByRole('complementary', { name: '会话列表' })
  await expect(otherList.getByRole('region', { name, exact: true })).toBeVisible()
  await openFolderSettings(page, page.getByRole('region', { name, exact: true }), isMobile)
  const renamed = `${name}-改名`
  await dialog.getByRole('textbox', { name: '分组名称' }).fill(renamed)
  await dialog.getByRole('combobox', { name: '会话排序' }).selectOption('updated-desc')
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(otherList.getByRole('region', { name: renamed, exact: true })).toBeVisible()

  const api = createClient(new URL('/api', page.url()).href)
  const folder = (await api.overview()).folders.find(group => group.name === renamed)!
  expect(folder.sort).toBe('updated-desc')
  const session = { ai: 'codex', id: `folder-proof-${info.project.name}` } as const
  const source = isMobile ? await api.createFolder(`${name}-移动来源`, 'codex') : undefined
  await api.send({ id: session.id, target: { draft: { ...session, folder: source?.id ?? folder.id, parent: null } }, text: '组织归档验证', files: [] })
  await expect(otherList.getByRole('link', { name: /组织归档验证/ })).toBeVisible()
  if (source) {
    await page.getByRole('link', { name: /组织归档验证/ }).click()
    await page.getByRole('button', { name: '会话操作' }).click()
    await page.getByRole('menuitem', { name: '调整会话位置' }).click()
    await dialog.getByRole('combobox', { name: '目标分组' }).selectOption(folder.id)
    await dialog.getByRole('button', { name: '移动', exact: true }).click()
    await expect(otherList.getByRole('region', { name: renamed, exact: true }).getByRole('link', { name: /组织归档验证/ })).toBeVisible()
    await api.removeFolder(source.id)
    await page.getByRole('button', { name: '会话列表', exact: true }).click()
  }
  if (isMobile) {
    await openFolderSettings(page, page.getByRole('region', { name: renamed, exact: true }), isMobile)
    await dialog.getByRole('button', { name: '删除分组', exact: true }).click()
  } else {
    const toggle = page.getByRole('button', { name: `${renamed} 折叠` })
    await toggle.press('Delete')
    await expect(dialog.getByText(/删除“.+”并将组内 \d+ 个会话移入归档？历史保留，可在归档中找到。/)).toBeVisible()
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(otherList.getByRole('link', { name: /组织归档验证/ })).toBeVisible()
    await toggle.press('Delete')
  }
  await dialog.getByRole('button', { name: '删除并归档' }).click()
  await expect(otherList.getByRole('button', { name: '分组', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(otherList.getByRole('region', { name: renamed, exact: true })).toHaveCount(0)
  await chooseSidebarCategory(other, '归档')
  await otherList.getByRole('searchbox', { name: '搜索归档' }).fill(session.id.toUpperCase())
  await otherList.getByRole('button', { name: 'Claude Code', exact: true }).click()
  await expect(otherList.getByRole('region', { name: 'Claude Code 归档' }).getByText('暂无匹配的归档会话')).toBeVisible()
  await otherList.getByRole('button', { name: 'Codex', exact: true }).click()
  await otherList.getByRole('region', { name: 'Codex 归档', exact: true }).getByRole('link', { name: /组织归档验证/ }).click()
  if (isMobile) await expect(otherList).not.toBeInViewport()
  await expect(other.getByRole('heading', { name: '组织归档验证', exact: true })).toBeVisible()
  await expect(other.getByRole('textbox', { name: '消息' })).toHaveCount(0)
})

test('a question sent from the archive continues the same archived conversation', async ({ page }, info) => {
  const session = { ai: 'codex', id: `reopen-proof-${info.project.name}` } as const
  const hash = `#sessions/codex/${session.id}`
  await page.goto('/' + hash)
  const api = createClient(new URL('/api', page.url()).href)
  await api.send({ id: session.id, target: { draft: { ...session, folder: 'default', parent: null } }, text: '第一轮保留在原会话', files: [] })
  await expect.poll(async () => (await api.conversation(session)).messages.length).toBe(2)
  await api.archive(session)
  await page.reload()
  await expect(page.getByRole('heading', { name: '第一轮保留在原会话', exact: true })).toBeVisible()
  const composer = page.getByRole('textbox', { name: '消息' })
  await expect(composer).toBeEditable()
  await composer.fill('从归档续问')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(async () => {
    const view = await api.conversation(session)
    return { folder: view.session.folder, archived: !!view.session.archived,
      questions: view.messages.filter(message => message.role === 'user').map(message => message.text) }
  }).toEqual({ folder: 'default', archived: true, questions: ['第一轮保留在原会话', '从归档续问'] })
  expect(new URL(page.url()).hash).toBe(hash)
})

test('desktop drag moves a branch and reorders groups without exporting a browser link', async ({ page, isMobile }, info) => {
  test.skip(isMobile, '桌面原生拖动')
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const source = await api.createFolder('拖动来源', 'codex')
  const destination = await api.createFolder('拖动目标', 'claude-code')
  const root = { ai: 'codex', id: 'desktop-drag-root' } as const
  const child = { ai: 'codex', id: 'desktop-drag-child' } as const
  try {
    await api.send({ id: root.id, target: { draft: { ...root, folder: source.id, parent: null } }, text: '拖动根会话', files: [] })
    await api.send({ id: child.id, target: { draft: { ...child, folder: source.id, parent: root } }, text: '随分支移动', files: [] })
    const sourceGroup = page.getByRole('region', { name: source.name, exact: true })
    const targetGroup = page.getByRole('region', { name: destination.name, exact: true })
    const row = sourceGroup.locator('.session-row').filter({ hasText: '拖动根会话' })
    await expect(row).toBeVisible()
    await page.evaluate(() => document.addEventListener('dragstart', event => {
      document.documentElement.dataset.dragTypes = event.dataTransfer?.types.join(',')
    }, { once: true }))
    await row.dragTo(targetGroup.locator('.group-head'))
    await expect(targetGroup.getByRole('link', { name: /随分支移动/ })).toBeVisible()
    await expect(sourceGroup.getByRole('link', { name: /拖动根会话/ })).toHaveCount(0)
    expect(await page.locator('html').getAttribute('data-drag-types')).toBe('application/x-lingnet-catalog')
    const moved = await api.conversation(child)
    expect(moved.session.parent).toEqual(root)
    expect(moved.session.folder).toBe(destination.id)
    await targetGroup.locator('.group-head').dragTo(sourceGroup.locator('.group-head'), { targetPosition: { x: 30, y: 5 } })
    await expect.poll(async () => (await api.overview()).folders.filter(group => [source.id, destination.id].includes(group.id)).map(group => group.id))
      .toEqual([destination.id, source.id])
    await targetGroup.getByRole('link', { name: /拖动根会话/ }).click()
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${root.id}$`))
    await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
    await page.screenshot({ path: info.outputPath('catalog-drag.png'), animations: 'disabled' })
  } finally {
    await api.removeFolder(source.id)
    await api.removeFolder(destination.id)
  }
})

test('dragging dims the source and draws a high-contrast insertion line', async ({ page, isMobile }, info) => {
  test.skip(isMobile, '桌面原生拖动')
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder('拖拽落点验收', 'codex')
  const first = { ai: 'codex', id: 'drag-visual-first' } as const
  const second = { ai: 'codex', id: 'drag-visual-second' } as const
  try {
    await api.send({ id: first.id, target: { draft: { ...first, folder: folder.id, parent: null } }, text: '落点第一行', files: [] })
    await api.send({ id: second.id, target: { draft: { ...second, folder: folder.id, parent: null } }, text: '落点第二行', files: [] })
    const group = page.getByRole('region', { name: folder.name, exact: true })
    const source = group.locator('.session-row').filter({ hasText: '落点第一行' })
    const target = group.locator('.session-row').filter({ hasText: '落点第二行' })
    await expect(target).toBeVisible()
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.session-row')]
      const from = rows.find(row => row.textContent?.includes('落点第一行'))!
      const over = rows.find(row => row.textContent?.includes('落点第二行'))!
      const transfer = new DataTransfer()
      ;(window as unknown as { catalogDragTransfer?: DataTransfer }).catalogDragTransfer = transfer
      from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      const box = over.getBoundingClientRect()
      over.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer,
        clientY: box.top + 1, clientX: box.left + 40 }))
    })
    await expect(source).toHaveAttribute('data-catalog-dragging', 'true')
    await expect(target).toHaveAttribute('data-drop', 'before')
    const line = await target.evaluate(node => {
      const style = getComputedStyle(node, '::before')
      return { height: style.height, background: style.backgroundImage }
    })
    expect(line.height).toBe('3px')
    expect(line.background).toContain('rgb(22, 104, 227)')
    await page.screenshot({ path: info.outputPath('catalog-drag-indicator.png'), animations: 'disabled' })
    // 行中间是“放到该会话里面”：用实线描边加淡底区分于插入线，不靠猜。
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.session-row')]
      const over = rows.find(row => row.textContent?.includes('落点第二行'))!
      const box = over.getBoundingClientRect()
      over.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true,
        dataTransfer: (window as unknown as { catalogDragTransfer: DataTransfer }).catalogDragTransfer,
        clientY: box.top + box.height / 2, clientX: box.left + 40 }))
    })
    await expect(target).toHaveAttribute('data-drop', 'inside')
    const inside = await target.evaluate(node => {
      const style = getComputedStyle(node)
      return { outline: style.outlineStyle, width: style.outlineWidth, background: style.backgroundColor }
    })
    expect(inside).toMatchObject({ outline: 'solid', width: '2px' })
    expect(inside.background).not.toBe('rgba(0, 0, 0, 0)')
    await page.screenshot({ path: info.outputPath('catalog-drag-inside.png'), animations: 'disabled' })
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.session-row')]
      const from = rows.find(row => row.textContent?.includes('落点第一行'))!
      from.dispatchEvent(new DragEvent('dragend', { bubbles: true,
        dataTransfer: (window as unknown as { catalogDragTransfer: DataTransfer }).catalogDragTransfer }))
    })
    await expect(target).not.toHaveAttribute('data-drop')
    await expect(source).not.toHaveAttribute('data-catalog-dragging')
  } finally {
    await api.removeFolder(folder.id)
  }
})

test('a rejected drag shows a floating note that clears itself', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面原生拖动')
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const source = await api.createFolder('移组提示来源', 'codex')
  const destination = await api.createFolder('移组提示目标', 'codex')
  const target = { ai: 'codex', id: 'drag-feedback' } as const
  try {
    await api.send({ id: target.id, target: { draft: { ...target, folder: source.id, parent: null } }, text: '移组提示会话', files: [] })
    await page.route('**/api/sessions/codex/drag-feedback/placement', route =>
      route.fulfill({ status: 409, json: { detail: '目标会话位置已变化，请刷新后重试' } }))
    await page.getByRole('region', { name: source.name, exact: true }).locator('.session-row').filter({ hasText: '移组提示会话' })
      .dragTo(page.getByRole('region', { name: destination.name, exact: true }).locator('.group-head'))
    const feedback = page.locator('.action-feedback')
    await expect(feedback).toContainText('目标会话位置已变化')
    await expect(page.locator('.error.toast')).toHaveCount(0)
    // 悬浮提示自行消失，不需要用户手动关闭。
    await expect(feedback).toHaveCount(0, { timeout: 6000 })
  } finally {
    await api.removeFolder(source.id)
    await api.removeFolder(destination.id)
  }
})

test('a rejected action toast clears itself without manual close', async ({ page, isMobile }) => {
  test.skip(isMobile, '桌面键盘重命名')
  await page.goto('/#sessions/codex/workbench')
  const group = page.getByRole('region', { name: 'CodeYun 研发', exact: true })
  await group.locator('.group-toggle').press('F2')
  await page.route('**/api/folders/*', route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 409, json: { detail: '分组已变化，请刷新后重试' } }) : route.continue())
  const name = page.getByRole('textbox', { name: '分组名称' })
  await name.fill('自动消失提示验证')
  await name.press('Enter')
  const toast = page.locator('.error.toast')
  await expect(toast).toContainText('分组已变化，请刷新后重试')
  // 警告浮层展示几秒后自行收起，不需要用户先点关闭。
  await expect(toast).toHaveCount(0, { timeout: 8000 })
})

test('hiding and collapsing groups persists locally without changing the current session', async ({ page, isMobile }) => {
  await page.goto('/#sessions/codex/workbench')
  const group = page.getByRole('region', { name: 'CodeYun 研发', exact: true })
  const showList = async () => {
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: '灵网工作台', exact: true })).toBeVisible()
  await showList()
  const toggle = group.locator('.group-toggle')
  await expect(toggle).toHaveAccessibleDescription('可管理')
  await group.locator('.group-name').click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(group.getByRole('link', { name: /灵网工作台/ })).not.toBeVisible()
  await page.reload()
  await showList()
  await expect(group.getByRole('button', { name: 'CodeYun 研发 展开' })).toBeVisible()
  const menu = page.getByRole('menu', { name: '分组菜单' })
  if (isMobile) {
    await openContext(page, toggle, menu, true)
  } else {
    await toggle.press('Shift+F10')
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitem', { name: '设置', exact: true }).press('Escape')
    await expect(toggle).toBeFocused()
    await group.locator('.group-name').click({ button: 'right' })
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await menu.getByRole('menuitem', { name: '隐藏分组' }).click()
  const picker = page.getByRole('dialog', { name: '显示分组' })
  await expect(group).toHaveCount(0)
  await expect(page).toHaveURL(/#sessions\/codex\/workbench$/)
  const api = createClient(new URL('/api', page.url()).href)
  expect((await api.overview()).sessions.some(item => item.id === 'workbench')).toBe(true)
  await page.reload()
  await showList()
  await expect(group).toHaveCount(0)
  await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: /^显示分组/ }).click()
  await expect(picker.getByRole('checkbox', { name: 'CodeYun 研发' })).not.toBeChecked()
  await picker.getByRole('checkbox', { name: 'CodeYun 研发' }).check()
  await picker.getByRole('button', { name: '完成' }).click()
  await openContext(page, toggle, menu, isMobile)
  await menu.getByRole('menuitem', { name: '隐藏分组' }).click()
  // 空白处菜单只保留分组配置与当天过滤，不直接列出隐藏分组。
  const background = page.getByRole('menu', { name: '会话侧栏菜单' })
  await openContext(page, page.locator('.group-scroll'), background, isMobile, { x: 2, y: 4 })
  await expect(background.getByRole('menuitemcheckbox')).toHaveCount(1)
  await expect(background).not.toContainText('隐藏分组')
  await background.getByRole('menuitemcheckbox').press('Escape')
  await expect(background).toHaveCount(0)
  await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: /^显示分组/ }).click()
  await picker.getByRole('checkbox', { name: 'CodeYun 研发' }).check()
  await picker.getByRole('button', { name: '完成' }).click()
  await expect(group).toBeVisible()
  await toggle.press('Space')
  await expect(group.getByRole('link', { name: /灵网工作台/ })).toBeVisible()
  await openFolderSettings(page, group, isMobile)
  await page.getByRole('dialog', { name: '分组设置' }).getByRole('button', { name: '隐藏分组', exact: true }).click()
  await expect(group).toHaveCount(0)
  await (await openSidebarMenu(page, isMobile)).getByRole('menuitem', { name: /^显示分组/ }).click()
  await picker.getByRole('checkbox', { name: 'CodeYun 研发' }).check()
  await picker.getByRole('button', { name: '完成' }).click()
  await expect(group).toBeVisible()
})

test('folder quick settings and draft removal preserve counts and the rest of the session tree', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`菜单验收-${info.project.name}-${info.repeatEachIndex}`, 'codex')
  const session = { ai: 'codex', id: `menu-root-${info.project.name}-${info.repeatEachIndex}` } as const
  const child = { ai: 'codex', id: `menu-child-${info.project.name}-${info.repeatEachIndex}` } as const
  try {
    await api.send({ id: session.id, target: { draft: { ...session, folder: folder.id, parent: null } }, text: '菜单测试根会话', files: [] })
    await api.send({ id: child.id, target: { draft: { ...child, folder: folder.id, parent: session } }, text: '折叠计数子会话', files: [] })
    const group = page.getByRole('region', { name: folder.name, exact: true })
    const toggle = group.locator('.group-toggle')
    await expect(group.getByRole('link', { name: /折叠计数子会话/ })).toBeVisible()
    await expect(toggle.locator('small')).toHaveText('2')
    await group.getByRole('button', { name: '折叠子会话' }).click()
    await expect(group.getByRole('link', { name: /折叠计数子会话/ })).toHaveCount(0)
    await expect(toggle.locator('small')).toHaveText('2')

    const saved = async () => (await api.overview()).folders.find(item => item.id === folder.id)
    let dialog = await openFolderSettings(page, group, isMobile)
    await expect(dialog.getByRole('combobox', { name: '会话排序' })).toHaveValue('created-asc')
    await dialog.getByRole('combobox', { name: '会话排序' }).selectOption('updated-desc')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(saved).toMatchObject({ sort: 'updated-desc' })
    dialog = await openFolderSettings(page, group, isMobile)
    await dialog.getByRole('combobox', { name: '显示数量' }).selectOption('0')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(saved).toMatchObject({ displayLimit: 0 })

    await group.getByRole('button', { name: `新建 ${folder.name} 会话` }).click()
    const draftText = '可单独删除的浏览器草稿'
    const composer = page.getByRole('textbox', { name: '消息' })
    await composer.fill(draftText)
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const draft = group.getByRole('button', { name: new RegExp(draftText) })
    await expect(toggle.locator('small')).toHaveText('3')
    const draftMenu = page.getByRole('menu', { name: '草稿菜单' })
    await openContext(page, draft, draftMenu, isMobile)
    await draftMenu.getByRole('menuitem', { name: '删除草稿' }).click()
    await expect(composer).toHaveCount(0)
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(draft).toHaveCount(0)
    await expect(toggle.locator('small')).toHaveText('2')
    expect((await api.conversation(child)).session.parent).toEqual(session)
    await page.reload()
    if (isMobile && !await group.isVisible()) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(group).toBeVisible()
    await expect(draft).toHaveCount(0)
  } finally { await api.removeFolder(folder.id) }
})

test('the chosen draft title survives reload and a rename during the opening receipt', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`命名验收-${info.project.name}`, 'codex')
  const group = page.getByRole('region', { name: folder.name, exact: true })
  const composer = page.getByRole('textbox', { name: '消息' })
  const prompt = '首条问题正文保持原样'
  const firstTitle = '初始草稿名'
  const finalTitle = '首条回执期间改的新名称'
  const draftMenu = page.getByRole('menu', { name: '草稿菜单' })
  const titleInput = page.getByRole('textbox', { name: '草稿名称' })
  const draftButton = (name: string) => group.getByRole('button', { name: new RegExp(name) })
  const list = page.getByRole('button', { name: '会话列表', exact: true })
  async function showList() {
    if (isMobile && !await group.isVisible()) await list.click()
  }
  async function showComposer() {
    if (isMobile && await group.isVisible()) await page.getByRole('button', { name: '关闭工具', exact: true }).click()
  }
  async function rename(name: string, next: string, doubleClick = false) {
    await showList()
    if (isMobile) {
      await openContext(page, draftButton(name), draftMenu, true)
      await draftMenu.getByRole('menuitem', { name: '重命名' }).click()
    } else if (doubleClick) {
      await draftButton(name).dblclick()
    } else {
      await draftButton(name).press('F2')
    }
    await expect(titleInput).toHaveValue(name)
    await titleInput.fill(next)
    await titleInput.press('Enter')
    await expect(draftButton(next)).toBeVisible()
  }
  let releaseOpening!: () => void
  const allowOpening = new Promise<void>(resolve => { releaseOpening = resolve })
  let accepted!: (session: { ai: 'codex'; id: string; name: string }) => void
  const opening = new Promise<{ ai: 'codex'; id: string; name: string }>(resolve => { accepted = resolve })
  let submissions = 0
  await page.route('**/api/submissions', async route => {
    const first = ++submissions === 1
    const response = await route.fetch()
    if (first && response.ok()) {
      accepted((await response.json()).session)
      await allowOpening
    }
    return route.fulfill({ response })
  })
  try {
    await group.getByRole('button', { name: `新建 ${folder.name} 会话` }).click()
    await composer.fill(prompt)
    await rename(prompt, firstTitle)
    await page.reload()
    await expect(page.getByRole('heading', { name: firstTitle, exact: true })).toBeVisible()
    await showComposer()
    await expect(composer).toHaveValue(prompt)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const session = await opening
    expect(session.name).toBe(firstTitle)
    await rename(firstTitle, finalTitle, true)
    releaseOpening()

    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${session.id}$`))
    await expect(page.getByRole('heading', { name: finalTitle, exact: true })).toBeVisible()
    await expect.poll(async () => (await api.conversation(session)).messages.filter(item => item.role === 'user').map(item => item.text))
      .toEqual([prompt])
    expect(submissions).toBe(2)
    await showList()
    await expect(draftButton(finalTitle)).toHaveCount(0)
  } finally {
    releaseOpening()
    await api.removeFolder(folder.id)
  }
})

test('session workspace matches the legacy color, hover, and reading alignment', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`阅读栏对齐验收-${info.project.name}`, 'codex')
  const session = { ai: 'codex', id: `session-layout-${info.project.name}-${info.repeatEachIndex}` } as const
  const title = '需要悬浮才能看完整的会话标题'.repeat(8)
  await api.send({ id: session.id, target: { draft: { ...session, folder: folder.id, parent: null } }, text: title, files: [] })
  await expect.poll(async () => (await api.conversation(session)).messages.length).toBe(2)
  const group = page.getByRole('region', { name: folder.name, exact: true })
  const heading = group.locator('.group-head')
  const actions = heading.locator('.group-actions')
  await expect(heading).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  if (isMobile) {
    await expect(actions).toHaveCSS('opacity', '1')
  } else {
    await page.mouse.move(0, 0)
    await expect(actions).toHaveCSS('opacity', '0')
    await heading.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    await page.mouse.move(0, 0)
    await actions.getByRole('button', { name: `新建 ${folder.name} 会话` }).focus()
    await expect(actions).toHaveCSS('opacity', '1')
    await actions.getByRole('button', { name: `新建 ${folder.name} 会话` }).blur()
  }
  const name = group.locator('.session-name')
  if (!isMobile) {
    await name.hover()
    await expect(name).toHaveAttribute('title', await name.innerText())
    // 运行器按钮悬浮时不能换色或加淡底，否则彩色分组标题上会看不清标识。
    const create = group.getByRole('button', { name: `新建 ${folder.name} 会话` })
    const ink = () => create.evaluate(element => {
      const style = getComputedStyle(element)
      return [style.color, style.backgroundColor]
    })
    const idle = await ink()
    await create.hover()
    expect(await ink()).toEqual(idle)
  }
  await name.click()
  const row = page.locator('.session-row.selected')
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const layout = await page.evaluate(() => {
    const x = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().left
    return { message: x('.message-column'), composer: x('.composer-panel'), conversation: x('.conversation'),
      rightEdge: document.querySelector('.workbench')!.getBoundingClientRect().right,
      toolbarEdge: document.querySelector('.conversation-toolbar')!.getBoundingClientRect().right }
  })
  expect(layout.message).toBe(layout.composer)
  expect(layout.message - layout.conversation).toBeLessThanOrEqual(16)
  expect(layout.toolbarEdge).toBe(layout.rightEdge)
  await page.screenshot({ path: info.outputPath('session-layout.png'), animations: 'disabled' })
  if (isMobile) {
    await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await name.evaluate(element => {
      const rect = element.getBoundingClientRect()
      const touch = new Touch({ identifier: 3, target: element, clientX: rect.left + 4, clientY: rect.top + 4 })
      element.dispatchEvent(new TouchEvent('touchstart', { touches: [touch], bubbles: true }))
    })
    await expect(page.getByRole('menu')).toBeVisible()
    await name.dispatchEvent('touchend')
    await page.getByRole('menuitem', { name: '重命名' }).click()
  } else {
    await name.dblclick()
  }
  const sessionName = page.getByRole('textbox', { name: '会话名称' })
  // 改名先在界面生效：压住网络提交时，会话栏和会话标题也应立刻显示新名字。
  let releaseRename!: () => void
  const pendingRename = new Promise<void>(resolve => { releaseRename = resolve })
  await page.route('**/api/sessions/**', async route => {
    if (route.request().method() === 'PATCH') await pendingRename
    await route.continue()
  })
  await sessionName.fill('对齐后的会话标题')
  await sessionName.press('Enter')
  await expect(group.locator('.session-name')).toHaveText('对齐后的会话标题')
  await expect(page.locator('.conversation-title h1')).toHaveText('对齐后的会话标题')
  releaseRename()
  await expect.poll(async () => (await api.conversation(session)).session.name).toBe('对齐后的会话标题')
  await page.unroute('**/api/sessions/**')
  if (!isMobile) {
    await heading.locator('.group-toggle').press('F2')
    const groupName = page.getByRole('textbox', { name: '分组名称' })
    await groupName.fill('这次取消')
    await groupName.press('Escape')
    await expect(heading.locator('.group-name')).toHaveText(folder.name)
  }
  const runtime = group.getByRole('button', { name: `${folder.name} 新会话类型` })
  const runtimes = page.getByRole('menu', { name: `${folder.name} 新会话类型` })
  await runtime.click()
  await expect(runtimes.getByRole('menuitemradio', { name: 'Codex' })).toHaveAttribute('aria-checked', 'true')
  await runtimes.getByRole('menuitemradio', { name: 'Claude Code' }).click()
  await expect(runtimes).toHaveCount(0)
  await expect.poll(async () => (await api.overview()).folders.find(item => item.id === folder.id)?.preferredHarness)
    .toBe('claude-code')
  await page.reload()
  if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await runtime.press('ArrowDown')
  await expect(runtimes.getByRole('menuitemradio', { name: 'Claude Code' })).toHaveAttribute('aria-checked', 'true')
  await runtimes.locator('button').first().press('Escape')
  await expect(runtime).toBeFocused()
  await group.getByRole('button', { name: `新建 ${folder.name} 会话` }).click()
  const composer = page.getByRole('textbox', { name: '消息' })
  // 手机窄屏按一代只显示一句（不含快捷键提示），这里只核对运行器名称。
  await expect(composer).toHaveAttribute('placeholder', /^给 Claude Code 发消息/)
  await composer.fill('另一运行器也能在同一分组新建')
  if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await runtime.click()
  await runtimes.getByRole('menuitemradio', { name: 'Codex' }).click()
  await group.getByRole('button', { name: `新建 ${folder.name} 会话` }).click()
  await expect(composer).toHaveAttribute('placeholder', /^给 Codex 发消息/)
  if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await group.getByRole('button', { name: /另一运行器也能在同一分组新建/ }).click()
  await expect(composer).toHaveValue('另一运行器也能在同一分组新建')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(async () => (await api.overview()).sessions.some(row => row.ai === 'claude-code' && row.folder === folder.id)).toBe(true)
  await api.removeFolder(folder.id)
})

test('the session list keeps counts and live states aligned and colors the archive by harness', async ({ page, isMobile }) => {
  await page.addInitScript(() => localStorage.setItem('lingnet:sessions:spin-tokens', '30'))
  const root: Session = { ai: 'codex', id: 'normal', name: '普通会话', parent: null, folder: 'initial-web',
    status: 'idle', archived: false, updatedAt: Date.now(), memoCount: 0, queueCount: 0 }
  const rows: Session[] = [root,
    { ...root, id: 'running', name: '运行中的会话', status: 'busy', memoCount: 2, queueCount: 3,
      sidebarState: { agents: 2, outputRate: 40, unread: 8 } },
    { ...root, id: 'waiting', name: '等待审批的会话', status: 'busy', sidebarState: { waiting: true } },
    { ...root, id: 'unread', name: '有新消息的会话', sidebarState: { unread: 4, failed: true } },
    { ...root, id: 'failed', name: '上轮中断的会话', queueCount: 1, sidebarState: { failed: true, unseen: true } },
    { ...root, id: 'unseen', name: '回复待阅读的会话', sidebarState: { unseen: true } },
  ]
  const archived: Session = { ...root, id: 'archived', name: '已经归档的会话', archived: true, memoCount: 1 }
  await page.route('**/api/events', route => route.abort())
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: rows,
    folders: [{ id: root.folder, name: '状态验收', color: '#777', harness: 'codex', writable: true }],
    archiveCounts: { codex: 1 }, harnesses: ['codex'], legacyHostedTakeover: true } }))
  await page.route('**/api/archive**', route => route.fulfill({ json: { sessions: [archived], nextOffset: null } }))
  await page.route('**/api/sessions/codex/archived', route => route.fulfill({ json: { session: archived, messages: [], queue: [], memos: [], excerpts: [], turn: null } }))
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  const showSidebar = async () => {
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(sidebar).toBeVisible()
  }
  await showSidebar()
  const group = sidebar.getByRole('region', { name: '状态验收' })
  const row = (name: string) => group.getByRole('link', { name: new RegExp('^' + name) })
  const busy = row('运行中的会话')
  await expect(busy.getByTitle('2 条备忘，3 条排队任务')).toHaveText('2/3')
  await expect(busy.getByRole('img', { name: '运行中' })).toHaveCSS('animation-duration', '0.75s')
  await expect(busy.locator('circle')).toHaveAttribute('stroke-dasharray', '6.68 6.68')
  const waiting = row('等待审批的会话')
  await expect(waiting.getByRole('img', { name: '等待审批' })).toBeVisible()
  await expect(waiting.getByRole('img', { name: '运行中' })).toHaveCount(0)
  await expect(row('有新消息的会话').getByTitle('4 条未读')).toHaveText('4')
  await expect(row('上轮中断的会话').getByTitle('1 条排队任务')).toHaveText('1')
  await expect(row('上轮中断的会话').getByRole('img', { name: '运行中断' })).toBeVisible()
  await expect(row('上轮中断的会话').getByRole('img', { name: '有未读回复' })).toHaveCount(0)
  await expect(row('回复待阅读的会话').getByRole('img', { name: '有未读回复' })).toBeVisible()
  const edges = await group.locator('.session-list-state').evaluateAll(elements => elements.map(element => {
    const rect = element.getBoundingClientRect()
    return { width: rect.width, right: rect.right }
  }))
  expect(edges).toHaveLength(rows.length)
  expect([...new Set(edges.map(edge => edge.right))]).toHaveLength(1)
  for (const edge of edges) expect(edge.width).toBeGreaterThanOrEqual(34)
  expect(await busy.evaluate(link => link.querySelector('.session-row-status')!.getBoundingClientRect().left -
    link.querySelector('.row-count')!.getBoundingClientRect().right)).toBe(5)

  await chooseSidebarCategory(page, '归档', isMobile)
  const codex = sidebar.getByRole('region', { name: 'Codex 归档' })
  const source = codex.getByRole('button', { name: 'Codex' })
  await expect(source).toHaveCSS('background-color', 'color(srgb 0.257255 0.43451 0.705882)')
  await expect(source).toHaveCSS('color', 'rgb(255, 255, 255)')
  await source.click()
  const archiveRow = codex.getByRole('link', { name: /^已经归档的会话/ })
  await expect(archiveRow.getByTitle('1 条备忘，0 条排队任务')).toHaveText('1/0')
  await expect(archiveRow.locator('.session-list-state')).toHaveCSS('opacity', '0.55')
  await archiveRow.click()
  await showSidebar()
  await expect(archiveRow).toHaveAttribute('aria-current', 'page')
  await expect(codex.locator('.archive-row.selected')).toHaveCSS('box-shadow', 'rgb(74, 127, 209) 2px 0px 0px 0px inset')
})

test('shared folder settings reach a second browser and override its old local preferences', async ({ browser, page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`跨设备分组-${info.project.name}`, 'codex')
  const second = await browser.newContext({ ...info.project.use, baseURL: new URL(page.url()).origin })
  try {
    for (const suffix of ['a', 'b', 'c']) {
      const id = `shared-folder-${info.project.name}-${suffix}`
      await api.send({ id, target: { draft: { ai: 'codex', id, folder: folder.id, parent: null } }, text: id, files: [] })
    }
    await second.addInitScript(id => {
      localStorage.setItem('lingnet:sidebar:/:demo', JSON.stringify({ harness: { [id]: 'codex' }, limit: { [id]: 10 } }))
    }, folder.id)
    const other = await second.newPage()
    await other.goto('/')
    const group = other.getByRole('region', { name: folder.name, exact: true })
    await expect(group.getByRole('link')).toHaveCount(3)
    await api.updateFolder(folder.id, undefined, undefined, undefined, undefined, undefined,
      { displayLimit: 1, preferredHarness: 'claude-code' })
    await expect(group.getByRole('link')).toHaveCount(1)
    await expect(group.getByRole('button', { name: `新建 ${folder.name} 会话` })).toHaveAttribute('title', '新建 Claude Code 会话；右侧箭头切换类型')
    await group.getByRole('button', { name: /加载更多/ }).click()
    await expect(group.getByRole('link')).toHaveCount(2)
    await other.reload()
    await expect(group.getByRole('link')).toHaveCount(1)
    await group.getByRole('button', { name: /加载更多/ }).click()
    await expect(group.getByRole('link')).toHaveCount(2)

    await openFolderSettings(other, other.getByRole('region', { name: folder.name, exact: true }), false)
    const dialog = other.getByRole('dialog', { name: '分组设置' })
    const limit = dialog.getByRole('combobox', { name: '显示数量' })
    await expect(limit).toHaveValue('1')
    await limit.selectOption('0')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByRole('region', { name: folder.name, exact: true }).getByRole('link')).toHaveCount(3)
    await expect.poll(async () => (await api.overview()).folders.find(item => item.id === folder.id))
      .toMatchObject({ name: folder.name, displayLimit: 0, harness: 'codex', preferredHarness: 'claude-code' })
    await expect(group.getByRole('link')).toHaveCount(3)
    await api.updateFolder(folder.id, undefined, undefined, undefined, undefined, undefined, { displayLimit: 1 })
    await expect(group.getByRole('link')).toHaveCount(1)
  } finally {
    await second.close()
    await api.removeFolder(folder.id)
  }
})

test('a child session defaults to the parent harness instead of the folder default', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`子会话引擎-${info.project.name}`, 'codex')
  const id = `child-harness-${info.project.name}`
  try {
    await api.send({ id, target: { draft: { ai: 'codex', id, folder: folder.id, parent: null } }, text: '父会话', files: [] })
    // 分组默认改成另一引擎：子会话仍应跟随父会话自身的 Codex，而不是分组默认。
    await api.updateFolder(folder.id, undefined, undefined, undefined, undefined, undefined, { preferredHarness: 'claude-code' })
    await page.goto(`/#sessions/codex/${id}`)
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const group = sidebar.getByRole('region', { name: folder.name, exact: true })
    const menu = page.getByRole('menu', { name: '会话菜单' })
    await openContext(page, group.getByRole('link', { name: /父会话/ }), menu, isMobile)
    const create = menu.getByRole('menuitem', { name: '新建子会话', exact: true })
    await expect(create).toBeVisible()
    await create.click()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveAttribute('placeholder', /^给 Codex 发消息/)
  } finally {
    await api.removeFolder(folder.id)
  }
})

test('draft model settings follow the runtime and survive starting a different draft', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`双运行器分组-${info.project.name}`, 'codex', 'demo-standard')
  const group = page.getByRole('region', { name: folder.name, exact: true })
  const pickRuntime = async (runtime: string) => {
    await group.getByRole('button', { name: `${folder.name} 新会话类型` }).click()
    await page.getByRole('menuitemradio', { name: runtime, exact: true }).click()
  }
  const newDraft = group.getByRole('button', { name: `新建 ${folder.name} 会话` })
  const model = page.getByRole('combobox', { name: '会话模型', exact: true })
  const reopenSidebar = async () => {
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  }
  try {
    await pickRuntime('Claude Code')
    await newDraft.click()
    // 运行时默认可能已经是 demo-fast（前面用例改过全局偏好）；选中项不会触发 change，先切走再切回。
    if (await model.getAttribute('data-value') === 'demo-fast') await chooseComposerOption(model, 'demo-standard')
    await chooseComposerOption(model, 'demo-fast')
    await expect.poll(async () => (await api.overview()).folders.find(item => item.id === folder.id))
      .toMatchObject({ model: 'demo-standard', runtimeDefaults: { 'claude-code': { model: 'demo-fast' } } })
    await reopenSidebar()
    await pickRuntime('Codex')
    await newDraft.click()
    await expect(model).toHaveAttribute('data-value', 'demo-standard')
    await reopenSidebar()
    await pickRuntime('Claude Code')
    await openFolderSettings(page, group, isMobile)
    const dialog = page.getByRole('dialog', { name: '分组设置' })
    await expect(dialog.getByRole('combobox', { name: '新会话默认模型' })).toHaveAttribute('data-value', 'demo-fast')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await newDraft.click()
    await expect(model).toHaveAttribute('data-value', 'demo-fast')
  } finally {
    await api.removeFolder(folder.id)
  }
})

test('group tab keeps pinned sessions in a separate tree view', async ({ page, isMobile }) => {
  const now = Date.now()
  const folder = { id: 'pinned', name: '置顶分组', harness: 'codex', color: '#3479bf', writable: true }
  const base = { ai: 'codex', folder: folder.id, status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const parent = { ...base, id: 'pin-parent', name: '父会话', parent: null, updatedAt: now, pinned: false }
  const child = { ...base, id: 'pin-child', name: '子会话', parent: { ai: 'codex', id: 'pin-parent' },
    updatedAt: now - 1000, pinned: false }
  const other = { ...base, id: 'pin-other', name: '未置顶会话', parent: null, updatedAt: now - 2000, pinned: false }
  const sessions = [parent, child, other]
  const pins: { id: string; pinned: boolean }[] = []
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', folders: [folder], sessions } }))
  await page.route('**/api/sessions/**/pinned', route => {
    const body = route.request().postDataJSON() as { pinned: boolean }
    const parts = new URL(route.request().url()).pathname.split('/')
    const id = decodeURIComponent(parts[parts.length - 2]!)
    const session = sessions.find(item => item.id === id)!
    session.pinned = body.pinned
    pins.push({ id, pinned: body.pinned })
    return route.fulfill({ json: session })
  })
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const tabs = sidebar.getByRole('navigation', { name: '会话分类' })
  await expect(tabs.getByRole('button', { name: '分组', exact: true })).toBeVisible()
  await expect(tabs.getByRole('button', { name: '当前' })).toHaveCount(0)
  const group = sidebar.getByRole('region', { name: folder.name })
  const row = (name: string) => group.locator('.session-row').filter({ hasText: name })
  const pinnedView = sidebar.getByRole('region', { name: '置顶会话' })
  const pinnedRow = (name: string) => pinnedView.locator('.session-row').filter({ hasText: name })

  // 只置顶父会话：置顶视图里只有它，子会话不会跟着进来。
  await row('父会话').getByRole('link').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
  expect(pins).toEqual([{ id: 'pin-parent', pinned: true }])
  await tabs.getByRole('button', { name: '置顶' }).click()
  await expect(pinnedRow('父会话')).toBeVisible()
  await expect(pinnedRow('子会话')).toHaveCount(0)
  await expect(pinnedRow('未置顶会话')).toHaveCount(0)

  // 子会话自己也置顶后，才在置顶视图里按父子层级显示。
  await tabs.getByRole('button', { name: '分组', exact: true }).click()
  await row('子会话').getByRole('link').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
  await tabs.getByRole('button', { name: '置顶' }).click()
  await expect(pinnedRow('父会话')).toBeVisible()
  await expect(pinnedRow('子会话')).toBeVisible()
  const indent = (name: string) => pinnedRow(name).evaluate(element => (element as HTMLElement).style.getPropertyValue('--branch-indent'))
  expect(await indent('父会话')).toBe('0px')
  expect(await indent('子会话')).toBe('12px')

  // 取消父会话的置顶后，子会话仍在置顶视图里，并升为根节点。
  await pinnedRow('父会话').getByRole('link').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
  await expect(pinnedRow('父会话')).toHaveCount(0)
  await expect(pinnedRow('子会话')).toBeVisible()
  expect(await indent('子会话')).toBe('0px')
  expect(pins).toEqual([{ id: 'pin-parent', pinned: true }, { id: 'pin-child', pinned: true },
    { id: 'pin-parent', pinned: false }])
})

test('pinned sessions can be dragged into a manual order without leaving their groups', async ({ page, isMobile }) => {
  const now = Date.now()
  const folder = { id: 'pinned-order', name: '置顶排序', harness: 'codex', color: '#3479bf', writable: true }
  const base = { ai: 'codex', folder: folder.id, status: 'idle', archived: false, memoCount: 0, queueCount: 0, parent: null }
  const first = { ...base, id: 'pin-order-first', name: '置顶甲', updatedAt: now, pinned: true, pinnedRank: 0 }
  const second = { ...base, id: 'pin-order-second', name: '置顶乙', updatedAt: now - 1000, pinned: true, pinnedRank: 1 }
  const sessions = [first, second]
  const moves: { target: { ai: string; id: string }; relative: { ai: string; id: string } | null; after: boolean }[] = []
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', folders: [folder], sessions } }))
  await page.route('**/api/pinned-order', route => {
    const body = route.request().postDataJSON() as typeof moves[number]
    moves.push(body)
    const moved = sessions.find(item => item.id === body.target.id)!
    const order = sessions.slice().sort((left, right) => left.pinnedRank - right.pinnedRank)
      .filter(item => item.id !== moved.id)
    const at = body.relative ? order.findIndex(item => item.id === body.relative!.id) + Number(body.after) : order.length
    order.splice(at, 0, moved)
    order.forEach((item, rank) => { item.pinnedRank = rank })
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  await sidebar.getByRole('navigation', { name: '会话分类' }).getByRole('button', { name: '置顶' }).click()
  const pinnedView = sidebar.getByRole('region', { name: '置顶会话' })
  const row = (name: string) => pinnedView.locator('.session-row').filter({ hasText: name })

  await row('置顶乙').dragTo(row('置顶甲'), { targetPosition: { x: 20, y: 2 } })
  await expect.poll(() => moves.length).toBe(1)
  expect(moves[0]).toMatchObject({ target: { id: 'pin-order-second' }, relative: { id: 'pin-order-first' }, after: false })
  await expect.poll(async () => (await pinnedView.locator('.session-row .session-name').allTextContents()))
    .toEqual(['置顶乙', '置顶甲'])
  // 只改置顶顺序，两个会话仍留在原分组。
  expect(sessions.map(item => item.folder)).toEqual([folder.id, folder.id])
})

test('the pin API persists the collection flag without moving the session', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`置顶接口验收-${info.project.name}`, 'codex')
  const session = { ai: 'codex', id: `pin-api-${info.project.name}-${info.repeatEachIndex}` } as const
  try {
    await api.send({ id: session.id, target: { draft: { ...session, folder: folder.id, parent: null } }, text: '置顶接口', files: [] })
    await expect.poll(async () => (await api.conversation(session)).messages.length).toBe(2)
    const updated = await api.setSessionPinned(session, true)
    expect(updated.pinned).toBe(true)
    expect(updated.folder).toBe(folder.id)
    const overview = await api.overview()
    expect(overview.sessions.find(item => item.id === session.id)?.pinned).toBe(true)
    await api.setSessionPinned(session, false)
    expect((await api.overview()).sessions.find(item => item.id === session.id)?.pinned).toBe(false)
  } finally {
    await api.removeFolder(folder.id)
  }
})

test('the sidebar title stays on one line and folder actions live in the background menu', async ({ page, isMobile }) => {
  const now = Date.now()
  const folder = { id: 'side-head', name: '标题栏分组', harness: 'codex', color: '#3479bf', writable: true }
  const session = { ai: 'codex', id: 'side-head-session', name: '标题栏会话', folder: folder.id, status: 'idle', archived: false,
    parent: null, updatedAt: now, memoCount: 0, queueCount: 0 }
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', folders: [folder], sessions: [session] } }))
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: '会话列表' })
  if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const title = sidebar.locator('.side-title strong')
  await expect(title).toHaveCSS('white-space', 'nowrap')
  // 两个字必须排在一行；换成两行会把标题栏重新撑高。
  expect(await title.evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(24)
  const tabs = sidebar.getByRole('navigation', { name: '会话分类' })
  await expect(tabs).toHaveCSS('overflow-x', 'auto')
  // 分组配置、显示分组和身份切换只走右键菜单；标题栏不保留同名按钮。
  const head = sidebar.locator('.side-head')
  await expect(head.getByRole('button', { name: /切换身份|新建分组|显示分组/ })).toHaveCount(0)
  await expect(sidebar.getByRole('button', { name: '会话栏配置' })).toHaveCount(0)
  // 分组配置收进空白处菜单，标题栏和分类标签只保留导航。
  const menu = await openSidebarMenu(page, isMobile)
  await expect(menu.getByRole('menuitem', { name: '新建分组' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /^显示分组/ })).toBeVisible()
  await menu.getByRole('menuitemcheckbox').press('Escape')
  if (isMobile) expect((await sidebar.locator('.side-head').boundingBox())!.height).toBeLessThanOrEqual(40)
})
