import { expect, type Locator } from '@playwright/test'

/**
 * 底栏下拉是按钮 + 自绘列表（原生 select 在安卓会弹系统单选弹窗）：
 * 点开触发器，再按选中项的值点击，代替 selectOption。
 */
export async function chooseComposerOption(trigger: Locator, value: string) {
  const page = trigger.page()
  const label = await trigger.getAttribute('aria-label')
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const list = label ? page.getByRole('listbox', { name: label, exact: true }) : page.getByRole('listbox')
  await list.locator(`[role="option"][data-value="${value}"]`).click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  // 值的变化按场景各不相同（有的走异步接口，有的选完连控件一起消失），由调用方断言。
}

/** 打开下拉只为了看选项（比如确认某项不可用），看完按 Esc 收起。 */
export async function openComposerList(trigger: Locator) {
  const label = await trigger.getAttribute('aria-label')
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  return label ? trigger.page().getByRole('listbox', { name: label, exact: true }) : trigger.page().getByRole('listbox')
}
