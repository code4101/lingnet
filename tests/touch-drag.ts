import type { Locator, Page } from '@playwright/test'

/** 手机浏览器没有原生 HTML5 拖放：用真实触摸事件按住状态徽标拖到目标行。 */
export async function dragTouch(page: Page, handle: Locator, target: Locator) {
  await handle.scrollIntoViewIfNeeded()
  const from = (await handle.boundingBox())!
  const to = (await target.boundingBox())!
  const x = from.x + from.width / 2
  const y = from.y + from.height / 2
  const client = await page.context().newCDPSession(page)
  try {
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    // 先越过拖动阈值，再落到目标行中心，让浏览器按拖动而不是滚动处理。
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 24 }] })
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove',
      touchPoints: [{ x: to.x + to.width / 2, y: to.y + to.height / 2 }] })
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally {
    await client.detach()
  }
}
