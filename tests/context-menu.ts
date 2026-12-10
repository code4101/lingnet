import { expect, type FrameLocator, type Locator, type Page } from '@playwright/test'

export async function openContext(page: Page, target: Locator, menu: Locator, mobile: boolean, position?: { x: number; y: number }) {
  if (!mobile) {
    await target.click({ button: 'right', position })
    await expect(menu).toBeVisible()
    return
  }
  await target.scrollIntoViewIfNeeded()
  const box = (await target.boundingBox())!
  const touch = await page.context().newCDPSession(page)
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
      touchPoints: [{ x: box.x + (position?.x ?? 12), y: box.y + (position?.y ?? box.height / 2) }] })
    try { await expect(menu).toBeVisible() }
    finally { await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) }
  } finally { await touch.detach() }
}

/** 切换自动/归档等低频视图：它们收在标题栏“更多会话分类”菜单里。 */
export async function chooseSidebarCategory(page: Page, name: '自动' | '归档', mobile = false, frame?: FrameLocator) {
  const scope = frame ?? page
  const sidebar = scope.getByRole('complementary', { name: '会话列表' })
  if (mobile && !(await sidebar.isVisible())) await scope.getByRole('button', { name: '会话列表', exact: true }).click()
  await sidebar.getByRole('button', { name: /^更多会话分类/ }).click()
  await scope.getByRole('menu', { name: '更多会话分类' }).getByRole('menuitemradio', { name, exact: true }).click()
}

/** 打开侧栏空白处菜单；窄屏先展开会话列表，宿主预演可传入 iframe 作用域。 */
export async function openSidebarMenu(page: Page, mobile: boolean, frame?: FrameLocator) {
  const scope = frame ?? page
  const sidebar = scope.getByRole('complementary', { name: '会话列表' })
  if (mobile && !(await sidebar.isVisible())) await scope.getByRole('button', { name: '会话列表', exact: true }).click()
  const menu = scope.getByRole('menu', { name: '会话侧栏菜单' })
  await openContext(page, sidebar.locator('.group-scroll'), menu, mobile, { x: 2, y: 4 })
  return menu
}

/** 会话栏配置从“会话”标题右键菜单进入，底部不再保留常驻按钮。 */
export async function openSidebarSettings(page: Page, mobile = false,
  sidebar = page.getByRole('complementary', { name: '会话列表' })) {
  if (mobile && !(await sidebar.isVisible())) await page.getByRole('button', { name: '会话列表', exact: true }).click()
  const menu = page.getByRole('menu', { name: '会话栏菜单' })
  await openContext(page, sidebar.locator('.side-title'), menu, mobile)
  await menu.getByRole('menuitem', { name: '配置', exact: true }).click()
  return page.getByRole('dialog', { name: '会话栏设置' })
}

/** 分组设置统一收在右键菜单最下方的“设置”项，不在分组头上常驻按钮。 */
export async function openFolderSettings(page: Page, group: Locator, mobile: boolean) {
  const menu = page.getByRole('menu', { name: '分组菜单' })
  await openContext(page, group.locator('.group-name'), menu, mobile)
  await menu.getByRole('menuitem', { name: '设置', exact: true }).click()
  return page.getByRole('dialog', { name: '分组设置' })
}
