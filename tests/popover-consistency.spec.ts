import { expect, test, type Locator } from '@playwright/test'

const route = '/#sessions/codex/workbench'

async function metrics(popup: Locator) {
  return popup.evaluate(node => {
    const style = getComputedStyle(node)
    const row = [...node.querySelectorAll<HTMLElement>('button')].find(button => button.offsetParent !== null)!
    const rowStyle = getComputedStyle(row)
    return { padding: style.padding, radius: style.borderRadius, shadow: style.boxShadow, z: style.zIndex,
      rowHeight: row.getBoundingClientRect().height, rowPadding: rowStyle.padding,
      rowRadius: rowStyle.borderRadius, rowFont: rowStyle.fontSize }
  })
}

async function expectUnified(popup: Locator, phone: boolean) {
  await expect(popup).toBeVisible()
  const value = await metrics(popup)
  expect(value).toMatchObject({ padding: '4px', radius: '8px', z: '15', rowPadding: '7px 16px 7px 8px', rowRadius: '0px', rowFont: '13px' })
  expect(value.rowHeight).toBeGreaterThanOrEqual(phone ? 40 : 34)
}

test('every button dropdown shares the supplier popup panel and row metrics', async ({ page, isMobile }) => {
  await page.goto(route)
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible()
  const press = (locator: Locator) => isMobile ? locator.tap() : locator.click()

  const composerTrigger = (label: string) => page.locator('.composer-options > summary').and(page.getByLabel(label, { exact: true }))
  const shadows: string[] = []
  // 文件、草图和队列项都收进加号下拉；其余按钮弹层共用同一外形。
  for (const label of ['添加']) {
    const trigger = composerTrigger(label)
    await press(trigger)
    const popup = page.locator('.composer-options[open] > .composer-popover')
    await expectUnified(popup, isMobile)
    shadows.push((await metrics(popup)).shadow)
    const [triggerBox, popupBox] = await Promise.all([trigger.boundingBox(), popup.boundingBox()])
    expect(popupBox!.y + popupBox!.height).toBeLessThanOrEqual(triggerBox!.y + 1)
    await press(trigger)
    await expect(popup).toHaveCount(0)
  }

  // 设置型弹层（提问偏好）没有菜单行，但卡片外形仍与供应弹层一致。
  const turnStyle = composerTrigger('提问偏好')
  await press(turnStyle)
  shadows.push((await metrics(page.locator('.composer-options[open] > .composer-popover'))).shadow)
  await press(turnStyle)

  // 模型、思考强度等下拉触发器也走同一套弹层。
  const model = page.locator('.composer-runtime > .composer-select[aria-label="会话模型"]')
  await press(model)
  const modelPopup = page.locator('.composer-popover')
  await expectUnified(modelPopup, isMobile)
  shadows.push((await metrics(modelPopup)).shadow)
  await press(model)
  await expect(modelPopup).toHaveCount(0)

  // 会话菜单复用同一外形：桌面右键会话行，触屏用工具栏「会话操作」。
  if (isMobile) await press(page.getByRole('button', { name: '会话操作', exact: true }))
  else await page.locator('.session-row .session-link').first().click({ button: 'right' })
  const sessionMenu = page.locator('.context.message-menu')
  await expectUnified(sessionMenu, isMobile)
  shadows.push((await metrics(sessionMenu)).shadow)
  await page.keyboard.press('Escape')
  await expect(sessionMenu).toHaveCount(0)

  if (isMobile) await press(page.getByRole('button', { name: '会话列表', exact: true }))
  await press(page.locator('.new-session-arrow').first())
  const sessionTypeMenu = page.locator('.new-session-menu')
  await expectUnified(sessionTypeMenu, isMobile)
  shadows.push((await metrics(sessionTypeMenu)).shadow)
  expect(new Set(shadows).size).toBe(1)
})
