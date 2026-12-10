import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'
import type { SessionRef } from '../src/domain.ts'

test('local reply files are previewable during the run and retain the same image and URL after saving', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-live-files-'))
  const root = realpathSync(scratch.path)
  const data = join(root, 'data')
  const share = join(root, 'share')
  const gate = join(root, 'release')
  mkdirSync(data)
  mkdirSync(share)
  const document = (parent: string, name: string) => join(parent, name).replaceAll('\\', '/')
  const image = document(share, '流式图片.png')
  const note = document(share, '流式说明.txt')
  const unreferenced = document(share, '不可见.txt')
  const outside = document(root, '外部.txt')
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
  writeFileSync(image, imageBytes)
  for (const path of [note, unreferenced, outside]) writeFileSync(path, '文件仅供测试')
  const text = [`![流式现场图](${encodeURI(image)})`, `[流式说明](${encodeURI(note)})`,
    `[外部文件](${encodeURI(outside)})`].join('\n\n')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0',
    LINGNET_DATA_DIR: data, LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: data,
    LINGNET_DOCUMENT_ROOTS: JSON.stringify([share]), LINGNET_CODEX_EXECUTABLE: resolve('tests/native-fixture.mjs'),
    LINGNET_CODEX_ENV_SCOPED_TEST_TOKEN: 'scoped', LINGNET_CODEX_ENV_REPLY_FILES: JSON.stringify({ gate, text }),
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
  } })
  const exited = once(server, 'close')
  const output = createInterface({ input: server.stdout })
  try {
    let port: string | undefined
    for await (const line of output) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(`${base}/api`)
    const target = { ai: 'codex', id: 'live-file-preview' } as const
    await api.send({ id: 'stream-request', text: '验证', files: [],
      target: { draft: { ...target, folder: 'default', parent: null } } })
    const imageRequests: string[] = []
    page.on('request', request => {
      if (request.resourceType() === 'image' && request.url().includes('/reply-files?')) imageRequests.push(request.url())
    })
    await page.goto(`${base}/#sessions/codex/${target.id}`)
    const thumbnail = page.getByRole('img', { name: '流式现场图' })
    await expect.poll(() => thumbnail.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(20)
    await expect(page.getByRole('status').filter({ hasText: '回复中' })).toBeVisible()
    const src = (await thumbnail.getAttribute('src'))!
    const originalImage = await thumbnail.elementHandle()
    const conversation = await api.conversation(target)
    const replyId = new URL(src, base).searchParams.get('message')
    expect(replyId).toBe(conversation.turn?.replyId)
    expect(replyId).not.toBe(conversation.turn?.id)
    const get = (path: string, message = replyId!, session: SessionRef = target) => page.request.get(
      api.replyFileUrl(session) + '?' + new URLSearchParams({ message, path, view: 'preview' }))
    const preview = await get(note)
    expect(await preview.text()).toBe('文件仅供测试')
    for (const path of [unreferenced, outside]) expect((await get(path)).status()).toBe(404)
    expect((await get(note, conversation.turn!.id)).status()).toBe(404)
    expect((await get(note, replyId!, { ...target, id: 'different-session' })).status()).toBe(404)
    await expect(page.getByRole('link', { name: '流式说明' })).toHaveAttribute('href', /\/reply-files\?/)
    writeFileSync(gate + '.append', '')
    await expect(page.getByText('流式追加完成')).toBeVisible()
    expect(await thumbnail.evaluate((node, original) => node === original, originalImage)).toBe(true)
    writeFileSync(gate, '')
    await expect.poll(async () => (await api.conversation(target)).messages.find(item => item.role === 'assistant')?.id)
      .toBe(replyId)
    await expect(page.getByRole('status').filter({ hasText: '回复中' })).toHaveCount(0)
    await expect(thumbnail).toHaveAttribute('src', src)
    expect(await thumbnail.evaluate((node, original) => node === original, originalImage)).toBe(true)
    expect(imageRequests).toEqual([new URL(src, base).href])
    const original = await page.request.get(new URL(src, base).href)
    expect(await original.body()).toEqual(imageBytes)
    // 本地文件可能被重新生成：保留缓存但用 ETag 核验，未变化时只回 304。
    expect(original.headers()['cache-control']).toBe('private, no-cache, must-revalidate')
    expect(original.headers().vary).toBe('Cookie')
    const etag = original.headers().etag!
    expect(etag).toBeTruthy()
    expect((await page.request.get(new URL(src, base).href, { headers: { 'If-None-Match': etag } })).status()).toBe(304)
    await thumbnail.click()
    const viewer = page.getByRole('dialog', { name: '消息原图' })
    await expect(viewer).toBeVisible()
    await viewer.getByRole('button', { name: '关闭原图' }).click()
  } finally {
    server.kill()
    await exited
  }
})
