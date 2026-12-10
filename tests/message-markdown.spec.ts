import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import type { WorkspaceEvent } from '../src/client.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdsAAAAASUVORK5CYII=', 'base64')

test('the shared transcript renderer retains settled file actions while streaming formulas, diagrams and code', async ({ page, context }) => {
  test.skip(!existsSync('../codeyun/frontend/src/components/rich-text/LingnetMarkdownContent.tsx'),
    'The shared CodeYun renderer is not in this checkout')
  const target = { ai: 'codex', id: 'rich-transcript' } as const
  const session = { ...target, name: '会话正文渲染', folder: 'fixture', parent: null, updatedAt: 1000,
    status: 'busy', archived: false, memoCount: 0, queueCount: 0 }
  const first = '**流式首段**\n\n公式 $x^2$\n\n```mermaid\nflowchart LR\n A[发起] --> B[完成]\n```'
  const reply = [
    '中文**强调**继续',
    '![本机图片][photo]',
    '[photo]: file:///home/demo/reports/one.png',
    '[**PDF 预览**](file:///home/demo/reports/one.pdf)',
    '`/home/demo/reports/summary.txt`',
    '[允许的本机报告](http://127.0.0.1:1950/reports/run?q=1#details)',
    '[无权限路由](http://127.0.0.1:1950/api/status)',
    '<a href="#proof" data-lingnet-resource="external-widget">普通链接</a>',
    '```mermaid\nflowchart LR\n X[旧步骤] --> Y[旧结果]\n```',
  ].join('\n\n')
  const now = Date.now()
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.addInitScript(() => {
    const windows = window as typeof window & { emitMarkdown?: (event: WorkspaceEvent) => void }
    class FixtureStream {
      onmessage?: (message: MessageEvent<string>) => void
      onopen?: () => void
      constructor() {
        windows.emitMarkdown = event => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }))
        setTimeout(() => this.onopen?.(), 0)
      }
      close() { delete windows.emitMarkdown }
    }
    Object.defineProperty(window, 'EventSource', { value: FixtureStream })
  })
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'demo', sessions: [session],
    folders: [{ id: 'fixture', name: '渲染验收', harness: 'codex', color: '#7989a1', writable: true }],
    documentRoots: ['/home/demo/reports'], replyWebRoutes: [{ source: 'http://127.0.0.1:1950', from: '/reports', to: '/published', images: true }],
  } }))
  await page.route('**/api/sessions/codex/rich-transcript', route => route.fulfill({ json: { session, queue: [], memos: [], excerpts: [],
    messages: [{ role: 'assistant', id: 'saved', text: reply, createdAt: now },
      { role: 'assistant', id: 'linked', createdAt: now + 1,
        text: '[![报告封面](file:///home/demo/reports/one.png)](file:///home/demo/reports/nested.pdf)' }],
    turn: { id: 'active', phase: 'working', text: first },
  } }))
  let available = false
  let attemptedReads = 0
  await page.route('**/api/sessions/codex/rich-transcript/reply-files?*', async route => {
    const params = new URL(route.request().url()).searchParams
    expect(['saved', 'linked']).toContain(params.get('message'))
    if (params.get('view') === 'image') {
      expect(params.get('path')).toBe('/home/demo/reports/one.png')
      if (params.get('message') === 'saved') attemptedReads++
      return available || params.get('message') === 'linked'
        ? route.fulfill({ contentType: 'image/png', body: png }) : route.fulfill({ status: 404 })
    }
    return route.fulfill({ contentType: 'text/plain', body: '已验证' })
  })
  await page.goto('/#sessions/codex/rich-transcript')
  const historical = page.locator('#message-saved .lingnet-react-markdown')
  await expect(historical.locator('strong').first()).toHaveText('强调')
  const retry = historical.getByRole('button', { name: /本机图片.*点击重试/ })
  await expect(retry).toBeVisible()
  expect(attemptedReads).toBe(1)
  available = true
  await retry.click()
  const picture = historical.getByRole('img', { name: '本机图片' })
  const archivedDiagram = historical.getByRole('img', { name: 'Mermaid 图表' })
  await expect.poll(() => picture.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1)
  expect(attemptedReads).toBe(2)
  await expect(archivedDiagram).toBeVisible({ timeout: 15000 })
  await expect(archivedDiagram.locator('svg')).toBeVisible()
  await picture.evaluate(element => { element.setAttribute('data-image-test', 'same-element') })
  await picture.click()
  const viewer = page.getByRole('dialog', { name: '消息原图' })
  await expect(viewer).toBeVisible()
  await expect(viewer.getByRole('button', { name: '下一张' })).toHaveCount(0)
  await viewer.getByRole('button', { name: '关闭原图', exact: true }).click()
  await archivedDiagram.click()
  await expect(viewer).toHaveCount(0)
  const pdf = historical.getByRole('link', { name: 'PDF 预览', exact: true })
  await expect(pdf.locator('strong')).toHaveText('PDF 预览')
  await expect(pdf).toHaveAttribute('href', /view=preview#view=Fit&navpanes=0$/)
  await expect(historical.getByRole('link', { name: '下载 one.pdf' })).toHaveAttribute('href', /view=download$/)
  await expect(historical.getByRole('link', { name: '/home/demo/reports/summary.txt' })).toHaveAttribute('href', /view=preview$/)
  await expect(historical.getByRole('link', { name: '允许的本机报告' })).toHaveAttribute('href', '/published/run?q=1#details')
  await expect(historical.getByRole('link', { name: '无权限路由' })).toHaveCount(0)
  await expect(historical.getByRole('link', { name: '普通链接' })).not.toHaveAttribute('target')
  await expect(historical.locator('[data-lingnet-resource]')).toHaveCount(0)
  const linked = page.locator('#message-linked .lingnet-react-markdown')
  const cover = linked.getByRole('link', { name: '报告封面' })
  await expect(cover).toHaveAttribute('href', /view=preview#view=Fit&navpanes=0$/)
  await expect(cover.getByRole('img', { name: '报告封面' })).toBeVisible()
  await expect(cover.locator('a')).toHaveCount(0)
  await expect(linked.getByRole('link', { name: '下载 nested.pdf' })).toHaveAttribute('href', /view=download$/)

  const live = page.locator('.lingnet-react-markdown[data-live=true]')
  const firstParagraph = live.locator('strong')
  await expect(firstParagraph).toHaveText('流式首段')
  await firstParagraph.evaluate(element => { element.setAttribute('data-paragraph-test', 'same-element') })
  await expect(live.locator('.katex')).toBeVisible()
  await expect(live.getByRole('img', { name: 'Mermaid 图表' })).toHaveCount(0)
  await expect(live.locator('pre')).toContainText('flowchart LR')
  await page.evaluate(event => {
    const windows = window as typeof window & { emitMarkdown: (event: WorkspaceEvent) => void }
    windows.emitMarkdown(event)
  }, { type: 'delta', target, turnId: 'active', offset: first.length, text: '\n\n```ts\nconst proof = true\n```' } as WorkspaceEvent)
  const diagram = live.getByRole('img', { name: 'Mermaid 图表' })
  await expect(diagram).toBeVisible({ timeout: 15000 })
  await expect(diagram.locator('svg')).toBeVisible()
  await expect(firstParagraph).toHaveAttribute('data-paragraph-test', 'same-element')
  await expect(picture).toHaveAttribute('data-image-test', 'same-element')
  await live.getByRole('button', { name: '折叠代码' }).click()
  await expect(live.locator('.lingnet-code-block pre')).toHaveCount(0)
  await live.getByRole('button', { name: '展开代码' }).click()
  await live.getByRole('button', { name: '复制代码' }).click()
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe('const proof = true')
})
