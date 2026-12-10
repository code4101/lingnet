import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('the board is opt-in per session, autosaves Markdown and previews Mermaid', async ({ page, baseURL, isMobile }, info) => {
  const session = { ai: 'codex', id: `board-${info.project.name}-${Date.now()}` } as const
  const api = createClient(`${baseURL}/api`)
  await api.send({ id: session.id, target: { draft: { ...session, folder: 'default', parent: null } }, text: '画板验收', files: [] })
  await expect.poll(async () => (await api.conversation(session)).messages.length).toBe(2)

  // 没有打开画板之前，会话不会创建画板记录，也不会给运行上下文注入 skill。
  const before = await api.sessionBoard(session)
  expect(before.configured).toBe(false)
  expect(before.content).toBe('')

  await page.goto('/#sessions/' + session.ai + '/' + session.id)
  const rail = isMobile ? page.getByRole('navigation', { name: '工作台工具' }) : page.getByRole('region', { name: '右侧工具区' })
  await rail.getByRole('button', { name: '画板', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '画板' })
  await expect(panel).toBeVisible()
  await expect(panel.getByRole('checkbox', { name: 'AI 共享' })).toBeChecked()

  // 默认是预览：空画板只给提示，双击才进入统一 Markdown 编辑器。
  const preview = panel.locator('.board-preview')
  await expect(preview.getByText('画板还是空的')).toBeVisible()
  await expect(panel.getByLabel('画板正文')).toHaveCount(0)
  await preview.dblclick()

  const editor = panel.getByLabel('画板正文')
  await editor.fill('# 架构\n\n```mermaid\nflowchart LR\n  用户 --> 画板 --> AI\n```')
  await expect.poll(async () => (await api.sessionBoard(session)).content).toContain('flowchart LR')

  const saved = await api.sessionBoard(session)
  expect(saved.configured).toBe(true)
  expect(saved.enabled).toBe(true)
  expect(saved.path).toContain('board')
  expect(saved.file).toContain('.lingnet')

  // 退出编辑回到预览，Mermaid 正常出图。
  await editor.press('Escape')
  await expect(panel.getByLabel('画板正文')).toHaveCount(0)
  await expect(panel.locator('.lingnet-mermaid').first()).toBeVisible({ timeout: 15_000 })
  await expect(panel.locator('.lingnet-mermaid svg').first()).toBeVisible({ timeout: 15_000 })
  await expect(panel.getByText('已保存')).toBeVisible()

  // 关掉 AI 共享只停止上下文注入，画板内容仍然保留；连续切换不被阻塞，最终以后一次为准。
  const share = panel.getByRole('checkbox', { name: 'AI 共享' })
  await share.uncheck()
  await share.check()
  await share.uncheck()
  await expect(panel.getByText('AI 共享已关闭')).toBeVisible()
  await expect.poll(async () => (await api.sessionBoard(session)).enabled).toBe(false)
  await expect.poll(async () => (await api.sessionBoard(session)).content).toContain('flowchart LR')

  await panel.getByRole('button', { name: '关闭面板' }).click()
  await expect(panel).toBeHidden()
})
