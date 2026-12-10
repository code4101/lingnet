import { expect, test } from '@playwright/test'
import type { ChatMessage, Session } from '../src/domain.ts'

test('a long transcript restores the sticky prompt, reply previews, date marks and history navigation', async ({ page, isMobile }, info) => {
  const at = (day: number) => new Date(2026, 10, day, 12).getTime()
  const turn = (number: number): ChatMessage[] => [
    { id: 'q' + number, role: 'user', text: '导航提问 ' + number, createdAt: at(number) },
    { id: 'a' + number, role: 'assistant', createdAt: at(number) + 1000,
      text: Array.from({ length: 55 }, (_, index) => `回复 ${number} 第 ${index} 段。用于核对长对话定位。`).join('\n\n') },
  ]
  const session: Session = { id: 'transcript-navigation', ai: 'codex', name: '长会话导航', folder: 'default',
    parent: null, updatedAt: at(4), status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  await page.route('**/api/sessions/codex/transcript-navigation', route => route.fulfill({ json: {
    session, messages: [2, 3, 4].flatMap(turn), nextBefore: 20, queue: [], memos: [], excerpts: [], agents: [],
  } }))
  await page.route('**/api/sessions/codex/transcript-navigation/history?before=20',
    route => route.fulfill({ json: { messages: turn(1), nextBefore: null } }))
  const terminal: Session = { ...session, id: 'transcript-terminal', ai: 'claude-code', name: '终端长会话', liveTerminal: 'iterm2' }
  await page.route('**/api/sessions/claude-code/transcript-terminal', route => route.fulfill({ json: {
    session: terminal, messages: [5, 6].flatMap(turn), terminalThread: 1, queue: [], memos: [], excerpts: [], agents: [],
  } }))

  await page.goto('/#sessions/codex/transcript-navigation')
  const scroller = page.locator('.message-scroll')
  const rail = page.getByRole('navigation', { name: '提问概览' })
  const marks = rail.locator('.prompt-rail-mark')
  const days = rail.locator('.prompt-rail-day')
  await expect(marks).toHaveCount(3)
  await expect(days).toHaveCount(2)
  const second = rail.getByRole('button', { name: '导航提问 3', exact: true })
  if (isMobile) await second.tap()
  else await second.hover()
  await expect(rail.getByRole('tooltip')).toContainText('回复 3 第 0 段')
  await expect(rail.getByRole('tooltip').locator('time')).toHaveText(/^11\/03 /)
  if (!isMobile) await second.click()
  await expect(second).toHaveAttribute('aria-current', 'true')
  await expect.poll(() => scroller.evaluate(el =>
    Math.round(el.querySelector('#message-q3')!.getBoundingClientRect().top - el.getBoundingClientRect().top))).toBe(12)

  await scroller.evaluate(el => { el.scrollTop += 200 })
  const sticky = scroller.getByRole('button', { name: '导航提问 3', exact: true })
  await expect(sticky).toHaveAttribute('title', '跳到这条提问')
  const stickyTop = await sticky.evaluate(el => Math.round(el.getBoundingClientRect().top -
    el.closest('.message-scroll')!.getBoundingClientRect().top))
  expect(Math.abs(stickyTop)).toBeLessThan(4)
  await sticky.screenshot({ path: info.outputPath('sticky-prompt.png') })
  await sticky.click()
  await expect(sticky).toHaveCount(0)
  const date = days.last()
  if (isMobile) await date.tap()
  else await date.hover()
  await expect(rail.getByRole('tooltip')).toContainText(/11月4日/)
  if (!isMobile) {
    const before = await scroller.evaluate(el => el.scrollTop)
    const box = (await second.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 34, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(before + 80)
  }

  await rail.getByRole('button', { name: '导航提问 2', exact: true }).press('Enter')
  await page.getByRole('button', { name: '加载更早的对话' }).click()
  await expect(marks).toHaveCount(4)
  await expect(days).toHaveCount(3)
  await rail.getByRole('button', { name: '导航提问 1', exact: true }).press('Enter')
  await expect(rail.getByRole('button', { name: '导航提问 1', exact: true })).toHaveAttribute('aria-current', 'true')

  await page.evaluate(() => { location.hash = '#sessions/claude-code/transcript-terminal' })
  await expect(rail).toHaveCount(1)
  await expect(marks).toHaveCount(2)
  await expect(rail.getByRole('button', { name: '导航提问 6', exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: '导航提问 1', exact: true })).toHaveCount(0)
})

test('a watched prompt keeps an amber rail mark even when it is the only prompt', async ({ page }) => {
  const at = new Date(2026, 10, 8, 12).getTime()
  const session: Session = { id: 'watched-transcript', ai: 'codex', name: '关注提问', folder: 'default',
    parent: null, updatedAt: at, status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  await page.route('**/api/sessions/codex/watched-transcript', route => route.fulfill({ json: {
    session, messages: [
      { id: 'watched-q', role: 'user', text: '关注这条提问', createdAt: at, watched: true },
      { id: 'watched-a', role: 'assistant', text: '收到，稍后继续。', createdAt: at + 1000 },
    ], nextBefore: null, queue: [], memos: [], excerpts: [], agents: [],
  } }))
  await page.goto('/#sessions/codex/watched-transcript')
  const rail = page.getByRole('navigation', { name: '提问概览' })
  const mark = rail.getByRole('button', { name: '已关注，关注这条提问', exact: true })
  await expect(mark).toHaveAttribute('data-watched', 'true')
  await expect(mark.locator('i')).toHaveCSS('background-color', 'rgb(199, 138, 18)')
  await mark.hover()
  await expect(rail.getByRole('tooltip')).toContainText('已关注')
})

test('read-only turns get a faint amber mark and manual watches keep priority', async ({ page }) => {
  const at = new Date(2026, 10, 9, 12).getTime()
  const session: Session = { id: 'read-only-transcript', ai: 'codex', name: '只读轮次', folder: 'default',
    parent: null, updatedAt: at, status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const tool = (id: string, name: string) => ({
    id, name, status: 'completed' as const, input: { text: '{}', length: 2 },
  })
  const trace = (id: string) => [{ kind: 'tools' as const, ids: [id], at }]
  await page.route('**/api/sessions/codex/read-only-transcript', route => route.fulfill({ json: {
    session, messages: [
      { id: 'read-q', role: 'user', text: '只读检查', createdAt: at,
        activity: [tool('read', 'Read')], trace: trace('read') },
      { id: 'read-a', role: 'assistant', text: '读完了。', createdAt: at + 1 },
      { id: 'write-q', role: 'user', text: '修改检查', createdAt: at + 2,
        activity: [tool('edit', 'Edit')], trace: trace('edit') },
      { id: 'write-a', role: 'assistant', text: '改完了。', createdAt: at + 3 },
      { id: 'bash-q', role: 'user', text: '命令检查', createdAt: at + 4,
        activity: [tool('bash', 'Bash')], trace: trace('bash') },
      { id: 'bash-a', role: 'assistant', text: '命令跑完了。', createdAt: at + 5 },
      { id: 'watched-q', role: 'user', text: '关注且只读', createdAt: at + 6, watched: true,
        activity: [tool('watched-read', 'Read')], trace: trace('watched-read') },
      { id: 'watched-a', role: 'assistant', text: '稍后再看。', createdAt: at + 7 },
      { id: 'plain-q', role: 'user', text: '纯文本回答', createdAt: at + 8 },
      { id: 'plain-a', role: 'assistant', text: '没有工具调用。', createdAt: at + 9 },
    ], nextBefore: null, queue: [], memos: [], excerpts: [], agents: [],
  } }))
  await page.goto('/#sessions/codex/read-only-transcript')
  const rail = page.getByRole('navigation', { name: '提问概览' })
  const read = rail.getByRole('button', { name: '未修改文件（自动），只读检查', exact: true })
  const written = rail.getByRole('button', { name: '修改检查', exact: true })
  const command = rail.getByRole('button', { name: '命令检查', exact: true })
  const watched = rail.locator('.prompt-rail-mark[data-watched="true"]')
  await expect(read).toHaveAttribute('data-auto-read-only', 'true')
  await expect(written).not.toHaveAttribute('data-auto-read-only', 'true')
  await expect(command).not.toHaveAttribute('data-auto-read-only', 'true')
  await expect(watched).toHaveAttribute('data-auto-read-only', 'true')
  await read.focus()
  await expect(read).toHaveAttribute('data-preview', 'true')
  await expect(read.locator('i')).toHaveCSS('background-color', 'rgb(239, 208, 138)')
  await expect(rail.getByRole('tooltip')).toContainText('未修改文件（自动）')
  await watched.focus()
  await expect(watched.locator('i')).toHaveCSS('background-color', 'rgb(230, 162, 60)')
  await expect(rail.getByRole('tooltip')).toContainText('已关注')
  await expect(rail.getByRole('tooltip')).toContainText('未修改文件（自动）')
})
