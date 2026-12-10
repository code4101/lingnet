import { expect, test } from '@playwright/test'

import { rollbackImageFile } from './native-candidate-fixture.ts'

const png = rollbackImageFile.bytes.toString('base64')

test('side questions keep a separate composer, follow-up, and reset in the browser', async ({ page }, info) => {
  const questions: { question: string; sideId?: string; images: string[] }[] = []
  const closed: string[] = []
  await page.addInitScript(() => {
    if (!localStorage.getItem('lingnet:btw:local')) localStorage.setItem('lingnet:btw:local', JSON.stringify({
      'codex/workbench': [{ id: 'old-side', question: '旧旁问记录', answer: '旧旁问答复', askedAt: 1795800000000 }],
    }))
  })
  await page.route('**/api/sessions/codex/workbench', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), sideAvailable: true } })
  })
  await page.route('**/api/sessions/codex/workbench/side-questions', async route => {
    questions.push(route.request().postDataJSON())
    await route.fulfill({ json: { answer: '旁问答复 ' + questions.length, sideId: 'isolated-branch', durationMs: 24 } })
  })
  await page.route('**/api/sessions/codex/workbench/side-questions/*', async route => {
    expect(route.request().method()).toBe('DELETE')
    closed.push(route.request().url().split('/').at(-1)!)
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/#sessions/codex/workbench')
  const draft = page.getByRole('textbox', { name: '消息', exact: true })
  await draft.fill('独立保留的主会话草稿')
  await page.getByRole('button', { name: '旁问', exact: true }).click()
  const panel = page.getByRole('complementary', { name: '旁问', exact: true })
  await expect(panel.getByText('旧旁问答复')).toBeVisible()
  await panel.locator('input[type=file]').setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
  await expect(panel.getByRole('img', { name: '待发送图片 1' })).toBeVisible()
  const editor = panel.getByRole('textbox', { name: '旁问内容' })
  await editor.fill('第一条旁问')
  await editor.press('Enter')
  await expect(panel.getByText('旁问答复 1', { exact: true })).toBeVisible()
  expect(questions[0]).toEqual({ question: '第一条旁问', images: [png] })
  await panel.getByRole('button', { name: '关闭旁问' }).click()
  await expect(panel).toBeHidden()
  await expect(draft).toHaveValue('独立保留的主会话草稿')
  await expect(page.getByText('旁问答复 1', { exact: true })).toBeHidden()
  await page.reload()
  await page.getByRole('button', { name: '旁问', exact: true }).click()
  await expect(panel.getByText('旁问答复 1', { exact: true })).toBeVisible()
  await expect(panel.getByText('图片 ×1', { exact: true })).toBeVisible()
  await editor.fill('第二条旁问')
  await panel.getByRole('button', { name: '发送旁问' }).click()
  await expect(panel.getByText('旁问答复 2', { exact: true })).toBeVisible()
  expect(questions[1]).toEqual({ question: '第二条旁问', images: [], sideId: 'isolated-branch' })
  await page.screenshot({ path: info.outputPath('side-questions.png'), animations: 'disabled' })
  const first = panel.getByRole('article').filter({ hasText: '第一条旁问' })
  await first.getByRole('button', { name: '移除此条旁问' }).click()
  await expect(first).toHaveCount(0)
  expect(closed).toEqual([])
  await panel.getByRole('button', { name: '重新开始' }).click()
  await expect(panel.getByRole('article')).toHaveCount(0)
  expect(closed).toEqual(['isolated-branch'])
  await editor.fill('分支已重启')
  await panel.getByRole('button', { name: '发送旁问' }).click()
  await expect(panel.getByText('旁问答复 3', { exact: true })).toBeVisible()
  expect(questions[2]).toEqual({ question: '分支已重启', images: [] })
})

