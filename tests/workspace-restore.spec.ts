import { expect, test } from '@playwright/test'
import { createClient } from '../src/client.ts'

test('reloading the default workspace restores the last opened session', async ({ page, isMobile }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`恢复位置-${info.project.name}`, 'codex')
  const id = `restore-${info.project.name}-${info.repeatEachIndex}`
  const prompt = '刷新后回到这个会话'
  try {
    await api.send({ id, target: { draft: { ai: 'codex', id, folder: folder.id, parent: null } }, text: prompt, files: [] })
    await page.goto('/#sessions')
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const row = sidebar.getByRole('link', { name: /刷新后回到这个会话/ })
    await row.click()
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${id}$`))
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(row).toHaveAttribute('aria-current', 'page')

    // 宿主刷新会把 iframe 重新落到默认入口；上次位置应从本地记录恢复。
    await page.evaluate(() => history.replaceState(null, '', '#sessions'))
    await page.reload()
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${id}$`))
    if (isMobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    await expect(row).toHaveAttribute('aria-current', 'page')
    await expect(page.locator('.user-text', { hasText: prompt })).toBeVisible()
  } finally {
    await api.removeFolder(folder.id)
  }
})

test('a session deep link is remembered for the next default load', async ({ page }, info) => {
  await page.goto('/')
  const api = createClient(new URL('/api', page.url()).href)
  const folder = await api.createFolder(`深链接恢复-${info.project.name}`, 'codex')
  const id = `deep-link-${info.project.name}-${info.repeatEachIndex}`
  try {
    await api.send({ id, target: { draft: { ai: 'codex', id, folder: folder.id, parent: null } }, text: '深链接进入的会话', files: [] })
    await page.goto(`/#sessions/codex/${id}`)
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${id}$`))

    await page.evaluate(() => history.replaceState(null, '', '#sessions'))
    await page.reload()
    await expect(page).toHaveURL(new RegExp(`#sessions/codex/${id}$`))
  } finally {
    await api.removeFolder(folder.id)
  }
})