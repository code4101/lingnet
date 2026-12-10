import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { gzipSync } from 'node:zlib'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'
import { stageLegacyBatch } from '../server/legacy-stage.ts'
import { chooseSidebarCategory, openContext } from './context-menu.ts'
import { legacyTerminalFixture, terminalFixtureSessions, terminalFixtureToken } from './legacy-terminal-fixture.ts'

function startPreview(directory: string, mode: 'demo' | 'native', documentRoots: string[] = []) {
  const child = spawn(process.execPath, ['server/main.ts'], {
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
    env: { ...process.env, LINGNET_RECOVERY: '1', LINGNET_NATIVE: mode === 'native' ? '1' : '0', LINGNET_LEGACY_URL: '',
      LINGNET_IN_MEMORY: '0', LINGNET_DATA_DIR: directory, LINGNET_PORT: '0', LINGNET_CODEX_EXECUTABLE: '',
      LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_DOCUMENT_ROOTS: JSON.stringify(documentRoots) },
  })
  const exited = once(child, 'close')
  const origin = (async () => {
    for await (const line of createInterface({ input: child.stdout! })) {
      const port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) return `http://127.0.0.1:${port}`
    }
    throw new Error('恢复预览未启动')
  })()
  return { origin, async stop() { child.kill(); await exited } }
}

test('archived tool details expand inside the conversation on desktop and mobile', async ({ page }) => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-tool-history-'))
  const target = { ai: 'codex', id: 'tool-history' } as const
  const trace = '长文件名' + 'x'.repeat(450)
  const repo = new Repository(join(scratch.path, databaseName('demo')))
  try {
    repo.stageLegacyHistory({
      session: { ...target, parent: null, folder: 'legacy', name: '旧工具过程', updatedAt: 2,
        status: 'idle', archived: true, memoCount: 0, queueCount: 0 },
      messages: [{ message: { id: 'prompt', role: 'user', text: '原问题', createdAt: 1,
        activity: [
          { id: 'tool', name: 'Read', status: 'completed', input: { text: '{"file_path":"fixture.txt"}', length: 27 },
            output: { text: trace, length: 800 } },
          { id: 'edit', name: 'Edit', status: 'failed', input: {
            text: JSON.stringify({ file_path: 'fixture.txt', old_string: 'before', new_string: 'after' }), length: 68,
          }, output: { text: '写入被拒绝', length: 5 } },
        ] }, files: [], toolOutputs: new Map([['tool', gzipSync(trace + '\n返回结果最后一行 <b>纯文本</b>')]]) },
      { message: { id: 'reply', role: 'assistant', text: '最终答复', createdAt: 2 }, files: [] }],
    })
  } finally { repo.close() }
  const preview = startPreview(scratch.path, 'demo')
  let reads = 0
  let allow!: () => void
  const held = new Promise<void>(resolve => { allow = resolve })
  try {
    const origin = await preview.origin
    await page.route(/\/api\/(?:overview|archive|sessions|attachments)(?:[/?]|$)/, async route => {
      const { pathname, search } = new URL(route.request().url())
      if (pathname.startsWith('/api/attachments/')) {
        reads++
        if (reads === 1) return route.fulfill({ status: 403, json: { detail: '暂时无法读取完整输出' } })
        await held
      }
      await route.fulfill({ response: await route.fetch({ url: origin + pathname + search }) })
    })
    await page.goto('/#sessions/codex/tool-history')
    const process = page.getByRole('group', { name: '执行记录', exact: true })
    const summary = process.getByRole('button', { name: /^(用时 .+|处理过程)$/ })
    await expect(summary).toBeVisible()
    const order = await page.locator('.message-column').evaluate(column => [...column.children]
      .filter(child => child.matches('article.message, .execution-process')).map(child => child.id || 'process'))
    expect(order).toEqual(['message-prompt', 'process', 'message-reply'])
    await summary.click()
    const grouped = process.getByRole('button', { name: '已读取 1 个文件、编辑 1 个文件（1 次失败）', exact: true })
    await grouped.click()
    expect(reads).toBe(0)
    const read = process.getByRole('button', { name: '读取完成 fixture.txt', exact: true })
    await read.click()
    await expect(process.getByRole('alert')).toContainText('暂时无法读取完整输出')
    await expect(page.getByText('{"file_path":"fixture.txt"}', { exact: true })).toBeVisible()
    await expect(page.getByText('原文共 800 字，当前显示摘录')).toBeVisible()
    await expect(page.getByText(trace)).toBeVisible()
    expect(await page.getByText(trace).evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
    await process.getByRole('button', { name: '重试读取全文', exact: true }).click()
    await expect(process.getByRole('status')).toContainText('正在取回全文')
    await expect.poll(() => reads).toBe(2)
    await read.click()
    await read.click()
    allow()
    await expect(page.getByText(/返回结果最后一行/)).toBeVisible()
    await expect(page.getByText('原文共 800 字，当前显示摘录')).toHaveCount(0)
    await expect(process.locator('pre b')).toHaveCount(0)
    await process.getByRole('button', { name: '编辑失败 fixture.txt', exact: true }).click()
    await expect(process.getByText('写入被拒绝')).toBeVisible()
    await expect(process.getByText(/- before/)).toContainText('+ after')
    await summary.click()
    await summary.click()
    await expect(process.getByText(/返回结果最后一行/)).toBeVisible()
    expect(reads).toBe(2)
  } finally { allow(); await preview.stop() }
})

test('sealed terminal and automatic groups stay separate from web and archive on recovery', async ({ page, isMobile }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-recovery-'))
  const fixture = await legacyTerminalFixture()
  let preview: ReturnType<typeof startPreview> | undefined
  try {
    const data = join(scratch.path, 'batch')
    await stageLegacyBatch(fixture.origin, terminalFixtureToken, Object.values(terminalFixtureSessions), data)
    preview = startPreview(data, 'demo')
    const base = await preview.origin
    await page.goto(base + '/#sessions/claude-code/terminal-case')
    await expect(page.getByRole('heading', { name: '终端标签', exact: true })).toBeVisible()
    await expect(page.getByText('Claude Code · iTerm2 终端 · 只读', { exact: true })).toBeVisible()
    await expect(page.getByText('隔离终端转录记录', { exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    await expect(sidebar.getByRole('button', { name: 'iTerm2 终端', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(sidebar.getByRole('region', { name: 'iTerm2 终端' }).getByRole('link', { name: '终端标签' })).toBeVisible()
    await expect(sidebar.getByRole('link', { name: '自动启动记录' })).toHaveCount(0)
    await chooseSidebarCategory(page, '自动', isMobile)
    await expect(sidebar.getByRole('region', { name: '自动', exact: true }).getByRole('link', { name: '自动启动记录' })).toBeVisible()
    await expect(sidebar.getByRole('link', { name: '终端标签' })).toHaveCount(0)
    await sidebar.getByRole('button', { name: '分组', exact: true }).click()
    await expect(sidebar.getByRole('region', { name: '网页区' }).getByRole('link', { name: '网页保留' })).toBeVisible()
    await expect(sidebar.getByRole('region', { name: 'Codex 归档', exact: true })).toHaveCount(0)
    await chooseSidebarCategory(page, '归档', isMobile)
    await sidebar.getByRole('button', { name: 'Claude Code', exact: true }).click()
    await expect(sidebar.getByRole('link', { name: '已归档记录' })).toBeVisible()
    await expect(sidebar.getByRole('link', { name: '终端标签' })).toHaveCount(0)
    await page.goto(base + '/#sessions')
    await page.reload()
    await expect(sidebar.getByRole('button', { name: /^更多会话分类/ })).toHaveAccessibleName('更多会话分类，当前归档')
    await expect(sidebar.getByRole('region', { name: 'Codex 归档', exact: true })).toBeVisible()
  } finally { await preview?.stop(); await fixture.close(); scratch.remove() }
})

function pdfFixture() {
  const stream = '0.2 0.4 0.7 rg 30 140 240 28 re f\nBT /F1 20 Tf 30 105 Td (LingNet PDF preview fixture) Tj ET\n'
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 310 210] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let text = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const crossReference = text.length
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) text += `${String(offset).padStart(10, '0')} 00000 n \n`
  return Buffer.from(text + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReference}\n%%EOF\n`)
}

test('migrated assistant replies preview only documented local files in a read-only candidate', async ({ page }, info) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-reply-files-'))
  const root = realpathSync(scratch.path)
  const data = join(root, 'candidate')
  const share = join(root, 'share')
  const location = (parent: string, name: string) => join(parent, name).replaceAll('\\', '/')
  const image = location(share, '图像证据.png')
  const html = location(share, '说明.html')
  const binary = location(share, '原始.bin')
  const fakeImage = location(share, '伪装.png')
  const pdf = location(share, '预览核验.pdf')
  const fakePdf = location(share, '伪装.pdf')
  const unreferenced = location(share, '另一个文件.txt')
  const secret = location(share, '.env.local')
  const outside = location(root, 'outside.txt')
  const output = '<script>alert("must not execute")</script>\n'
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAIAAAAC64paAAAAGklEQVR4nGNw6bhANmIY1TyqeVTzqOaB1QwAc1eD3ydiKd0AAAAASUVORK5CYII=', 'base64')
  const pdfBytes = pdfFixture()
  let preview: ReturnType<typeof startPreview> | undefined
  try {
    mkdirSync(data)
    mkdirSync(share)
    for (const path of [html, fakeImage, fakePdf, unreferenced, secret, outside]) writeFileSync(path, output)
    writeFileSync(pdf, pdfBytes)
    writeFileSync(binary, Buffer.from([0, 1, 255]))
    const target = { ai: 'codex', id: 'legacy-reply-files' } as const
    const repo = new Repository(join(data, databaseName('demo')))
    try {
      const text = [
        `![现场图][photo]`, '', `[photo]: ${encodeURI(image)}`, '',
        `[HTML 源文](${encodeURI(html)})`, '', `\`${binary}\``, '',
        `![无效图片](${encodeURI(fakeImage)})`, '',
        `[预览报告](${encodeURI(pdf)})`, '', `[伪装报告](${encodeURI(fakePdf)})`, '',
        `[不应公开](${encodeURI(secret)})`, '', `[外部路径](${encodeURI(outside)})`,
      ].join('\n')
      repo.stageLegacyHistory({
        session: { ...target, parent: null, folder: 'legacy', name: '旧版引用', updatedAt: 3,
          status: 'idle', archived: false, memoCount: 0, queueCount: 0 },
        messages: [
          { message: { id: 'user-source', role: 'user', text: `[文本](${encodeURI(html)})`, createdAt: 1 }, files: [] },
          { message: { id: 'reply-source', role: 'assistant', text, createdAt: 2 }, files: [] },
        ],
      })
    } finally { repo.close() }
    preview = startPreview(data, 'demo', [share])
    const base = await preview.origin
    await page.goto(base + '/#sessions/codex/legacy-reply-files')
    await expect(page.getByRole('button', { name: '会话文件', exact: true })).toHaveCount(0)
    const retry = page.getByRole('button', { name: '现场图：图片暂时无法加载，点击重试' })
    await expect(retry).toBeVisible()
    writeFileSync(image, imageBytes)
    await retry.click()
    const thumbnail = page.getByRole('img', { name: '现场图' })
    await expect.poll(() => thumbnail.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    const localGet = (path: string, message = 'reply-source', view = 'preview') => page.request.get(
      base + '/api/sessions/codex/legacy-reply-files/reply-files?' + new URLSearchParams({ path, message, view }))
    const readLink = async (name: string) => page.request.get(new URL((await page.getByRole('link', { name }).getAttribute('href'))!, base).href)
    const text = await readLink('HTML 源文')
    expect(text.headers()['content-type']).toContain('text/plain')
    expect(await text.text()).toBe(output)
    const raw = await readLink(binary)
    expect(raw.headers()['content-disposition']).toMatch(/^attachment/)
    expect(await raw.body()).toEqual(Buffer.from([0, 1, 255]))
    const picture = await localGet(image, 'reply-source', 'image')
    expect(picture.headers()['content-type']).toBe('image/png')
    expect(await picture.body()).toEqual(imageBytes)
    expect((await localGet(fakeImage, 'reply-source', 'image')).status()).toBe(415)
    const previewPdf = await readLink('预览报告')
    expect(previewPdf.headers()['content-type']).toBe('application/pdf')
    expect(previewPdf.headers()['content-disposition']).toMatch(/^inline/)
    expect(previewPdf.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(await previewPdf.body()).toEqual(pdfBytes)
    expect((await localGet(fakePdf)).status()).toBe(415)
    const popupPromise = page.waitForEvent('popup')
    await page.getByRole('link', { name: '预览报告' }).click()
    const popup = await popupPromise
    const viewer = () => popup.frames().find(frame => /^chrome-extension:\/\/[^/]+\/index\.html$/.test(frame.url()))
    await expect.poll(() => !!viewer()).toBe(true)
    await expect(viewer()!.locator('pdf-viewer')).toBeVisible()
    await expect(popup).toHaveURL(/#view=Fit&navpanes=0$/)
    await popup.screenshot({ path: info.outputPath('reply-pdf-preview.png') })
    await popup.close()
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('link', { name: '下载 预览核验.pdf' }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('预览核验.pdf')
    expect(readFileSync((await download.path())!)).toEqual(pdfBytes)
    for (const path of [unreferenced, outside, secret]) expect((await localGet(path)).status()).toBe(404)
    expect((await localGet(html, 'user-source')).status()).toBe(404)
  } finally { await preview?.stop(); scratch.remove() }
})

test('restored workspace opens read-only with attachments and quarantined messages', async ({ page }, info) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-recovery-browser-'))
  const source = join(root, 'source')
  const snapshot = join(root, 'snapshot')
  const restored = join(root, 'restored')
  const target = { ai: 'codex', id: 'recovery-proof' } as const
  const content = new TextEncoder().encode('Original attachment bytes')
  let preview: ReturnType<typeof startPreview> | undefined
  try {
    mkdirSync(source)
    const repo = new Repository(join(source, databaseName('native')))
    try {
      repo.submit('done', { draft: { ...target, folder: 'default', parent: null } }, '备份恢复演练', [
        { name: 'proof.txt', type: 'text/plain', bytes: content },
      ])
      repo.claim()
      repo.settle(target, 'done', { text: '这条回复来自备份。', model: 'Codex' })
      repo.submit('pending', { session: target }, '这条消息等待人工核验', [])
    } finally { repo.close() }
    await backupWorkspace('native', source, snapshot)
    await restoreWorkspace(snapshot, restored)
    preview = startPreview(restored, 'native')
    const base = await preview.origin
    await page.goto(`${base}/#sessions/codex/recovery-proof`)
    await expect(page.getByText('恢复演练 · 只读')).toBeVisible()
    await expect(page.getByText('这条回复来自备份。')).toBeVisible()
    await expect(page.getByText('待确认', { exact: true })).toBeVisible()
    await expect(page.getByText('这条消息等待人工核验')).toBeVisible()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    const link = page.getByRole('link', { name: 'proof.txt' })
    const download = await page.request.get(new URL((await link.getAttribute('href'))!, base).href)
    expect(await download.body()).toEqual(Buffer.from(content))
    expect((await page.request.post(`${base}/api/submissions`)).status()).toBe(405)
    const view = await page.request.get(`${base}/api/sessions/codex/recovery-proof`)
    expect((await view.json()).queue).toMatchObject([{ id: 'pending', state: 'uncertain' }])
    await page.screenshot({ path: info.outputPath('recovery-read-only.png'), animations: 'disabled' })
  } finally {
    await preview?.stop()
    for (const folder of readdirSync(root)) {
      const current = join(root, folder)
      for (const name of readdirSync(current)) unlinkSync(join(current, name))
      rmdirSync(current)
    }
    rmdirSync(root)
  }
})

test('a sealed legacy history candidate remains browsable and read-only through the recovery route', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-legacy-browser-'))
  const database = join(root, databaseName('demo'))
  const archived = { ai: 'codex', id: 'archive-legacy' } as const
  const bytes = Buffer.from('file came through legacy history')
  let preview: ReturnType<typeof startPreview> | undefined
  try {
    const repo = new Repository(database)
    try {
      repo.stageLegacyHistory({ session: { ...archived, folder: 'history', archived: true, name: '旧会话候选',
        parent: null, status: 'idle', updatedAt: 1795581000000, memoCount: 0, queueCount: 0 },
        messages: [{ message: { id: 'legacy-original-id', role: 'user', createdAt: 1795581000000, text: '旧会话已保存的正文' },
          files: [{ name: '旧附件.txt', type: 'text/plain', bytes }] }] })
    } finally { repo.close() }
    preview = startPreview(root, 'demo')
    const base = await preview.origin
    await page.goto(`${base}/#sessions/codex/${archived.id}`)
    await expect(page.getByText('恢复演练 · 只读')).toBeVisible()
    await expect(page.getByText('旧会话已保存的正文')).toBeVisible()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    const attachment = await page.getByRole('link', { name: '旧附件.txt' }).getAttribute('href')
    expect(await (await page.request.get(new URL(attachment!, base).href)).body()).toEqual(bytes)
    expect((await page.request.post(`${base}/api/submissions`)).status()).toBe(405)
  } finally {
    await preview?.stop()
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})

test('a sealed batch preserves the source session tree in a read-only recovery view', async ({ page, isMobile }) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-batch-browser-'))
  const database = join(root, databaseName('demo'))
  const parent = { ai: 'codex', id: 'batch-root' } as const
  const child = { ai: 'codex', id: 'batch-child' } as const
  const status = { folder: 'imported', archived: false, updatedAt: 1795581000000, status: 'idle', memoCount: 0, queueCount: 0 } as const
  const folder = { id: 'imported', name: '迁移分组', harness: 'codex', color: '#6e8099', writable: false } as const
  let preview: ReturnType<typeof startPreview> | undefined
  try {
    const repo = new Repository(database)
    try {
      const batch = repo.beginLegacyBatch()
      for (const [ref, name, owner, text] of [
        [parent, '旧父会话', null, '父会话原文'], [child, '旧子会话', parent, '子会话原文'],
      ] as const) batch.add({
        session: { ...ref, ...status, name, parent: owner }, folder,
        messages: [{ message: { id: 'same-legacy-id', role: 'user', createdAt: status.updatedAt, text }, files: [] }],
        comments: ref === child ? [{ id: 'a'.repeat(32), message: 'same-legacy-id', role: 'user',
          remark: '仅属于子会话的旧评论', tag: '迁移', createdAt: status.updatedAt }] : [],
        favorites: ref === child ? [{ message: 'same-legacy-id', role: 'user', createdAt: status.updatedAt }] : [],
        checkpoint: ref === child ? { checkpoint: { runId: 'legacy-run-browser', status: 'failed', startedAt: status.updatedAt,
          nativeId: ref.id, delivered: true, recoveryDelivered: false, pendingHandoff: false, retryOriginal: false,
          resumeRequested: false, awaitingEvidence: false, handoffs: 1, prompt: '旧版续流原请求', options: {} },
          plan: { action: 'continue-thread', reason: '旧版已确认接收', nativeId: ref.id, includeOriginal: false, includeAttachments: false },
          files: [],
        } : undefined,
        outbox: ref === child ? { state: { manualPaused: true, failedTurn: true, turnStatus: 'interrupted', settings: {},
          autoplan: false, hasDeliveryMetadata: true }, rows: [{
          metadata: { id: 'queued-original', state: 'pending', kind: 'message', channel: 'chat', steer: false, editing: false },
          text: '旧版待发正文', createdAt: status.updatedAt, comments: [{ id: 'q-proof', remark: '待发批注', tag: '迁移', createdAt: status.updatedAt }],
          files: [{ name: '队列附件.txt', bytes: Buffer.from('outbox bytes'), type: 'text/plain' }],
        }] } : undefined,
      })
      batch.seal('f'.repeat(64))
    } finally { repo.close() }
    preview = startPreview(root, 'demo')
    const base = await preview.origin
    await page.goto(`${base}/#sessions/codex/${child.id}`)
    await expect(page.getByText('子会话原文')).toBeVisible()
    const dialog = page.getByRole('dialog', { name: '消息评论' })
    await page.locator('article.message', { hasText: '子会话原文' }).hover()
    await page.getByRole('button', { name: '消息评论', exact: true }).click()
    await expect(dialog.getByText('仅属于子会话的旧评论')).toBeVisible()
    await expect(dialog.getByText('迁移', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: /添加评论|编辑评论|删除评论/ })).toHaveCount(0)
    await dialog.getByRole('button', { name: '关闭' }).click()
    const queue = page.getByLabel('消息队列')
    await expect(queue.getByText('旧版有未完成轮次，已保留对账状态。')).toBeVisible()
    await expect(queue.getByText('旧版待发正文')).toBeVisible()
    await queue.getByText('旧版续流检查点', { exact: true }).click()
    await expect(queue.getByText('续接原线程', { exact: true })).toBeVisible()
    await expect(queue.getByText('演练输入为续接指令')).toBeVisible()
    await queue.getByText('演练输入', { exact: true }).click()
    await expect(queue.getByText(/^继续完成原始请求/)).toBeVisible()
    await expect(queue.getByText('旧版续流原请求')).not.toBeVisible()
    await queue.getByText('原请求', { exact: true }).click()
    await expect(queue.getByText('旧版续流原请求')).toBeVisible()
    await queue.getByText('旧版续流检查点', { exact: true }).click()
    await expect(queue.getByRole('button', { name: '核对投递' })).toHaveCount(0)
    const file = queue.getByRole('link', { name: '队列附件.txt' })
    expect(await (await page.request.get(new URL((await file.getAttribute('href'))!, base).href)).text()).toBe('outbox bytes')
    const legacyRow = queue.locator('.queue-row').filter({ hasText: '旧版待发正文' })
    await openContext(page, legacyRow.locator('.queued-state'), page.getByRole('menu', { name: '队列操作' }), isMobile)
    await page.getByRole('menuitem', { name: '评论', exact: true }).click()
    await expect(dialog.getByText('待发批注')).toBeVisible()
    await expect(dialog.getByRole('button', { name: '添加评论' })).toHaveCount(0)
    await dialog.getByRole('button', { name: '关闭' }).click()
    await expect(page.getByRole('img', { name: '已收藏' })).toBeVisible()
    await expect(page.getByRole('button', { name: '收藏消息', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '评论收藏', exact: true }).click()
    const collection = page.getByRole('dialog', { name: '评论收藏' })
    await expect(collection.getByRole('listitem')).toHaveCount(2)
    await collection.getByRole('button', { name: '关闭' }).click()
    if (isMobile) await page.getByRole('button', { name: '会话列表', exact: true }).click()
    const group = page.getByRole('region', { name: '迁移分组', exact: true })
    await expect(group.getByRole('link', { name: '旧子会话' })).toBeVisible()
    await group.getByRole('link', { name: '旧父会话' }).click()
    await expect(page.getByText('父会话原文')).toBeVisible()
    await page.locator('article.message', { hasText: '父会话原文' }).hover()
    await page.getByRole('button', { name: '消息评论', exact: true }).click()
    await expect(dialog.getByText('暂无评论')).toBeVisible()
    await dialog.getByRole('button', { name: '关闭' }).click()
    await expect(page.getByRole('textbox', { name: '消息' })).toHaveCount(0)
    expect((await page.request.post(`${base}/api/submissions`)).status()).toBe(405)
    await page.route('**/api/overview', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), mode: 'native' } })
    })
    await page.goto(`${base}/#sessions/codex/${child.id}`)
    await page.reload()
    await expect(queue.getByText('旧版待发正文')).toBeVisible()
    await expect(page.getByText('旧版有未完成轮次，已保留对账状态。')).toHaveCount(0)
    await expect(page.getByText('旧版续流检查点', { exact: true })).toHaveCount(0)
  } finally {
    await preview?.stop()
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})
