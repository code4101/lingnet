import { expect, test } from '@playwright/test'
import { codexTakeoverFixtureAvailable, runCodexTakeoverFixture } from './legacy-codex-takeover-fixture.ts'

test('migrated Codex checkpoints keep original session links and expose their replies', async ({ page }) => {
  test.skip(!codexTakeoverFixtureAvailable, 'requires the installed Codex CLI')
  test.setTimeout(75_000)
  await runCodexTakeoverFixture(async (base, final, resumed) => {
    await page.goto(base + '/#sessions/codex/' + final)
    await expect(page.getByText('旧版已保存答复', { exact: true })).toBeVisible()
    await page.goto(base + '/#sessions/codex/' + resumed)
    await expect(page.getByText('接管续接答复', { exact: true })).toBeVisible()
    await page.goto('about:blank')
  })
})
