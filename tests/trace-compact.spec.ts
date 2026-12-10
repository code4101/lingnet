import { expect, test } from '@playwright/test'

test('a running turn summarizes repeated thinking and tool batches until expanded', async ({ page }, info) => {
  const target = { ai: 'codex', id: 'trace-compact' } as const
  const session = { ...target, name: '过程收束', folder: 'fixture', parent: null, updatedAt: 1000,
    status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const now = Date.now()
  const activity = ['c1', 'c2', 'c3', 'c4'].map(id => ({ id, name: 'Bash', status: 'completed' }))
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', sessions: [session],
    folders: [{ id: 'fixture', name: '过程收束', harness: 'codex', color: '#7989a1', writable: true }] } }))
  await page.route('**/api/sessions/codex/trace-compact', route => route.fulfill({ json: {
    session, queue: [], memos: [], excerpts: [],
    messages: [{ role: 'user', id: 'q', text: '检查项目', createdAt: now, activity }],
    turn: { id: 'q', replyId: 'reply', phase: 'working', text: '正在回答', trace: [
      { kind: 'thinking', text: '先分析', at: now },
      { kind: 'tools', ids: ['c1', 'c2'], at: now + 1 },
      { kind: 'thinking', text: '再检查', at: now + 2 },
      { kind: 'tools', ids: ['c3', 'c4'], at: now + 3 },
      { kind: 'text', text: '正在回答', at: now + 4 },
    ] },
  } }))
  await page.goto('/#sessions/codex/trace-compact')
  const process = page.getByRole('group', { name: '执行记录' })
  const summary = process.getByRole('button', { name: '展开处理过程' })
  await expect(summary).toContainText('思考 2 次')
  await expect(summary).toContainText('已运行 4 条命令')
  await expect(process.getByText('正在回答', { exact: true })).toBeVisible()
  // 当前正文之后的旧思考与工具批次不再逐行铺开。
  await expect(process.locator('.trace-thinking')).toHaveCount(0)
  await expect(process.locator('.execution-group')).toHaveCount(0)

  await summary.click()
  await expect(process.locator('.trace-thinking')).toHaveCount(2)
  await expect(process.locator('.execution-group')).toHaveCount(2)
  await page.screenshot({ path: info.outputPath('trace-compact.png'), animations: 'disabled' })
})
