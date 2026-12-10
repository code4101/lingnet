import { expect, test } from '@playwright/test'

test('a guide message is shown where the live reply was interrupted', async ({ page }) => {
  const target = { ai: 'codex', id: 'steer-order' } as const
  const session = { ...target, name: '引导位置', folder: 'fixture', parent: null, updatedAt: 1000,
    status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const now = Date.now()
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', sessions: [session],
    folders: [{ id: 'fixture', name: '引导验收', harness: 'codex', color: '#7989a1', writable: true }] } }))
  await page.route('**/api/sessions/codex/steer-order', route => route.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [],
    messages: [
      { role: 'user', id: 'question', text: '原请求', createdAt: now },
      { role: 'assistant', id: 'partial', text: '中断前的输出', createdAt: now + 1 },
      { role: 'user', id: 'guide', text: '中途引导', createdAt: now + 2 },
    ],
    // textBase 指向引导送达时的正文长度：之前的部分已经是独立消息，实时回复只接在后面。
    turn: { id: 'active', replyId: 'live-reply', phase: 'working', text: '中断前的输出引导后的输出', textBase: '中断前的输出'.length },
  } }))
  await page.goto('/#sessions/codex/steer-order')
  const partial = page.locator('#message-partial')
  const guide = page.locator('#message-guide')
  const live = page.locator('#message-live-reply')
  await expect(partial).toContainText('中断前的输出')
  await expect(guide).toContainText('中途引导')
  await expect(live).toContainText('引导后的输出')
  await expect(live).not.toContainText('中断前的输出')
  const order = await page.locator('.message-scroll article.message').evaluateAll(nodes => nodes.map(node => node.id))
  expect(order).toEqual(['message-question', 'message-partial', 'message-guide', 'message-live-reply'])
})

test('the live process after a guide is shown after the guide, not under the original question', async ({ page }) => {
  const target = { ai: 'codex', id: 'steer-order-trace' } as const
  const session = { ...target, name: '引导位置', folder: 'fixture', parent: null, updatedAt: 1000,
    status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const now = Date.now()
  const consumed = '中断前的输出'
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', sessions: [session],
    folders: [{ id: 'fixture', name: '引导验收', harness: 'codex', color: '#7989a1', writable: true }] } }))
  await page.route('**/api/sessions/codex/steer-order-trace', route => route.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [],
    messages: [
      { role: 'user', id: 'question', text: '原请求', createdAt: now },
      { role: 'assistant', id: 'partial', text: consumed, createdAt: now + 1 },
      { role: 'user', id: 'guide', text: '中途引导', createdAt: now + 2 },
    ],
    // 过程记录里保留整轮正文；textBase 之前的段已作为独立消息展示，实时容器只接引导之后。
    turn: { id: 'active', replyId: 'live-reply', phase: 'working', text: consumed + '引导后的输出',
      textBase: consumed.length, trace: [
        { kind: 'text', text: consumed, at: now },
        { kind: 'text', text: '引导后的输出', at: now + 1 },
      ] },
  } }))
  await page.goto('/#sessions/codex/steer-order-trace')
  const partial = page.locator('#message-partial')
  const guide = page.locator('#message-guide')
  const live = page.getByRole('group', { name: '执行记录' }).last()
  await expect(live).toContainText('引导后的输出')
  await expect(live).not.toContainText(consumed)
  const order = await page.locator('.message-scroll article.message').evaluateAll(nodes => nodes.map(node => node.id))
  expect(order).toEqual(['message-question', 'message-partial', 'message-guide', 'message-live-reply'])
})
