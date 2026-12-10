import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('branching from a message shows a dashed draft node and sends the prior context', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`分支树-${info.project.name}`, 'codex')
  const target = { ai: 'codex', id: `branch-ui-${info.project.name}-${info.repeatEachIndex}` } as const
  try {
    await api.send({ id: 'branch-first', target: { draft: { ...target, folder: folder.id, parent: null } }, text: '第一问', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
    await api.send({ id: 'branch-second', target: { session: target }, text: '第二问', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(4)
    const second = (await api.conversation(target)).messages.find(message => message.text === '第二问')!

    await page.goto(`/#sessions/codex/${target.id}`)
    const article = page.locator('article.message.user', { hasText: '第二问' })
    await article.locator('.user-text').click({ button: 'right' })
    await page.getByRole('menu', { name: '消息操作' }).getByRole('menuitem', { name: '从此条消息分支' }).click()
    const origin = page.locator('.branch-origin')
    await expect(origin).toContainText('新分支')
    await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()

    await origin.getByRole('button', { name: /第一问/ }).click()
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${target.id}$`))
    const node = page.locator('.prompt-rail-branch')
    await expect(node).toHaveCount(1)
    await expect(node).toHaveAttribute('data-draft', 'true')
    await node.click()
    await expect(origin).toContainText('新分支')

    await page.getByRole('textbox', { name: '消息' }).fill('分支问题')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => (await api.overview()).sessions.some(session =>
      session.parent?.id === target.id && session.branchMessage === second.id)).toBe(true)
    const branch = (await api.overview()).sessions.find(session =>
      session.parent?.id === target.id && session.branchMessage === second.id)!
    const conversation = await api.conversation({ ai: branch.ai, id: branch.id })
    expect(conversation.messages[0]?.attachments?.some(file => file.name === '分支上下文.md')).toBe(true)

    await page.goto(`/#sessions/codex/${branch.id}`)
    await expect(page.locator('.branch-origin')).toContainText('分支自')
    const prompt = page.locator('article.message.user .user-text').first()
    await expect(prompt).toContainText('分支问题')
    await expect(prompt).not.toContainText('【分支】')
  } finally {
    await api.removeFolder(folder.id)
  }
})
