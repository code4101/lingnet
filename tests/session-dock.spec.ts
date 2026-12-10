import { expect, test } from '@playwright/test'
import type { ChatMessage, Conversation, Session } from '../src/domain.ts'

const route = '/#sessions/codex/workbench'

test('agent details show native metadata and the Claude evidence in loaded history', async ({ page }) => {
  const session: Session = { id: 'agent-history', ai: 'claude-code', name: '子代理核验', folder: 'default', parent: null,
    updatedAt: 30, status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const view: Conversation = { session, messages: [{ id: 'latest-question', role: 'user', text: '最近提问', createdAt: 20 }],
    turn: null, nextBefore: 20, queue: [], memos: [], excerpts: [],
    agents: [{ id: 'native-agent', label: '审阅任务', status: 'completed', model: 'native-model', summary: '审阅结果' }] }
  const toolInput = JSON.stringify({ description: '早期读取任务', prompt: '核对报告', model: 'old-model' })
  const old: ChatMessage = { id: 'older-question', role: 'user', text: '早期提问', createdAt: 10, activity: [
    { id: '["old-thread","old-agent"]', name: 'Task', status: 'failed', input: { text: toolInput, length: toolInput.length },
      output: { text: '读取失败', length: 4 } },
  ] }
  await page.route('**/api/sessions/claude-code/agent-history', request => request.fulfill({ json: view }))
  await page.route('**/api/sessions/claude-code/agent-history/history?before=20', request => request.fulfill({ json: {
    messages: [old], nextBefore: null,
  } }))
  await page.route('**/api/sessions/claude-code/agent-other', request => request.fulfill({ json: {
    ...view, session: { ...session, id: 'agent-other' }, agents: [], nextBefore: null,
  } }))

  await page.goto('/#sessions/claude-code/agent-history')
  const button = page.getByRole('button', { name: '子代理', exact: true })
  const panel = page.getByRole('complementary', { name: '子代理', exact: true })
  await button.click()
  await panel.getByText('审阅任务', { exact: true }).click()
  await expect(panel.getByText('native-model · native-agent', { exact: true })).toBeVisible()
  await expect(panel.getByText('审阅结果', { exact: true })).toBeVisible()
  await expect(panel.getByText('早期读取任务', { exact: true })).toHaveCount(0)
  await panel.getByRole('button', { name: '关闭面板' }).click()
  await page.getByRole('button', { name: '加载更早的对话', exact: true }).click()
  await expect(page.getByText('早期提问', { exact: true })).toBeVisible()
  await button.click()
  await panel.getByText('早期读取任务', { exact: true }).click()
  await expect(panel.getByText('old-model · old-agent', { exact: true })).toBeVisible()
  await expect(panel.getByText('读取失败', { exact: true })).toBeVisible()

  await panel.getByRole('button', { name: '关闭面板' }).click()
  await page.evaluate(() => { location.hash = '#sessions/claude-code/agent-other' })
  await expect(page.getByRole('button', { name: '加载更早的对话', exact: true })).toHaveCount(0)
  await button.click()
  await expect(panel.getByText('已加载的记录中没有子代理', { exact: true })).toBeVisible()
})

test('context includes earlier loaded tool receipts and stays scoped to the current session', async ({ page }) => {
  const session: Session = { id: 'context-history', ai: 'codex', name: '上下文记录核验', folder: 'default', parent: null,
    updatedAt: 30, status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const input = (value: object) => {
    const text = JSON.stringify(value)
    return { text, length: Array.from(text).length }
  }
  const recent: ChatMessage = { id: 'recent-context', role: 'user', text: '正文提到 ONLY-MENTION/CLAUDE.md', createdAt: 20, activity: [
    { id: 'mcp-skill', name: 'mcp__filesystem__read_text_file', status: 'failed', input: input({ path: 'C:/试验📄/SKILL.md' }) },
    { id: 'unrelated', name: 'Bash', status: 'completed', input: input({ file_path: 'C:/BASH/AGENTS.md' }) },
  ] }
  const early: ChatMessage = { id: 'older-context', role: 'user', text: '早期读取证据', createdAt: 10, activity: [
    { id: 'read-instructions', name: 'Read', status: 'completed', input: input({ file_path: 'C:/project/AGENTS.md' }) },
  ] }
  const base: Conversation = { session, messages: [recent], turn: null, queue: [], memos: [], excerpts: [], nextBefore: 20 }
  await page.route('**/api/sessions/codex/context-history', request => request.fulfill({ json: base }))
  await page.route('**/api/sessions/codex/context-history/history?before=20', request => request.fulfill({ json: {
    messages: [early], nextBefore: null,
  } }))
  await page.route('**/api/sessions/codex/context-other', request => request.fulfill({ json: {
    ...base, session: { ...session, id: 'context-other' }, messages: [], nextBefore: null,
  } }))

  await page.goto('/#sessions/codex/context-history')
  const open = page.getByRole('button', { name: '会话上下文', exact: true })
  const panel = page.getByRole('complementary', { name: '会话上下文', exact: true })
  await open.click()
  await expect(panel.getByText('C:/试验📄/SKILL.md', { exact: true })).toBeVisible()
  await expect(panel.getByText('mcp__filesystem__read_text_file · 调用失败', { exact: true })).toBeVisible()
  await expect(panel.getByText('仅包含已加载的消息片段。', { exact: false })).toBeVisible()
  await expect(panel.getByText('C:/project/AGENTS.md', { exact: true })).toHaveCount(0)
  await expect(panel.getByText(/ONLY-MENTION|C:\/BASH/)).toHaveCount(0)
  await panel.getByRole('button', { name: '关闭面板' }).click()
  await page.getByRole('button', { name: '加载更早的对话' }).click()
  await expect(page.getByText('早期读取证据', { exact: true })).toBeVisible()
  await open.click()
  await expect(panel.getByText('C:/project/AGENTS.md', { exact: true })).toBeVisible()
  await expect(panel.getByText('Read · 有成功记录', { exact: true })).toBeVisible()
  await expect(panel.getByText('依据当前已加载的会话记录。', { exact: false })).toBeVisible()
  await panel.getByRole('button', { name: '关闭面板' }).click()
  await page.evaluate(() => { location.hash = '#sessions/codex/context-other' })
  await open.click()
  await expect(panel.getByText('context-other', { exact: true })).toBeVisible()
  await expect(panel.getByText('C:/project/AGENTS.md', { exact: true })).toHaveCount(0)
})

test('desktop tool placement stays available with a new draft selected', async ({ page, isMobile }) => {
  test.skip(isMobile, '验证桌面打开的工具面板')
  await page.goto(route)
  const right = page.getByRole('region', { name: '右侧工具区' })
  const context = right.getByRole('button', { name: '会话上下文', exact: true })
  await context.click()
  await expect(context).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '新建 分组 会话', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  await expect(context).toHaveAttribute('aria-pressed', 'true')
  await expect(right.getByText('选择会话后查看上下文。')).toBeVisible()
  await page.getByRole('link', { name: /灵网工作台/ }).click()
  await expect(right.getByRole('complementary', { name: '会话上下文' })).toBeVisible()
  await expect(right.getByText('选择会话后查看上下文。')).toHaveCount(0)
})

test('desktop restores the first-generation dock and keeps editors mounted during tool moves', async ({ page, isMobile }, info) => {
  test.skip(isMobile, '桌面工具停靠和拖动')
  await page.addInitScript(() => localStorage.setItem('lingnet:session-tools:v2', JSON.stringify({
    version: 2, regions: {
      left: { size: 254, tools: ['web', 'session-context'], active: ['web', 'session-context'], weights: { web: 3, 'session-context': 1 } },
      right: { size: 253, tools: ['session-memos', 'session-agents'], active: [], weights: {} },
      bottom: { size: 165, tools: ['session-excerpts', 'project-skills'], active: [], weights: {} },
    },
  })))
  await page.goto(route)
  const left = page.getByRole('region', { name: '左侧工具区' })
  const right = page.getByRole('region', { name: '右侧工具区' })
  const bottom = page.getByRole('region', { name: '底部工具区' })
  await expect(left.getByRole('complementary', { name: '会话列表' })).toBeVisible()
  await expect(left.getByRole('complementary', { name: '会话上下文' })).toBeVisible()
  await expect(bottom.getByRole('button', { name: '会话摘录', exact: true })).toBeVisible()
  const split = left.getByRole('separator', { name: '调整会话列表与会话上下文比例' })
  await expect(split).toHaveAttribute('aria-valuenow', '75')
  await split.press('ArrowDown')
  await expect(split).toHaveAttribute('aria-valuenow', '80')

  const railEdge = left.getByRole('separator', { name: '调整左侧区域大小' })
  const width = (await left.boundingBox())!.width
  const grip = (await railEdge.boundingBox())!
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x + grip.width / 2 + 45, grip.y + grip.height / 2, { steps: 8 })
  await page.mouse.up()
  expect((await left.boundingBox())!.width).toBeGreaterThan(width + 35)

  await right.getByRole('button', { name: '备忘', exact: true }).click()
  await right.getByRole('button', { name: '子代理', exact: true }).click({ modifiers: ['ControlOrMeta'] })
  const memo = right.getByRole('complementary', { name: '备忘', exact: true })
  await expect(memo).toBeVisible()
  await expect(right.getByRole('complementary', { name: '子代理', exact: true })).toBeVisible()
  await memo.getByRole('button', { name: '添加卡片' }).click()
  await memo.getByRole('textbox', { name: '卡片正文' }).fill('停靠移动期间保留的未保存备忘')
  const state = await page.evaluate(() => {
    const editor = document.querySelector('textarea[aria-label="卡片正文"]')
    ;(window as typeof window & { originalMemo?: Element }).originalMemo = editor ?? undefined
    return !!editor
  })
  expect(state).toBe(true)
  const memoButton = right.getByRole('button', { name: '备忘', exact: true })
  const excerptButton = bottom.getByRole('button', { name: '会话摘录', exact: true })
  await memoButton.dragTo(excerptButton)
  const moved = bottom.getByRole('complementary', { name: '备忘', exact: true })
  await expect(moved.getByRole('textbox', { name: '卡片正文' })).toHaveValue('停靠移动期间保留的未保存备忘')
  expect(await page.evaluate(() => (window as typeof window & { originalMemo?: Element }).originalMemo ===
    document.querySelector('textarea[aria-label="卡片正文"]'))).toBe(true)

  await bottom.getByRole('button', { name: '会话摘录', exact: true }).click({ modifiers: ['ControlOrMeta'] })
  await expect(bottom.getByRole('complementary', { name: '会话摘录', exact: true })).toBeVisible()
  await expect(bottom.getByRole('separator', { name: '调整备忘与会话摘录比例' })).toBeVisible()
  const bottomEdge = bottom.getByRole('separator', { name: '调整底部区域大小' })
  await bottomEdge.press('ArrowUp')
  await expect(bottomEdge).toHaveAttribute('aria-valuenow', '185')
  await page.screenshot({ path: info.outputPath('desktop-docking.png'), animations: 'disabled' })

  await page.reload()
  await expect(left.getByRole('separator', { name: '调整会话列表与会话上下文比例' })).toHaveAttribute('aria-valuenow', '80')
  await expect(bottomEdge).toHaveAttribute('aria-valuenow', '185')
  await expect(bottom.getByRole('complementary', { name: '备忘', exact: true })).toBeVisible()

  await bottom.getByRole('button', { name: '备忘', exact: true }).press('Shift+F10')
  await page.getByRole('menu', { name: '备忘工具菜单' }).getByRole('menuitem', { name: '移动' }).hover()
  await page.getByRole('menu', { name: '移动到' }).getByRole('menuitem', { name: '左侧' }).click()
  await expect(left.getByRole('complementary', { name: '备忘', exact: true })).toBeVisible()
  await expect(left.getByRole('button', { name: '备忘', exact: true })).toBeFocused()
  await bottom.getByRole('button', { name: '会话摘录', exact: true }).dragTo(right.getByRole('button', { name: '子代理', exact: true }))
  await expect(bottom).toBeHidden()
  const source = (await left.getByRole('button', { name: '备忘', exact: true }).boundingBox())!
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(source.x + source.width / 2 + 24, source.y + source.height / 2, { steps: 6 })
  const emptyBottom = page.locator('[data-dock-drop="bottom"]')
  await expect(emptyBottom).toBeVisible()
  const dropZone = (await emptyBottom.boundingBox())!
  await page.mouse.move(dropZone.x + dropZone.width / 2, dropZone.y + dropZone.height / 2, { steps: 10 })
  await page.mouse.up()
  await expect(bottom.getByRole('complementary', { name: '备忘', exact: true })).toBeVisible()
})

test('compact layout opens one tool and preserves desktop placement', async ({ page, isMobile }, info) => {
  test.skip(!isMobile, '手机工具抽屉')
  await page.goto(route)
  const original = await page.evaluate(() => localStorage.getItem('lingnet:session-tools:v2'))
  await page.getByRole('button', { name: '备忘', exact: true }).click()
  const memo = page.getByRole('complementary', { name: '备忘', exact: true })
  await memo.getByRole('button', { name: '添加卡片' }).click()
  await memo.getByRole('textbox', { name: '卡片正文' }).fill('手机工具草稿')
  const context = page.getByRole('complementary', { name: '会话上下文', exact: true })
  await page.getByRole('button', { name: '会话上下文', exact: true }).click()
  await expect(context).toBeVisible()
  await expect(memo).toBeHidden()
  await page.getByRole('button', { name: '备忘', exact: true }).click()
  await expect(memo.getByRole('textbox', { name: '卡片正文' })).toHaveValue('手机工具草稿')
  await page.screenshot({ path: info.outputPath('compact-docking.png'), animations: 'disabled' })
  await memo.getByRole('button', { name: '关闭面板' }).click()
  await expect(memo).toBeHidden()
  const sessions = page.getByRole('navigation', { name: '工作台工具' }).getByRole('button', { name: '会话列表', exact: true })
  await expect(sessions).toHaveText('会话列表')
  await sessions.click()
  await expect(sessions).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('complementary', { name: '会话列表' })).toBeVisible()
  await page.getByRole('button', { name: '关闭工具', exact: true }).click()
  await expect(page.getByRole('complementary', { name: '会话列表' })).toBeHidden()
  await expect(sessions).toBeFocused()
  expect(await page.evaluate(() => localStorage.getItem('lingnet:session-tools:v2'))).toBe(original)
})

