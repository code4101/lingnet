import { expect, test } from '@playwright/test'
import { claudeTakeoverFixtureAvailable, runClaudeTakeoverFixture } from './legacy-claude-takeover-fixture.ts'

test('migrated Claude Code checkpoint continues at the old public session link', async ({ page }) => {
  test.skip(!claudeTakeoverFixtureAvailable, 'requires the installed Claude Code CLI and the legacy Python fixture')
  test.setTimeout(75_000)
  await runClaudeTakeoverFixture(async (base, session, final) => {
    await page.goto(base + '/#sessions/claude-code/' + session)
    await expect(page.getByText('Claude 接管续接答复', { exact: true })).toBeVisible()
    const merged = page.getByRole('article').filter({ hasText: '在途接管的并入请求' })
    await expect(merged).toHaveCount(1)
    await expect(merged).toBeVisible()
    await page.goto(base + '/#sessions/claude-code/' + final)
    await expect(page.getByText('Claude 旧轮保存答复', { exact: true })).toBeVisible()
    await page.goto(base + '/#sessions/claude-code/archived-merge')
    await expect(page.getByText('等待结算的并入请求', { exact: true })).toBeVisible()
    await expect(page.getByText('旧版主轮先落盘的答复', { exact: true })).toBeVisible()
    await page.goto(base + '/#sessions/claude-code/archived-queued')
    await expect(page.getByText('首次投递答复', { exact: true })).toBeVisible()
    await page.goto('about:blank')
  })
})
