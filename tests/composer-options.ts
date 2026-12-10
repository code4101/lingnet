import type { Page } from '@playwright/test'

export async function openComposerOptions(page: Page, name: string | RegExp) {
  const trigger = page.locator('.composer-options > summary').and(page.getByLabel(name, { exact: true }))
  if (!await trigger.evaluate(summary => (summary.parentElement as HTMLDetailsElement).open)) await trigger.click()
}
