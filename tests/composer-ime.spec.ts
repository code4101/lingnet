import { expect, test } from '@playwright/test'

test('图片标识在输入法组合期间保持成块，不再闪烁', async ({ page, isMobile }) => {
  test.skip(isMobile, '组合事件由桌面输入法触发')
  await page.goto('/#sessions/codex/workbench')
  const editor = page.getByRole('textbox', { name: '消息' })
  await editor.click()
  await editor.fill('看图 [Image #1] 继续')

  const block = page.locator('.composer-image-block')
  const mirror = page.locator('.composer-mirror')
  await expect(block).toBeVisible()
  // 图片标识的文字由输入框绘制，镜像层只保留底色和描边。
  const style = () => editor.evaluate(element => ({
    text: getComputedStyle(element).color,
    mirror: getComputedStyle(document.querySelector('.composer-mirror')!).color,
    block: getComputedStyle(document.querySelector('.composer-image-block')!).backgroundColor,
    blockText: getComputedStyle(document.querySelector('.composer-image-block')!).color,
  }))
  const before = await style()
  expect(before.text).toBe('rgb(24, 36, 55)')
  expect(before.mirror).toBe('rgba(0, 0, 0, 0)')
  expect(before.block).not.toBe('rgba(0, 0, 0, 0)')
  expect(before.blockText).toBe('rgba(0, 0, 0, 0)')

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })

  // 正文和候选字始终由输入框原生绘制；组合开始、结束都不需要切换两层文字，避免闪烁和错位。
  await expect(mirror).toBeVisible()
  await expect(block).toBeVisible()
  expect(await style()).toEqual(before)

  await page.keyboard.insertText('你好')
  await expect(block).toBeVisible()
  expect(await style()).toEqual(before)
})

test('正文、光标和选区由输入框同一层绘制', async ({ page }) => {
  await page.goto('/#sessions/codex/workbench')
  const editor = page.locator('.composer-input textarea')
  const mirror = page.locator('.composer-mirror')
  const text = '理论上这游戏应该还有炼虚境界，我还没玩到，不确定情况。和境界直接相关，炼气是70灵石，之后依次是120、200、300、化神？待确定。'
  await editor.fill(text)
  await editor.focus()
  await page.keyboard.press('Control+A')

  // 镜像层只负责图片标识的底色；如果它再绘制正文，换行或字体度量稍有差异就会让光标和选区错位。
  await expect(editor).toHaveCSS('color', 'rgb(24, 36, 55)')
  await expect(mirror).toHaveCSS('color', 'rgba(0, 0, 0, 0)')
  expect(await editor.evaluate(element => {
    const field = element as HTMLTextAreaElement
    return [field.selectionStart, field.selectionEnd]
  })).toEqual([0, text.length])
})
