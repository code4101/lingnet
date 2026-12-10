import { expect, test } from '@playwright/test'
import type { ChatMessage, Session } from '../src/domain.ts'

const at = (turn: number) => new Date(2026, 10, 30, 9, turn).getTime()
const reply = (number: number) => Array.from({ length: 26 }, (_, index) => `回复 ${number} 第 ${index} 段。用于撑高会话，核对切换后是否落在真正底部。`).join('\n\n')

function fixture(id: string, name: string, image = false) {
  const session: Session = { id, ai: 'codex', name, folder: 'default', parent: null,
    updatedAt: at(9), status: 'idle', archived: false, memoCount: 0, queueCount: 0 }
  const messages: ChatMessage[] = [1, 2, 3, 4, 5, 6].flatMap(number => [
    { id: `${id}-q${number}`, role: 'user', text: `${name} 提问 ${number}`, createdAt: at(number) },
    { id: `${id}-a${number}`, role: 'assistant', text: reply(number) + (image && number === 6 ? '\n\n![晚到图片](/late-growth.svg)' : ''),
      createdAt: at(number) + 1000 },
  ])
  return { session, messages }
}

test('switching between long sessions lands on the final reply after late layout growth', async ({ page }) => {
  await page.route('**/late-growth.svg', async route => {
    await new Promise(resolve => setTimeout(resolve, 350))
    await route.fulfill({ contentType: 'image/svg+xml', headers: { 'cache-control': 'no-store' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="480"><rect width="600" height="480" fill="#334"/></svg>' })
  })
  const first = fixture('scroll-a', '滚动会话甲', true)
  const second = fixture('scroll-b', '滚动会话乙', true)
  for (const item of [first, second]) {
    await page.route(`**/api/sessions/codex/${item.session.id}`, route => route.fulfill({ json: {
      session: item.session, messages: item.messages, nextBefore: null, queue: [], memos: [], excerpts: [], agents: [],
    } }))
  }

  const scroller = page.locator('.message-scroll')
  const bottomGap = () => scroller.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)
  const waitForImage = async (id: string) => {
    const image = page.locator(`#message-${id} img[alt="晚到图片"]`)
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalHeight)).toBe(480)
  }
  const waitForBottom = async (id: string, name: string) => {
    await expect(page.getByRole('heading', { name })).toBeVisible()
    await waitForImage(id)
    await expect.poll(bottomGap).toBeLessThan(5)
    await expect(page.locator(`#message-${id}`)).toBeInViewport()
  }

  await page.goto('/#sessions/codex/scroll-a')
  await waitForBottom('scroll-a-a6', '滚动会话甲')

  await page.evaluate(() => { location.hash = '#sessions/codex/scroll-b' })
  await waitForBottom('scroll-b-a6', '滚动会话乙')

  await page.evaluate(() => { location.hash = '#sessions/codex/scroll-a' })
  await waitForBottom('scroll-a-a6', '滚动会话甲')
})
