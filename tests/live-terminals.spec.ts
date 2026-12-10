import { expect, test, type Page, type Request } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listening } from './peer-fixture.ts'
import type { Overview, QueuePlanView, TerminalDeliveryState, TerminalQueueItem, TerminalRecoveryView } from '../src/domain.ts'
import type { ChatMessage, Session } from '../src/domain.ts'
import { Repository } from '../server/repository.ts'
import { TerminalHistory } from '../server/terminal-history.ts'
import { openContext, openSidebarSettings } from './context-menu.ts'

const terminalPNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBIGYfgAAAABJRU5ErkJggg==', 'base64')

async function terminalPayload(request: Request) {
  const contentType = request.headers()['content-type']
  if (!contentType?.startsWith('multipart/form-data')) return { ...request.postDataJSON(), images: [] as { name: string; data: string }[] }
  const body = request.postDataBuffer()!
  const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': contentType } }).formData()
  const images = await Promise.all(form.getAll('files').map(async file => {
    if (typeof file === 'string') throw new Error('test expected a file')
    return { name: file.name, data: Buffer.from(await file.arrayBuffer()).toString('base64') }
  }))
  return { ...JSON.parse(String(form.get('payload'))), images }
}

test('active local Claude sessions open in the read-only catalog and page their transcript', async ({ page, baseURL, isMobile }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-live-terminal-browser-'))
  const home = join(scratch.path, 'registered-claude')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'projects', 'isolated'), { recursive: true })
  writeFileSync(join(home, 'sessions', process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: 'browser-native-terminal', kind: 'interactive', entrypoint: 'sdk',
    name: '实时 Claude 转录', status: 'working', startedAt: Date.now(),
  }))
  const rows = Array.from({ length: 42 }, (_, index) => JSON.stringify({ type: 'user', uuid: 'row-' + index,
    message: { content: '终端消息 ' + String(index + 1).padStart(2, '0') } }))
  writeFileSync(join(home, 'projects', 'isolated', 'browser-native-terminal.jsonl'), rows.join('\n') + '\n')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '1',
    LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_TERMINAL_CLAUDE_HOME: home,
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'),
    LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    const origin = await listening(server)
    const browserOrigin = new URL(baseURL!).origin
    // Load the current frontend from Vite while keeping the isolated native API.
    await page.route(browserOrigin + '/api/**', async route => {
      const { pathname, search } = new URL(route.request().url())
      if (pathname === '/api/events') {
        return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' })
      }
      const response = await route.fetch({ url: origin + pathname + search })
      // route.fetch() has already decoded the response body and removed its wire framing.
      await route.fulfill({ status: response.status(), contentType: response.headers()['content-type'], body: await response.body() })
    })
    const sessionPath = 'sessions/claude-code/local-claude-browser-native-terminal'
    expect((await page.request.head(origin + '/api/' + sessionPath)).status()).toBe(204)
    await page.goto(browserOrigin + '/#' + sessionPath)
    await expect(page.getByRole('heading', { name: '实时 Claude 转录' })).toBeVisible()
    await expect(page.getByText('终端消息 42', { exact: true })).toBeVisible()
    await expect(page.getByText('终端消息 01', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '加载更早的对话' }).click()
    await expect(page.getByText('终端消息 01', { exact: true })).toBeVisible()
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveCount(0)
    const path = browserOrigin + '/api/' + sessionPath
    expect((await page.request.post(origin + '/api/' + sessionPath + '/stop')).status()).toBe(405)
    expect((await page.request.get(origin + '/api/' + sessionPath + '/terminal-screen')).status()).toBe(404)

    // The automatic catalog runs against the real Node server above. Emulate a
    // macOS screen response here so the pane is covered on the Windows workers.
    await page.route(browserOrigin + '/api/overview', async route => {
      const response = await route.fetch({ url: origin + '/api/overview' })
      const value: Overview = await response.json()
      const sessions = value.sessions.map(session => session.id === 'local-claude-browser-native-terminal'
        ? { ...session, liveTerminal: 'iterm2', terminalInput: true } : session)
      await route.fulfill({ status: response.status(), json: { ...value, sessions } })
    })
    let screenReads = 0
    await page.route(path + '/terminal-screen', route => route.fulfill({ json: { text: 'iTerm2 行 ' + ++screenReads } }))
    let receipt: TerminalDeliveryState | null = null
    const requests: { request_id: string; text: string; submit: boolean; images: { name: string; data: string }[] }[] = []
    await page.route(path + '/terminal-delivery', route => route.fulfill({ json: receipt }))
    await page.route(path + '/terminal-input', async route => {
      const request = await terminalPayload(route.request())
      if (request.text === '无效的输入') return route.fulfill({ status: 422, json: { detail: '终端文本无效' } })
      requests.push(request)
      if (requests.length === 1) {
        receipt = { id: request.request_id, state: 'uncertain' }
        return route.fulfill({ status: 409, json: { detail: '终端送达情况未知' } })
      }
      return route.fulfill({ json: { ok: true } })
    })
    let sentKey: string | undefined
    await page.route(path + '/terminal-key', route => {
      sentKey = route.request().postDataJSON().key
      return route.fulfill({ json: { ok: true } })
    })
    const queued: TerminalQueueItem[] = []
    const unattached = [{ id: 'pending-note', text: '缺少转录原件', comments: [
      { id: 'waiting-note', remark: '等待找到原消息的批注', tag: '核对', author: '原作者', createdAt: 1000 },
    ] }]
    let queuePaused = false
    let recovery: TerminalRecoveryView | null = {
      id: 'isolated-recovery', phase: 'handoff', state: 'review', retries: 0, dueAt: 0,
    }
    await page.route(path + '/terminal-recovery', route => route.fulfill({ json: recovery }))
    await page.route(path + '/terminal-recovery-review', route => {
      expect(route.request().postDataJSON()).toEqual({ request_id: 'isolated-recovery', delivered: true })
      recovery = null
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { items: queued, paused: queuePaused, unattachedComments: unattached } })
      const value = await terminalPayload(route.request())
      queued.push({ id: value.request_id, text: value.text, state: 'pending', guide: value.guide,
        images: value.images.map((file: { name: string }) => file.name) })
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-pause', route => {
      queuePaused = route.request().postDataJSON().paused
      return route.fulfill({ json: { ok: true } })
    })
    function placeQueued(item: TerminalQueueItem, placement?: { anchor: string; side: 'before' | 'after' }) {
      const anchor = placement ? queued.findIndex(row => row.id === placement.anchor) : queued.length
      expect(anchor).toBeGreaterThanOrEqual(0)
      queued.splice(anchor + (placement?.side === 'after' ? 1 : 0), 0, item)
    }
    await page.route(path + '/terminal-queue-move', route => {
      const { request_id, placement } = route.request().postDataJSON()
      const index = queued.findIndex(row => row.id === request_id)
      expect(index).toBeGreaterThanOrEqual(0)
      placeQueued(queued.splice(index, 1)[0]!, placement)
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-barrier', route => {
      const { request_id, edit, resumeAt, placement } = route.request().postDataJSON()
      if (edit) {
        expect(typeof resumeAt).toBe('number')
        const item = queued.find(row => row.id === request_id)
        expect(item?.pause).toBeTruthy()
        item!.pause = { resumeAt }
      } else {
        expect(resumeAt).toBeNull()
        placeQueued({ id: request_id, text: '', state: 'pending', pause: { resumeAt } }, placement)
      }
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-remove', route => {
      const index = queued.findIndex(row => row.id === route.request().postDataJSON().request_id)
      expect(index).toBeGreaterThanOrEqual(0)
      queued.splice(index, 1)
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-model', route => {
      const { request_id, edit, settings } = route.request().postDataJSON()
      expect(settings).toEqual(edit ? { model: 'opus' } : { model: 'sonnet' })
      if (edit) {
        const item = queued.find(row => row.id === request_id)
        expect(item?.modelControl).toBeTruthy()
        item!.modelControl = settings
      } else queued.push({ id: request_id, text: '', state: 'pending', modelControl: settings })
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-comment', route => {
      const body = route.request().postDataJSON()
      const item = queued.find(row => row.id === body.request_id)
      expect(item).toBeTruthy()
      if (body.action === 'create') {
        expect(body.remark).toBe('发送前标记')
        item!.comments = [{ id: body.comment_id, remark: body.remark, tag: body.tag, createdAt: 1234 }]
      } else if (body.action === 'edit') {
        expect(body.comment_id).toBe(item?.comments?.[0]?.id)
        item!.comments![0]!.remark = body.remark
      } else {
        expect(body.action).toBe('remove')
        expect(body.comment_id).toBe(item?.comments?.[0]?.id)
        item!.comments = []
      }
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-queue-review', route => {
      const expected = queued[0]!
      expect(route.request().postDataJSON()).toEqual({
        request_id: expected.id, delivered: expected.legacyReview?.retryable === false,
      })
      queued.shift()
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(path + '/terminal-review', route => {
      expect(route.request().postDataJSON()).toEqual({ request_id: requests[0]!.request_id, delivered: false })
      receipt = null
      return route.fulfill({ json: { ok: true } })
    })
    await page.reload()
    await page.getByRole('button', { name: '终端屏幕' }).click()
    const screen = page.getByRole('complementary', { name: '终端屏幕' })
    await expect(screen).toContainText('iTerm2 行 1')
    await expect(screen).toContainText('iTerm2 行 2')
    await expect(screen.getByText('新线程接替 · 输入待核对')).toBeVisible()
    await screen.getByRole('button', { name: '续流输入已送达' }).click()
    await expect(screen.getByText('新线程接替 · 输入待核对')).toHaveCount(0)
    const input = screen.getByRole('textbox', { name: '终端文本' })
    await input.fill('隔离终端输入')
    await screen.getByLabel('终端图片', { exact: true }).setInputFiles({ name: '直发截图.png', mimeType: 'image/png', buffer: terminalPNG })
    await screen.getByRole('list', { name: '已选终端图片' }).getByRole('button', { name: '查看原图' }).click()
    const draftGallery = page.getByRole('dialog', { name: '草稿原图' })
    await expect(draftGallery.getByRole('img', { name: '直发截图.png' })).toBeVisible()
    await draftGallery.getByRole('button', { name: '关闭原图' }).click()
    await screen.getByRole('button', { name: '发送到终端' }).click()
    await expect(screen.getByText('送达情况待核对，请查看上方屏幕')).toBeVisible()
    await screen.getByRole('button', { name: '关闭面板' }).click()
    await page.reload()
    await page.getByRole('button', { name: '终端屏幕' }).click()
    await screen.getByRole('button', { name: '确认未送达' }).click()
    await expect(input).toHaveValue('隔离终端输入')
    await screen.getByRole('button', { name: '重试本次输入' }).click()
    await expect(input).toHaveValue('')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    expect(requests[0]?.images).toEqual([{ name: '直发截图.png', data: terminalPNG.toString('base64') }])
    await input.fill('无效的输入')
    await screen.getByRole('button', { name: '仅粘贴' }).click()
    await expect(screen.getByRole('alert')).toContainText('终端文本无效')
    await expect(input).toBeEditable()
    await screen.getByRole('combobox', { name: '终端按键' }).selectOption('ctrl-c')
    await screen.getByRole('button', { name: '按键', exact: true }).click()
    await expect.poll(() => sentKey).toBe('ctrl-c')
    await input.fill('')
    await screen.getByLabel('终端图片', { exact: true }).setInputFiles({ name: '队列截图.png', mimeType: 'image/png', buffer: terminalPNG })
    await screen.getByRole('button', { name: '加入终端发件箱' }).click()
    const outbox = screen.getByRole('list', { name: '终端发件箱' })
    await expect(outbox).toContainText('队列截图.png')
    await expect(outbox).toContainText('排队中')
    await outbox.getByRole('button', { name: '添加批注' }).click()
    await screen.getByLabel('批注', { exact: true }).fill('发送前标记')
    await screen.getByLabel('标签', { exact: true }).fill('核对')
    await screen.getByRole('button', { name: '保存批注' }).click()
    const comments = outbox.getByRole('list', { name: '排队批注' })
    await expect(comments).toContainText('发送前标记')
    await comments.getByRole('button', { name: '编辑批注' }).click()
    await screen.getByLabel('批注', { exact: true }).fill('改过的批注')
    await screen.getByRole('button', { name: '保存批注' }).click()
    await expect(comments).toContainText('改过的批注')
    await comments.getByRole('button', { name: '删除批注' }).click()
    await expect(comments).toHaveCount(0)
    await screen.getByText('待关联批注（1）', { exact: true }).click()
    await expect(screen.getByRole('list', { name: '待关联批注' })).toContainText('等待找到原消息的批注')
    queuePaused = true
    await outbox.getByRole('button', { name: '移除' }).click()
    await expect(outbox).toHaveCount(0)
    await expect(screen.getByRole('button', { name: '继续', exact: true })).toBeVisible()
    await screen.getByRole('button', { name: '继续', exact: true }).click()
    await expect.poll(() => queuePaused).toBe(false)
    await input.fill('原轮继续核对')
    await screen.getByRole('button', { name: '引导终端' }).click()
    await expect(outbox).toContainText('原轮继续核对')
    expect(queued[0]?.guide).toBe(true)
    await outbox.getByRole('button', { name: '移除', exact: true }).click()
    await input.fill('控制项锚点')
    await screen.getByRole('button', { name: '加入终端发件箱' }).click()
    const anchorRow = outbox.getByRole('listitem').filter({ hasText: '控制项锚点' })
    const menu = page.getByRole('menu', { name: '队列操作' })
    await openContext(page, anchorRow.locator('.terminal-queued-text'), menu, isMobile, { x: 62, y: 8 })
    await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
    await menu.getByRole('menuitem', { name: '在此后暂停' }).click()
    await expect(outbox).toContainText('暂停器 · 手动继续')
    const scheduledPause = outbox.getByRole('listitem').filter({ hasText: '暂停器 · 手动继续' })
    await scheduledPause.getByRole('button', { name: '预约', exact: true }).click()
    const resumeEditor = outbox.getByRole('form', { name: '暂停器预约' })
    const resume = resumeEditor.getByLabel('预约继续时间', { exact: true })
    await expect(resume).toBeFocused()
    await resume.fill('2031-04-05T12:30')
    await resume.press('Escape')
    await expect(scheduledPause).toBeVisible()
    if (test.info().project.name === 'desktop') await scheduledPause.getByText('暂停器 · 手动继续', { exact: true }).dblclick()
    else await scheduledPause.getByRole('button', { name: '预约', exact: true }).tap()
    await resume.fill('2031-04-05T12:30')
    await resume.press('Enter')
    await expect(resumeEditor).toHaveCount(0)
    await expect(outbox).toContainText('2031')
    await outbox.getByRole('button', { name: '移除暂停器' }).click()
    await expect(outbox.getByRole('listitem')).toHaveCount(1)
    await openContext(page, anchorRow.locator('.terminal-queued-text'), menu, isMobile, { x: 62, y: 8 })
    await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
    await menu.getByRole('menuitem', { name: '在此后切换当前模型' }).click()
    await screen.getByRole('textbox', { name: '模型', exact: true }).fill('sonnet')
    await screen.getByRole('button', { name: '保存模型控制' }).click()
    await expect(outbox).toContainText('模型 sonnet')
    await outbox.getByRole('button', { name: '调整模型设置' }).click()
    await screen.getByRole('textbox', { name: '模型', exact: true }).fill('opus')
    await screen.getByRole('button', { name: '保存模型控制' }).click()
    await expect(outbox).toContainText('模型 opus')
    await outbox.getByRole('button', { name: '移除模型控制' }).click()
    await expect(outbox.getByRole('listitem')).toHaveCount(1)
    await outbox.getByRole('button', { name: '移除', exact: true }).click()
    await expect(outbox).toHaveCount(0)
    for (const prompt of ['最先排队', '稍后排队']) {
      await input.fill(prompt)
      await screen.getByRole('button', { name: '加入终端发件箱' }).click()
      await expect(outbox).toContainText(prompt)
    }
    const rows = outbox.getByRole('listitem')
    const handle = outbox.getByRole('button', { name: '调整顺序 稍后排队' })
    if (test.info().project.name === 'desktop') {
      await handle.dragTo(rows.first(), { targetPosition: { x: 60, y: 8 } })
    } else {
      await handle.scrollIntoViewIfNeeded()
      const start = (await handle.boundingBox())!
      const finish = (await rows.first().boundingBox())!
      const pointer = await page.context().newCDPSession(page)
      await pointer.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x + 10, y: start.y + 10 }] })
      await pointer.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: finish.x + 60, y: finish.y + 8 }] })
      await pointer.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await pointer.detach()
    }
    await expect(rows.first()).toContainText('稍后排队')
    await openContext(page, rows.nth(1).locator('.terminal-queued-text'), menu, isMobile, { x: 62, y: 8 })
    await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
    await menu.getByRole('menuitem', { name: '在此前暂停' }).click()
    await expect(rows.nth(1)).toContainText('暂停器 · 手动继续')
    await rows.first().getByRole('button', { name: '移除', exact: true }).click()
    await rows.first().getByRole('button', { name: '移除暂停器' }).click()
    await rows.first().getByRole('button', { name: '移除', exact: true }).click()
    await expect(outbox).toHaveCount(0)
    await screen.getByRole('button', { name: '关闭面板' }).click()
    await expect(screen).toHaveCount(0)
    queued.push(
      { id: 'old-guide', state: 'uncertain', text: '一代引导', legacyReview: { detail: '旧终端项需核对原始内容或操作', retryable: false } },
      { id: 'old-input', state: 'uncertain', text: '一代已提交', legacyReview: { detail: '请核对一代终端是否收到此输入', retryable: true },
        comments: [{ id: 'old-note', remark: '保留原批注', tag: '核对', author: '原作者', createdAt: 1000 }] },
    )
    await page.getByRole('button', { name: '终端屏幕' }).click()
    const guide = outbox.getByRole('listitem').filter({ hasText: '一代引导' })
    await expect(guide).toContainText('旧终端项需核对原始内容或操作')
    await expect(guide.getByRole('button', { name: '队列确认未送达' })).toHaveCount(0)
    await guide.getByRole('button', { name: '标记已处理' }).click()
    const oldInput = outbox.getByRole('listitem').filter({ hasText: '一代已提交' })
    await expect(oldInput).toContainText('请核对一代终端是否收到此输入')
    await expect(oldInput.getByRole('list', { name: '排队批注' })).toContainText('保留原批注')
    await oldInput.getByRole('button', { name: '队列确认未送达' }).click()
    await expect(outbox).toHaveCount(0)
    await screen.getByRole('button', { name: '关闭面板' }).click()
  } finally {
    server.kill()
    await closed
    scratch.remove()
  }
})

test('terminal choices and stop work in the conversation and replace expired choices', async ({ page }) => {
  const session: Session = { ai: 'claude-code', id: 'terminal-choice', name: '终端确认', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'busy', terminalState: 'waiting', liveTerminal: 'iterm2', terminalInput: true,
    archived: false, memoCount: 0, queueCount: 0 }
  const console = { ...session, id: 'terminal-raw', name: '原始终端' }
  const readonly = { ...session, id: 'terminal-readonly', name: '只读终端', terminalInput: undefined }
  const target = '**/api/sessions/claude-code/'
  const keys: { key: string; choice?: string; request_id: string }[] = []
  let readonlyReads = 0
  let state: 'waiting' | 'running' | 'idle' = 'waiting'
  let revised = false
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' }))
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session, console, readonly], folders: [
    { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
  ] } }))
  for (const terminal of [session, console, readonly]) {
    await page.route(target + terminal.id, route => route.fulfill({ json: { session: terminal, messages: [], queue: [], memos: [], excerpts: [] } }))
  }
  await page.route(target + session.id + '/terminal-screen', route => route.fulfill({ json: {
    text: '终端选项', state, ...(state === 'waiting' ? {
      choice: { question: revised ? '安装已经改为另一项' : '是否继续？', token: (revised ? 'b' : 'a').repeat(64), options: [
        { key: '1', label: revised ? '确认改动' : '继续', selected: true }, { key: '2', label: '取消', selected: false },
      ] },
    } : {}),
  } }))
  await page.route(target + console.id + '/terminal-screen', route => route.fulfill({ json: {
    text: Array.from({ length: 44 }, (_, i) => i === 43 ? '画面末尾' : '终端第 ' + i + ' 行').join('\n'), state: 'waiting',
  } }))
  await page.route(target + readonly.id + '/terminal-screen', route => {
    readonlyReads++
    return route.fulfill({ json: { text: '只读画面', state: 'waiting' } })
  })
  await page.route(target + session.id + '/terminal-key', route => {
    const data = route.request().postDataJSON()
    keys.push(data)
    if (!revised) {
      revised = true
      return route.fulfill({ status: 412, json: { detail: '终端选择已变化，请重新核对' } })
    }
    state = data.key === 'esc' ? 'idle' : 'running'
    return route.fulfill({ json: { ok: true } })
  })

  await page.goto('/#sessions/claude-code/' + session.id)
  const controls = page.getByRole('region', { name: '终端运行状态' })
  const choice = controls.getByRole('group', { name: '终端等待选择' })
  await expect(choice).toContainText('是否继续？')
  const first = choice.getByRole('button', { name: '继续', exact: true })
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await first.click()
  await expect(controls.getByRole('alert')).toContainText('终端选择已变化')
  await expect(choice).toContainText('安装已经改为另一项')
  const second = choice.getByRole('button', { name: '确认改动', exact: true })
  await expect(second).toBeEnabled()
  await second.evaluate(node => { const button = node as HTMLButtonElement; button.click(); button.click() })
  await expect(controls.getByRole('status')).toContainText('工作中')
  expect(keys).toHaveLength(2)
  expect(keys[0]).toMatchObject({ key: '1', choice: 'a'.repeat(64) })
  expect(keys[1]).toMatchObject({ key: '1', choice: 'b'.repeat(64) })
  expect(keys[0]?.request_id).not.toBe(keys[1]?.request_id)
  await controls.getByRole('button', { name: '停止' }).click()
  await expect(controls).toHaveCount(0)
  expect(keys[2]).toMatchObject({ key: 'esc' })
  expect(keys[2]?.choice).toBeUndefined()
  await page.evaluate(id => { location.hash = '#sessions/claude-code/' + id }, console.id)
  const raw = controls.locator('pre')
  await expect(raw).toContainText('画面末尾')
  await expect.poll(() => raw.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(2)
  await expect(choice).toHaveCount(0)
  await page.evaluate(id => { location.hash = '#sessions/claude-code/' + id }, readonly.id)
  await expect(page.getByRole('heading', { name: readonly.name, exact: true })).toBeVisible()
  await expect(controls).toHaveCount(0)
  expect(readonlyReads).toBe(0)
})

test('terminal drafts survive switching and a confirmed request only consumes the submitted revision', async ({ page, context }) => {
  const first: Session = { ai: 'claude-code', id: 'terminal-draft-a', name: '终端草稿 A', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'idle', liveTerminal: 'iterm2', terminalInput: true,
    archived: false, memoCount: 0, queueCount: 0 }
  const second: Session = { ...first, id: 'terminal-draft-b', name: '终端草稿 B' }
  const calls: Awaited<ReturnType<typeof terminalPayload>>[] = []
  let delivery: TerminalDeliveryState | null = null
  let respond!: () => void
  const delayed = new Promise<void>(resolve => { respond = resolve })
  const root = '**/api/sessions/claude-code/'
  await context.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await context.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' }))
  for (const session of [first, second]) {
    const path = root + session.id
    await context.route(path, route => route.fulfill({ json: { session, messages: [], queue: [], memos: [], excerpts: [] } }))
    await context.route(path + '/terminal-screen', route => route.fulfill({ json: { text: '隔离终端屏幕' } }))
    await context.route(path + '/terminal-delivery', route => route.fulfill({ json: session === first ? delivery : null }))
    await context.route(path + '/terminal-recovery', route => route.fulfill({ json: null }))
    await context.route(path + '/terminal-queue', route => route.fulfill({ json: { items: [], paused: false } }))
  }
  await context.route(root + first.id + '/terminal-input', async route => {
    const payload = await terminalPayload(route.request())
    calls.push(payload)
    if (calls.length === 1) {
      await delayed
      delivery = { id: payload.request_id, state: 'uncertain' }
      return route.fulfill({ status: 409, json: { detail: '终端送达情况未知' } })
    }
    await route.fulfill({ json: { ok: true } })
  })
  await context.route(root + first.id + '/terminal-review', async route => {
    expect(route.request().postDataJSON()).toEqual({ request_id: calls[0]!.request_id, delivered: false })
    delivery = null
    await route.fulfill({ json: { ok: true } })
  })
  const overview = {
    mode: 'native', sessions: [first, second], folders: [
      { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
    ],
  }
  const identify = (tab: Page, id: string) => tab.route('**/api/overview', route =>
    route.fulfill({ json: { ...overview, viewer: { id, name: id, superuser: true } } }))
  async function openTerminal(tab: Page, session: Session) {
    await tab.goto('/#sessions/claude-code/' + session.id)
    await expect(tab.getByRole('heading', { name: session.name })).toBeVisible()
    const screen = tab.getByRole('complementary', { name: '终端屏幕' })
    if (!await screen.isVisible()) await tab.getByRole('button', { name: '终端屏幕' }).click()
    const input = screen.getByRole('textbox', { name: '终端文本' })
    await expect(input).toBeVisible()
    return { screen, input }
  }
  async function pick(screen: ReturnType<Page['getByRole']>, name: string) {
    const picker = screen.getByLabel('终端图片', { exact: true })
    await expect(picker).toBeEnabled()
    await picker.setInputFiles({ name, mimeType: 'image/png', buffer: terminalPNG })
  }
  await identify(page, 'draft-owner-a')
  let primary = await openTerminal(page, first)
  await primary.input.fill('第一份终端草稿')
  await pick(primary.screen, '原始待发.png')
  await expect(primary.screen.getByRole('img', { name: '原始待发.png' })).toBeVisible()
  const unrelated = await openTerminal(page, second)
  await expect(unrelated.input).toBeEditable()
  await expect(unrelated.input).toHaveValue('')
  await unrelated.input.fill('另一个终端')
  primary = await openTerminal(page, first)
  await expect(primary.input).toHaveValue('第一份终端草稿')
  await expect(primary.screen.getByRole('img', { name: '原始待发.png' })).toBeVisible()

  const other = await context.newPage()
  await identify(other, 'draft-owner-a')
  const newer = await openTerminal(other, first)
  await expect(newer.input).toHaveValue('第一份终端草稿')
  await primary.screen.getByRole('button', { name: '发送到终端' }).click()
  await expect.poll(() => calls.length).toBe(1)
  await newer.input.fill('后写的终端草稿')
  await pick(newer.screen, '稍后发送.png')
  await expect(newer.screen.getByRole('img', { name: '稍后发送.png' })).toBeVisible()
  respond()
  await expect(primary.screen.getByText('送达情况待核对，请查看上方屏幕')).toBeVisible()

  const differentAccount = await context.newPage()
  await identify(differentAccount, 'draft-owner-b')
  const isolated = await openTerminal(differentAccount, first)
  await expect(isolated.input).toHaveValue('')
  await expect(isolated.screen.getByRole('list', { name: '已选终端图片' })).toHaveCount(0)
  await expect(isolated.screen.getByRole('button', { name: '重试本次输入' })).toHaveCount(0)
  await differentAccount.close()

  await page.close()
  await other.reload()
  const recovered = await openTerminal(other, first)
  await expect(recovered.input).toHaveValue('第一份终端草稿')
  await expect(recovered.screen.getByRole('img', { name: '原始待发.png' })).toBeVisible()
  await expect(recovered.screen.getByRole('img', { name: '稍后发送.png' })).toHaveCount(0)
  await recovered.screen.getByRole('button', { name: '确认未送达' }).click()
  await recovered.screen.getByRole('button', { name: '重试本次输入' }).click()
  await expect(recovered.input).toHaveValue('后写的终端草稿')
  await expect(recovered.screen.getByRole('img', { name: '稍后发送.png' })).toBeVisible()
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
  expect(calls[0]?.images).toEqual([{ name: '原始待发.png', data: terminalPNG.toString('base64') }])
  await other.reload()
  const saved = await openTerminal(other, first)
  await expect(saved.input).toHaveValue('后写的终端草稿')
  await expect(saved.screen.getByRole('img', { name: '稍后发送.png' })).toBeVisible()

  const legacy = { id: 'old-browser-receipt', input: { text: '升级前的待确认输入', submit: true }, imageCount: 1 }
  const legacyStorage = 'lingnet:terminal:' + JSON.stringify(['draft-owner-a', second.id])
  let resumed = false
  await context.route(root + second.id + '/terminal-input', async route => {
    const payload = await terminalPayload(route.request())
    expect(payload).toMatchObject({ request_id: legacy.id, ...legacy.input,
      images: [{ name: '升级前的待发图.png', data: terminalPNG.toString('base64') }] })
    resumed = true
    await route.fulfill({ json: { ok: true } })
  })
  await other.evaluate(async ({ record, storage, bytes }) => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('lingnet', 3)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('terminal-input-images', 'readwrite')
        tx.objectStore('terminal-input-images').put([new File([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))],
          '升级前的待发图.png', { type: 'image/png' })], record.id)
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
      }
    })
    sessionStorage.setItem(storage, JSON.stringify(record))
  }, { record: legacy, storage: legacyStorage, bytes: terminalPNG.toString('base64') })
  const upgraded = await openTerminal(other, second)
  await expect(upgraded.input).toHaveValue(legacy.input.text)
  await expect(upgraded.screen.getByRole('img', { name: '升级前的待发图.png' })).toBeVisible()
  await upgraded.screen.getByRole('button', { name: '重试本次输入' }).click()
  await expect(upgraded.input).toHaveValue('另一个终端')
  expect(resumed).toBe(true)
})

test('terminal keyboard sends through the queue and shares the running-send preference with web chat', async ({ page, context, isMobile }) => {
  const terminal: Session = { ai: 'claude-code', id: 'terminal-keyboard', name: '终端键盘验证', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'busy', liveTerminal: 'iterm2', terminalInput: true,
    archived: false, memoCount: 0, queueCount: 0 }
  const web: Session = { ...terminal, ai: 'codex', id: 'web-keyboard', name: '网页引导验证', folder: 'web',
    liveTerminal: undefined, terminalInput: undefined }
  const origin = '**/api/sessions/'
  const target = origin + terminal.ai + '/' + terminal.id
  const webPath = origin + web.ai + '/' + web.id
  const received: Awaited<ReturnType<typeof terminalPayload>>[] = []
  const webSent: Awaited<ReturnType<typeof terminalPayload>>[] = []
  const webSteered: { turnId: string }[] = []
  const keys: string[] = []
  await context.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await context.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' }))
  await context.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [terminal, web], folders: [
    { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
    { id: 'web', name: '会话', harness: 'codex', color: '#4787cf', writable: true },
  ] } }))
  await context.route(target, route => route.fulfill({ json: { session: terminal, messages: [], queue: [], memos: [], excerpts: [] } }))
  await context.route(webPath, route => route.fulfill({ json: { session: web, messages: [], queue: [], memos: [], excerpts: [],
    turn: { id: 'active-web-turn', phase: 'working', text: '本轮进行中', steerable: true } } }))
  await context.route(target + '/terminal-screen', route => route.fulfill({ json: { text: '隔离终端屏幕' } }))
  await context.route(target + '/terminal-delivery', route => route.fulfill({ json: null }))
  await context.route(target + '/terminal-recovery', route => route.fulfill({ json: null }))
  await context.route(target + '/terminal-key', route => {
    keys.push(route.request().postDataJSON().key)
    return route.fulfill({ json: { ok: true } })
  })
  await context.route(target + '/terminal-queue', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { items: [], paused: false } })
    received.push(await terminalPayload(route.request()))
    return route.fulfill({ json: { ok: true } })
  })
  await context.route('**/api/submissions', async route => {
    webSent.push(await terminalPayload(route.request()))
    return route.fulfill({ json: { session: web, queued: true } })
  })
  await context.route(webPath + '/queue/*/steer', route => {
    webSteered.push(route.request().postDataJSON())
    return route.fulfill({ json: { result: 'accepted' } })
  })
  const url = '/#sessions/claude-code/' + terminal.id
  await page.goto(url)
  await page.getByRole('button', { name: '终端屏幕' }).click()
  const screen = page.getByRole('complementary', { name: '终端屏幕' })
  const input = screen.getByRole('textbox', { name: '终端文本' })
  await expect(input).toHaveAttribute('placeholder', /运行中发送会排队/)
  await input.fill('第一行')
  await expect(input).toHaveCSS('height', '31px')
  await input.press('End')
  await input.press('Shift+Enter')
  await input.press('a')
  await expect(input).toHaveValue('第一行\na')
  await expect(input).toHaveCSS('height', '52px')
  await input.fill(Array.from({ length: 12 }, (_, i) => '行 ' + i).join('\n'))
  await expect(input).toHaveCSS('height', '178px')
  await input.fill('前半后半')
  await input.evaluate((field, bytes) => {
    const editor = field as HTMLTextAreaElement
    editor.setSelectionRange(2, 2)
    const data = new DataTransfer()
    for (const name of ['移除.png', '保留.png', '删标记.png']) {
      data.items.add(new File([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))], name, { type: 'image/png' }))
    }
    editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
  }, terminalPNG.toString('base64'))
  await expect(input).toHaveValue('前半[Image #1][Image #2][Image #3]后半')
  await expect.poll(() => input.evaluate(field => (field as HTMLTextAreaElement).selectionStart)).toBe(32)
  await screen.getByRole('button', { name: '移除图片 移除.png', exact: true }).click()
  await expect(input).toHaveValue('前半[Image #1][Image #2]后半')
  await input.fill('前半[Image #1]后半')
  await input.dispatchEvent('compositionstart')
  await input.dispatchEvent('keydown', { key: 'Enter' })
  await input.dispatchEvent('compositionend')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  await input.dispatchEvent('keydown', { key: 'Enter', repeat: true })
  await input.press('Escape')
  expect(received).toHaveLength(0)
  expect(keys).toHaveLength(0)
  await input.press('Enter')
  await expect.poll(() => received.length).toBe(1)
  expect(received[0]).toMatchObject({ text: '前半[Image #1]后半',
    images: [{ name: '保留.png', data: terminalPNG.toString('base64') }] })
  expect(received[0]?.guide).not.toBe(true)
  await expect(input).toHaveValue('')
  await expect(input).toBeFocused()
  await input.fill('快捷键引导')
  await input.press('Control+Enter')
  await expect.poll(() => received[1]?.guide).toBe(true)
  await expect(input).toHaveValue('')
  await expect(input).toBeEditable()
  await input.press('Escape')
  await expect.poll(() => keys).toEqual(['esc'])

  const settingsPage = await context.newPage()
  await settingsPage.goto('/#sessions/codex/' + web.id)
  if (isMobile) await settingsPage.getByRole('button', { name: '会话列表', exact: true }).click()
  const settings = await openSidebarSettings(settingsPage, isMobile)
  await expect(settings.getByRole('radio', { name: '排队' })).toBeChecked()
  await settings.getByRole('radio', { name: '引导' }).check()
  await settings.getByRole('button', { name: '关闭会话栏设置' }).click()
  await expect(input).toHaveAttribute('placeholder', /运行中发送将引导当前一轮/)
  await input.fill('偏好引导')
  await input.press('Enter')
  await expect.poll(() => received[2]?.guide).toBe(true)

  await settingsPage.reload()
  const editor = settingsPage.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill('网页会话也按偏好引导')
  await settingsPage.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => webSent.length).toBe(1)
  await expect.poll(() => webSteered.map(item => item.turnId)).toEqual(['active-web-turn'])
  expect(webSteered).toHaveLength(1)
  await settingsPage.close()
})

test('manual terminal renewal opens progress on the same link and exposes conflicting input for review', async ({ page, isMobile }) => {
  const session: Session = { ai: 'claude-code', id: 'local-iterm-renew-browser', name: '隔离换新标签', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'idle', liveTerminal: 'iterm2', terminalInput: true,
    archived: false, memoCount: 0, queueCount: 0 }
  const path = '**/api/sessions/claude-code/' + session.id
  let recovery: TerminalRecoveryView | null = null
  let submitted = 0
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' }))
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session], folders: [
    { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
  ] } }))
  await page.route(path, route => route.fulfill({ json: { session, messages: [], queue: [], memos: [], excerpts: [], turn: null } }))
  await page.route(path + '/terminal-screen', route => route.fulfill({ json: { text: '隔离标签画面' } }))
  await page.route(path + '/terminal-delivery', route => route.fulfill({ json: null }))
  await page.route(path + '/terminal-queue', route => route.fulfill({ json: { items: [], paused: false } }))
  await page.route(path + '/terminal-recovery', route => route.fulfill({ json: recovery }))
  await page.route(path + '/terminal-renew', route => {
    submitted++
    expect(route.request().postDataJSON().request_id).toBeTruthy()
    recovery = { id: 'manual', phase: 'renew', retries: 0, state: 'waiting', dueAt: 0, manual: true }
    return route.fulfill({ status: 202, json: recovery })
  })
  await page.route(path + '/terminal-renew-cancel', route => {
    expect(route.request().postDataJSON()).toEqual({ request_id: 'manual' })
    recovery = null
    return route.fulfill({ json: { ok: true } })
  })
  const url = '/#sessions/claude-code/' + session.id
  await page.goto(url)
  // 桌面走会话行右键菜单；触屏没有右键，才用工具栏「会话操作」。
  if (isMobile) await page.getByRole('button', { name: '会话操作' }).click()
  else await page.locator('.session-row .session-link').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: '换新', exact: true }).click()
  const screen = page.getByRole('complementary', { name: '终端屏幕' })
  await expect(screen.getByText('终端换新 · 等待终端结果')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(session.id + '$'))
  expect(submitted).toBe(1)
  recovery = { ...recovery!, state: 'review', issue: '新线程已有其他输入或回答' }
  await expect(screen.getByText('新线程已有其他输入或回答')).toBeVisible()
  await screen.getByRole('button', { name: '结束换新' }).click()
  await expect(screen.getByRole('button', { name: '结束换新' })).toHaveCount(0)
  expect(submitted).toBe(1)
  session.terminalInput = undefined
  await page.reload()
  await expect(page.getByRole('heading', { name: session.name })).toBeVisible()
  await expect(page.getByRole('button', { name: '会话操作' })).toHaveCount(0)
})

for (const outcome of ['not received', 'receipt lost', 'original changed', 'protection released'] as const) {
  test(`terminal queue edit saved locally survives reload when ${outcome}`, async ({ page }) => {
    const session: Session = { ai: 'claude-code', id: 'local-iterm-edit-recovery', name: '终端改稿恢复', folder: 'iterm', parent: null,
      updatedAt: 1, status: 'idle', liveTerminal: 'iterm2', terminalInput: true, archived: false, memoCount: 0, queueCount: 1 }
    const path = '**/api/sessions/claude-code/' + session.id
    const originalRevision = 'a'.repeat(64)
    const row: TerminalQueueItem = { id: 'held-message', text: '原来的待发消息', state: 'pending', editRevision: originalRevision }
    const savedText = '保留的终端改稿 [Image #1]'
    const writes: { operation: string; token: string }[] = []
    let receipt: string | undefined
    let applications = 0
    await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
    await page.route('**/api/events', route => route.abort())
    await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session], folders: [
      { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
    ] } }))
    await page.route(path, route => route.fulfill({ json: { session, messages: [], queue: [], memos: [], excerpts: [], turn: null } }))
    await page.route(path + '/terminal-screen', route => route.fulfill({ json: { text: '隔离终端' } }))
    await page.route(path + '/terminal-delivery', route => route.fulfill({ json: null }))
    await page.route(path + '/terminal-recovery', route => route.fulfill({ json: null }))
    await page.route(path + '/terminal-queue', route => route.fulfill({ json: { items: [row], paused: true } }))
    await page.route(path + '/terminal-queue-edit', async route => {
      const edit = await terminalPayload(route.request())
      expect(edit.request_id).toBe(row.id)
      if (edit.action === 'start') {
        row.editToken = edit.edit_token
        return route.fulfill({ json: { ok: true } })
      }
      expect(edit).toMatchObject({ action: 'save', text: savedText, retain: [], imageNumbering: 'final', revision: originalRevision,
        operation: expect.any(String), images: [{ name: '终端原图.png', data: terminalPNG.toString('base64') }] })
      writes.push({ operation: edit.operation, token: edit.edit_token })
      if (writes.length === 1 && outcome !== 'receipt lost') return route.fulfill({ status: 503, json: { detail: '测试保存中断' } })
      if (writes.length === 2 && outcome === 'not received') return route.fulfill({ status: 503, json: { detail: '暂未恢复' } })
      if (edit.operation === receipt) return route.fulfill({ json: { ok: true } })
      if (row.editRevision !== edit.revision || row.editToken !== edit.edit_token) return route.fulfill({ status: 409, json: {} })
      applications++
      receipt = edit.operation
      row.text = edit.text
      row.images = ['终端原图.png']
      row.editRevision = 'b'.repeat(64)
      delete row.editToken
      if (writes.length === 1) return route.fulfill({ status: 503, json: { detail: '测试保存中断' } })
      return route.fulfill({ json: { ok: true } })
    })
    await page.goto('/#sessions/claude-code/' + session.id)
    const open = page.getByRole('button', { name: '终端屏幕', exact: true })
    const screen = page.getByRole('complementary', { name: '终端屏幕' })
    await open.click()
    const item = screen.locator('[data-terminal-item="held-message"]')
    const draft = item.getByRole('textbox', { name: '待发正文' })
    await item.getByRole('button', { name: '编辑消息', exact: true }).click()
    await draft.fill('保留的终端改稿')
    await item.getByLabel('添加待发图片').setInputFiles({ name: '终端原图.png', mimeType: 'image/png', buffer: terminalPNG })
    await draft.press('Enter')
    await expect(screen.getByRole('alert')).toHaveText('测试保存中断')
    if (outcome === 'original changed') {
      row.text = '另一个窗口的终端正文'
      row.editRevision = 'c'.repeat(64)
      delete row.editToken
    }
    if (outcome === 'protection released') delete row.editToken
    await page.reload()
    if (!(await screen.isVisible())) await open.click()
    const recovery = screen.getByRole('region', { name: '待同步的排队改稿' })
    await expect.poll(() => writes.length, { timeout: 7000 }).toBe(outcome === 'not received' ? 3 : 2)
    expect(writes[1]).toEqual(writes[0])
    if (outcome === 'not received') expect(writes[2]).toEqual(writes[0])
    if (outcome === 'original changed') {
      await expect(recovery.getByRole('status')).toHaveText('排队改稿待核对')
      await recovery.getByRole('button', { name: '查看改稿' }).click()
      await expect(recovery.getByText('另一个窗口的终端正文', { exact: false })).toBeVisible()
      await expect(recovery.getByLabel('本机改稿')).toHaveValue(savedText)
      await expect(recovery.getByRole('link', { name: '终端原图.png' })).toHaveAttribute('href', /^blob:/)
      await recovery.getByRole('button', { name: '继续编辑' }).click()
      await expect(screen.getByRole('alert')).toContainText('原终端消息或编辑状态已变化')
      expect(applications).toBe(0)
      await expect(draft).toHaveCount(0)
      return
    }
    if (outcome === 'protection released') {
      await expect(recovery.getByRole('status')).toHaveText('排队改稿待核对')
      await recovery.getByRole('button', { name: '继续编辑' }).click()
      await expect(draft).toHaveValue(savedText)
      await expect(item.getByRole('button', { name: '预览 终端原图.png' })).toBeVisible()
      await draft.press('Enter')
      await expect(draft).toHaveCount(0)
      expect(writes[2]?.token).not.toBe(writes[0]?.token)
      expect(writes[2]?.operation).not.toBe(writes[0]?.operation)
    }
    await expect(recovery).toHaveCount(0)
    await expect(item).toContainText('保留的终端改稿')
    expect(applications).toBe(1)
  })
}

test('terminal queue edits resume after reload, retry atomically, and release on cancel', async ({ page, isMobile }) => {
  const session: Session = { ai: 'claude-code', id: 'terminal-edit-browser', name: '待发消息编辑', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'idle', liveTerminal: 'iterm2', terminalInput: true,
    archived: false, memoCount: 0, queueCount: 0 }
  const imageDigests = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]
  const guide: TerminalQueueItem = { id: 'guide', state: 'pending', guide: true, text: '原引导 [Image #1]',
    images: ['保留一.png', '排除.png', '保留三.png'], imageDigests }
  const plain: TerminalQueueItem = { id: 'plain', state: 'pending', text: '普通排队消息' }
  const items: TerminalQueueItem[] = [guide, plain,
    { id: 'barrier', state: 'pending', text: '', pause: { resumeAt: null } },
    { id: 'model', state: 'pending', text: '', modelControl: { model: 'sonnet' } },
    { id: 'sending', state: 'sending', text: '发送中的消息' },
  ]
  const path = '**/api/sessions/claude-code/' + session.id
  const planned: Session = { ...session, id: 'planned-terminal-branch', name: '独立并行任务', folder: 'automatic-plan',
    liveTerminal: undefined, terminalInput: undefined }
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"ready"}\n\n' }))
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session, planned], folders: [
    { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false },
    { id: 'automatic-plan', name: '终端并行会话', harness: 'claude-code', source: 'automatic', color: '#8a71a8', writable: false },
  ] } }))
  await page.route(path, route => route.fulfill({ json: { session, messages: [], queue: [], memos: [], excerpts: [], turn: null } }))
  await page.route('**/api/sessions/claude-code/' + planned.id, route => route.fulfill({ json: { session: planned,
    queue: [], memos: [], excerpts: [], turn: null, messages: [{ id: 'branch-original', role: 'user', text: '分流后会话正文',
      createdAt: Date.now(), attachments: [] }] } }))
  await page.route(path + '/terminal-screen', route => route.fulfill({ json: { text: '隔离终端' } }))
  await page.route(path + '/terminal-delivery', route => route.fulfill({ json: null }))
  await page.route(path + '/terminal-recovery', route => route.fulfill({ json: null }))
  let autoPlan: { model: string; resource: string; effort: string } | null = null
  let plan: QueuePlanView | undefined
  let queueReads = 0
  await page.route(path + '/terminal-queue', route => {
    queueReads++
    return route.fulfill({ json: { items, paused: false, autoPlan, plan } })
  })
  const imageReads: number[] = []
  await page.route(path + '/terminal-queue-image/guide/*', route => {
    const address = new URL(route.request().url())
    const slot = Number(address.pathname.split('/').at(-1))
    // 缩略图会随重渲染并发取图；保存后旧的 slot URL 可能晚到，只校验摘要格式。
    expect(address.searchParams.get('digest')).toMatch(/^[0-9a-f]{64}$/)
    imageReads.push(slot)
    return route.fulfill({ contentType: 'image/png', body: terminalPNG })
  })
  await page.route(path + '/terminal-queue-plan', route => {
    const body = route.request().postDataJSON()
    if (body.action === 'configure') autoPlan = body.enabled ? { model: '', resource: '', effort: '' } : null
    else if (body.action === 'start') plan = { id: 'tested-plan', state: 'applied', count: 5, summary: '同组任务已排好',
      parallel: [{ task: '独立并行任务', ids: ['plan-extra-0', 'plan-extra-1'] },
        { task: '状态已变更的任务', ids: ['plan-extra-2'] }],
      branches: [{ task: '独立并行任务', ids: ['plan-extra-0', 'plan-extra-1'],
        session: { ai: 'claude-code', id: 'planned-terminal-branch' } }] }
    else { expect(body.action).toBe('dismiss'); plan = undefined }
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(path + '/terminal-queue-guide', route => {
    expect(route.request().postDataJSON()).toEqual({ request_id: plain.id })
    expect(plain.editToken).toBeUndefined()
    plain.guide = true
    return route.fulfill({ json: { ok: true } })
  })

  let allowFirstStart!: () => void
  const firstStart = new Promise<void>(resolve => { allowFirstStart = resolve })
  const edits: Awaited<ReturnType<typeof terminalPayload>>[] = []
  let failSave = true
  let failCancel = true
  await page.route(path + '/terminal-queue-edit', async route => {
    expect(route.request().method()).toBe('POST')
    const edit = await terminalPayload(route.request())
    edits.push(edit)
    const item = items.find(row => row.id === edit.request_id)!
    expect(item.state).toBe('pending')
    if (edit.action === 'start') {
      expect(edit).toEqual({ request_id: item.id, edit_token: expect.any(String), action: 'start', images: [] })
      if (item.editToken) expect(edit.edit_token).toBe(item.editToken)
      if (edits.length === 1) {
        await firstStart
        item.text = '先完成的并发修改 [Image #2] [Image #3]'
      }
      item.editToken = edit.edit_token
    } else {
      expect(edit.edit_token).toBe(item.editToken)
      if (edit.action === 'save') {
        if (item === guide) expect(edit).toMatchObject({ request_id: guide.id,
          text: '修改后的引导 [Image #1] [Image #2]\n保留换行 [Image #3]', retain: [0, 2], imageNumbering: 'final',
          images: [{ name: '新图.png', data: terminalPNG.toString('base64') }] })
        else expect(edit).toMatchObject({ request_id: plain.id, text: '移出编辑区保存', retain: [], images: [], imageNumbering: 'final' })
        if (item === guide && failSave) {
          failSave = false
          return route.fulfill({ status: 422, json: { detail: '待发消息暂时无法保存' } })
        }
        item.text = edit.text
        item.images = [...edit.retain.map((slot: number) => item.images![slot]), ...edit.images.map((image: { name: string }) => image.name)]
        item.imageDigests = [...edit.retain.map((slot: number) => item.imageDigests![slot]), ...edit.images.map(() => 'd'.repeat(64))]
      } else {
        expect(edit).toEqual({ request_id: plain.id, edit_token: plain.editToken, action: 'cancel', images: [] })
        if (failCancel) {
          failCancel = false
          return route.fulfill({ status: 409, json: { detail: '暂时无法取消编辑' } })
        }
      }
      delete item.editToken
    }
    return route.fulfill({ json: { ok: true } })
  })

  await page.goto('/#sessions/claude-code/' + session.id)
  const openScreen = page.getByRole('button', { name: '终端屏幕' })
  await openScreen.click()
  const screen = page.getByRole('complementary', { name: '终端屏幕' })
  const outbox = screen.getByRole('list', { name: '终端发件箱' })
  const guideRow = outbox.locator('[data-terminal-item="guide"]')
  const plainRow = outbox.locator('[data-terminal-item="plain"]')
  const editMessage = { name: '编辑消息', exact: true }
  const draft = outbox.getByRole('textbox', { name: '待发正文' })
  async function preview(name: string, remote: boolean) {
    const trigger = guideRow.getByRole('button', { name: `预览 ${name}`, exact: true })
    if (isMobile) await trigger.tap()
    else await trigger.hover()
    const image = page.getByRole('tooltip').getByRole('img', { name, exact: true })
    await expect(image).toBeVisible()
    await expect(image).toHaveAttribute('src', remote ? /terminal-queue-image/ : /^blob:/)
    expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
    if (isMobile) await trigger.tap()
    else await page.mouse.move(0, 0)
    await expect(image).toHaveCount(0)
  }
  try {
    await expect(outbox.getByRole('button', editMessage)).toHaveCount(2)
    expect([...imageReads].sort()).toEqual([0, 1, 2])
    await expect(guideRow.getByRole('group', { name: '终端待发附件' }).locator('.queued-image-thumb')).toHaveCount(3)
    await expect(guideRow).not.toContainText('[Image #1]')
    await preview('保留一.png', true)
    await preview('保留三.png', true)
    expect([...new Set(imageReads)].sort()).toEqual([0, 1, 2])
    if (isMobile) await guideRow.getByRole('button', editMessage).tap()
    else await guideRow.locator('.terminal-queued-text').dblclick({ position: { x: 8, y: 7 } })
    await expect(plainRow.getByRole('button', editMessage)).toBeDisabled()
    await expect(draft).toHaveCount(0)
  } finally { allowFirstStart() }
  await expect(draft).toHaveValue('先完成的并发修改 [Image #2] [Image #3]')
  await expect(draft).toBeFocused()
  await expect(guideRow).toContainText('编辑中')
  const token = guide.editToken
  expect(token).toBeTruthy()
  await page.reload()
  if (!(await screen.isVisible())) await openScreen.click()
  await guideRow.getByRole('button', { name: '继续编辑' }).click()
  await expect(draft).toHaveValue('先完成的并发修改 [Image #2] [Image #3]')
  expect(guide.editToken).toBe(token)
  await draft.fill('修改后的引导 [Image #1] [Image #3]')
  await draft.press('End')
  await draft.press('Shift+Enter')
  await page.keyboard.insertText('保留换行')
  await guideRow.getByRole('button', { name: '移除待发附件 排除.png' }).click()
  await expect(draft).toHaveValue('修改后的引导 [Image #1] [Image #2]\n保留换行')
  await guideRow.getByLabel('添加待发图片').setInputFiles({ name: '新图.png', mimeType: 'image/png', buffer: terminalPNG })
  for (const type of ['paste', 'drop']) {
    const name = type + '.png'
    await draft.evaluate((field, { type, name, bytes }) => {
      const files = new DataTransfer()
      files.items.add(new File([Uint8Array.from(atob(bytes), character => character.charCodeAt(0))], name, { type: 'image/png' }))
      field.dispatchEvent(type === 'paste' ? new ClipboardEvent(type, { bubbles: true, clipboardData: files }) :
        new DragEvent(type, { bubbles: true, dataTransfer: files }))
    }, { type, name, bytes: terminalPNG.toString('base64') })
    await expect(draft).toHaveValue(/\[Image #3\] \[Image #4\]$/)
    await guideRow.getByRole('button', { name: '移除新增附件 ' + name }).click()
  }
  const editedText = '修改后的引导 [Image #1] [Image #2]\n保留换行 [Image #3]'
  await preview('保留一.png', true)
  await preview('新图.png', false)
  await expect(draft).toHaveValue(editedText)
  expect(edits.map(edit => edit.action)).toEqual(['start', 'start'])
  await draft.dispatchEvent('keydown', { key: 'Enter', isComposing: true, cancelable: true })
  await expect(draft).toBeVisible()
  expect(edits.map(edit => edit.action)).toEqual(['start', 'start'])
  await draft.press('Enter')
  await expect(screen.getByRole('alert')).toContainText('待发消息暂时无法保存')
  await expect(draft).toHaveValue(editedText)
  await expect(guideRow.getByRole('button', { name: '预览 新图.png' })).toBeVisible()
  await expect(guideRow.getByRole('button', { name: '预览 排除.png' })).toHaveCount(0)
  expect(guide.editToken).toBe(token)
  await draft.press('Enter')
  await expect(draft).toHaveCount(0)
  await expect(guideRow).toContainText('修改后的引导')
  await expect(guideRow.getByRole('group', { name: '终端待发附件' }).locator('.queued-image-thumb')).toHaveCount(3)
  await expect(guideRow.getByRole('button', { name: '预览 新图.png' })).toBeVisible()
  await expect(guideRow).toContainText('引导')
  await expect(guideRow).toContainText('排队中')
  expect(guide.images).toEqual(['保留一.png', '保留三.png', '新图.png'])
  expect(guide.editToken).toBeUndefined()
  await plainRow.getByRole('button', editMessage).click()
  await draft.fill('取消后应丢弃这份草稿')
  await draft.press('Escape')
  await expect(screen.getByRole('alert')).toContainText('暂时无法取消编辑')
  await expect(draft).toHaveValue('取消后应丢弃这份草稿')
  await draft.press('Escape')
  await expect(draft).toHaveCount(0)
  await expect(plainRow).toContainText('普通排队消息')
  await expect(plainRow.getByRole('button', editMessage)).toBeEnabled()
  expect(plain.editToken).toBeUndefined()
  await plainRow.getByRole('button', editMessage).click()
  await draft.fill('移出编辑区保存')
  await screen.getByRole('textbox', { name: '终端文本' }).focus()
  await expect(draft).toHaveCount(0)
  await expect(plainRow).toContainText('移出编辑区保存')
  expect(edits.map(edit => edit.action)).toEqual(['start', 'start', 'save', 'save', 'start', 'cancel', 'cancel', 'start', 'save'])
  const menu = page.getByRole('menu', { name: '队列操作' })
  const openPlanMenu = () => openContext(page, plainRow.locator('.terminal-queued-text'), menu, isMobile, { x: 62, y: 8 })
  const openPlan = async () => {
    await openPlanMenu()
    await menu.getByRole('menuitem', { name: 'AI 排程', exact: true }).click()
  }
  await openPlan()
  const automatic = menu.getByRole('menuitemcheckbox', { name: '自动调度', exact: true })
  const manual = menu.getByRole('menuitem', { name: '立即排程', exact: true })
  await expect(automatic).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  items.push(...Array.from({ length: 4 }, (_, i): TerminalQueueItem => ({ id: 'plan-extra-' + i, text: '排程任务 ' + i, state: 'pending' })))
  await openPlan()
  await expect(automatic).toBeEnabled()
  let reads = queueReads
  await automatic.click()
  await expect.poll(() => queueReads).toBeGreaterThan(reads)
  await openPlan()
  await expect(automatic).toHaveAttribute('aria-checked', 'true')
  reads = queueReads
  await automatic.click()
  await expect.poll(() => queueReads).toBeGreaterThan(reads)
  await openPlan()
  await expect(automatic).toHaveAttribute('aria-checked', 'false')
  await manual.click()
  await expect(screen.getByText(/同组任务已排好/)).toBeVisible()
  await expect(screen.getByText(/另开 2 个会话并行：独立并行任务；状态已变更的任务/)).toBeVisible()
  await screen.getByRole('button', { name: '收起', exact: true }).click()
  await expect(screen.getByText(/同组任务已排好/)).toHaveCount(0)
  await plainRow.getByRole('button', { name: '转为引导' }).click()
  await expect(plainRow.getByText('引导', { exact: true })).toBeVisible()
  await expect(plainRow.getByRole('button', { name: '转为引导' })).toHaveCount(0)
})

test('terminal queue menu opens on the row and acts at that queue position', async ({ page, isMobile }) => {
  const session: Session = { ai: 'claude-code', id: 'local-iterm-row-menu', name: '终端队列菜单', folder: 'iterm', parent: null,
    updatedAt: 1, status: 'idle', liveTerminal: 'iterm2', terminalInput: true, archived: false, memoCount: 0, queueCount: 1 }
  const path = '**/api/sessions/claude-code/' + session.id
  const items: TerminalQueueItem[] = [
    { id: 'message', text: '从这条终端消息打开菜单', state: 'pending' },
    { id: 'held', text: '被其他窗口保护的消息', state: 'pending', editToken: 'editor-other' },
    { id: 'sending', text: '正在发送的终端消息', state: 'sending' },
  ]
  const placements: { kind: string; anchor: string; side: string }[] = []
  const savedComments: string[] = []
  const planWrites: unknown[] = []
  let autoPlan: { model: string; resource: string; effort: string } | null = null
  let plan: QueuePlanView | undefined
  await page.route('**/api/**', route => route.fulfill({ status: 404, json: {} }))
  await page.route('**/api/events', route => route.abort())
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session], folders: [
    { id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', writable: false },
  ] } }))
  await page.route(path, route => route.fulfill({ json: { session, messages: [], queue: [], memos: [], excerpts: [], turn: null } }))
  await page.route(path + '/terminal-screen', route => route.fulfill({ json: { text: '只读验收终端' } }))
  await page.route(path + '/terminal-delivery', route => route.fulfill({ json: null }))
  await page.route(path + '/terminal-recovery', route => route.fulfill({ json: null }))
  let queueReads = 0
  await page.route(path + '/terminal-queue', route => {
    queueReads++
    return route.fulfill({ json: { items, paused: true, autoPlan, plan, settings: { model: 'sonnet' } } })
  })
  for (const kind of ['barrier', 'model']) await page.route(path + '/terminal-queue-' + kind, route => {
    const body = route.request().postDataJSON()
    expect(body.edit).toBe(false)
    const item: TerminalQueueItem = { id: body.request_id, text: '', state: 'pending' }
    if (kind === 'barrier') {
      expect(body.resumeAt).toBeNull()
      item.pause = { resumeAt: null }
    } else {
      expect(body.settings).toEqual({ model: 'opus' })
      item.modelControl = body.settings
    }
    const { anchor, side } = body.placement
    placements.push({ kind, anchor, side })
    const index = items.findIndex(row => row.id === anchor)
    expect(index).toBeGreaterThanOrEqual(0)
    items.splice(index + (side === 'after' ? 1 : 0), 0, item)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(path + '/terminal-queue-remove', route => {
    const index = items.findIndex(row => row.id === route.request().postDataJSON().request_id)
    expect(items[index]?.pause).toEqual({ resumeAt: null })
    items.splice(index, 1)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(path + '/terminal-queue-comment', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ request_id: 'message', action: 'create', remark: '菜单新增的批注' })
    savedComments.push(body.remark)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(path + '/terminal-queue-plan', route => {
    const body = route.request().postDataJSON()
    planWrites.push(body)
    if (body.action === 'configure') autoPlan = body.enabled ? { model: '', resource: '', effort: '' } : null
    if (body.action === 'start') plan = { id: 'menu-planning', state: 'running', count: 5 }
    return route.fulfill({ json: { ok: true } })
  })

  await page.goto('/#sessions/claude-code/' + session.id)
  await page.getByRole('button', { name: '终端屏幕', exact: true }).click()
  const screen = page.getByRole('complementary', { name: '终端屏幕' })
  const queue = screen.getByRole('list', { name: '终端发件箱' })
  const row = queue.locator('[data-terminal-item="message"]')
  const text = row.locator('.terminal-queued-text')
  const menu = page.getByRole('menu', { name: '队列操作' })
  const automatic = menu.getByRole('menuitemcheckbox', { name: '自动调度', exact: true })
  const manual = menu.getByRole('menuitem', { name: '立即排程', exact: true })
  const comment = menu.getByRole('menuitem', { name: '评论', exact: true })
  const show = async () => {
    await expect(row.getByRole('button', { name: '编辑消息', exact: true })).toBeEnabled()
    await openContext(page, text, menu, isMobile, { x: 62, y: 8 })
  }
  const openPlan = async () => {
    await show()
    await menu.getByRole('menuitem', { name: 'AI 排程', exact: true }).click()
  }
  await show()
  await expect(comment).toBeFocused()
  await menu.getByRole('menuitem', { name: 'AI 排程', exact: true }).click()
  await expect(automatic).toBeDisabled()
  await expect(manual).toBeDisabled()
  await expect(menu.getByRole('menuitem', { name: '删除控制项' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(row).toBeFocused()

  for (const id of ['held', 'sending']) {
    await queue.locator(`[data-terminal-item="${id}"] .terminal-queued-text`).dispatchEvent('contextmenu',
      { bubbles: true, cancelable: true, button: 2 })
    await expect(menu).toHaveCount(0)
  }
  expect(await text.evaluate(element => {
    const selection = window.getSelection()!
    selection.selectAllChildren(element)
    const native = element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
    selection.removeAllRanges()
    return native
  })).toBe(true)
  await expect(menu).toHaveCount(0)
  await row.press('Shift+F10')
  await comment.click()
  const note = screen.getByRole('textbox', { name: '批注', exact: true })
  await expect(note).toBeFocused()
  await note.fill('菜单新增的批注')
  await screen.getByRole('button', { name: '保存批注' }).click()
  await expect(note).toHaveCount(0)
  expect(savedComments).toEqual(['菜单新增的批注'])
  for (const [side, label] of [['before', '在此前暂停'], ['after', '在此后暂停']]) {
    await show()
    await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
    await menu.getByRole('menuitem', { name: label }).click()
    await expect.poll(() => placements.at(-1)).toEqual({ kind: 'barrier', anchor: 'message', side })
  }
  const pause = queue.getByText('暂停器 · 手动继续', { exact: true }).first()
  await openContext(page, pause, menu, isMobile, { x: 62, y: 8 })
  await expect(comment).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await expect(menu.getByRole('menuitem', { name: '在此前暂停' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '删除控制项' }).click()
  await expect(queue.getByText('暂停器 · 手动继续', { exact: true })).toHaveCount(1)
  await show()
  await menu.getByRole('menuitem', { name: '队列控制', exact: true }).click()
  await menu.getByRole('menuitem', { name: '在此后切换当前模型' }).click()
  const model = screen.getByRole('textbox', { name: '模型', exact: true })
  await expect(model).toHaveValue('sonnet')
  await model.fill('opus')
  await screen.getByRole('button', { name: '保存模型控制' }).click()
  await expect(queue.getByText('模型控制 · 模型 opus')).toBeVisible()
  expect(placements.at(-1)).toEqual({ kind: 'model', anchor: 'message', side: 'after' })

  items.push(...Array.from({ length: 4 }, (_, index): TerminalQueueItem =>
    ({ id: 'extra-' + index, text: '候选项 ' + index, state: 'pending' })))
  await expect(queue.locator('[data-terminal-item="extra-3"]')).toBeVisible()
  await openPlan()
  await expect(automatic).toBeEnabled()
  await expect(manual).toBeEnabled()
  const reads = queueReads
  await automatic.click()
  await expect.poll(() => queueReads).toBeGreaterThan(reads)
  await openPlan()
  await expect(automatic).toHaveAttribute('aria-checked', 'true')
  await manual.click()
  await expect(screen.getByText(/AI 调度中：正在分析 5 条排队的消息，排好再发下一条/)).toBeVisible()
  await openPlan()
  await expect(manual).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  expect(planWrites).toEqual([{ action: 'configure', enabled: true }, { action: 'start' }])
})

test('terminal timeline keeps loaded history while a new native thread arrives', async ({ page }) => {
  await page.clock.install()
  const session: Session = { ai: 'claude-code', id: 'local-iterm-browser-history', name: '跨线程终端', folder: 'iterm',
    parent: null, updatedAt: Date.now(), status: 'idle', liveTerminal: 'iterm2', archived: false, memoCount: 0, queueCount: 0 }
  const row = (segment: number, offset: number, text: string): ChatMessage => ({
    id: 'part-' + segment + '-' + offset, role: 'user', text, createdAt: session.updatedAt,
    terminalPosition: [segment, offset, 0],
  })
  const older: ChatMessage = { ...row(1, 10, '旧线程早期记录'), terminalComments: [
    { id: 'bound-note', remark: '发出后跟回原消息的批注', tag: '原标签', author: '原作者', createdAt: session.updatedAt },
  ] }
  const oldTail = row(1, 90, '旧线程最近记录')
  const successor = row(2, 90, '新线程最新记录')
  const successorFirst = row(2, 10, '新线程早期记录')
  let head = 1
  const cursors: string[] = []
  await page.route('**/api/overview', route => route.fulfill({ json: { mode: 'native', sessions: [session],
    folders: [{ id: 'iterm', name: 'iTerm2', harness: 'claude-code', source: 'terminal', color: '#6e8099', writable: false }] } }))
  await page.route('**/api/sessions/claude-code/' + session.id, route => route.fulfill({ json: {
    session, terminalThread: head, messages: [head === 1 ? oldTail : successor], nextBefore: 't.' + head + '.90',
    queue: [], memos: [], excerpts: [], turn: null,
  } }))
  await page.route('**/api/sessions/claude-code/' + session.id + '/history?before=*', route => {
    const before = new URL(route.request().url()).searchParams.get('before')!
    cursors.push(before)
    return route.fulfill({ json: { messages: before === 't.1.90' ? [older] : [oldTail, successorFirst],
      nextBefore: before === 't.1.90' ? null : 't.1.90' } })
  })
  await page.goto('/#sessions/claude-code/' + session.id)
  await expect(page.getByText(oldTail.text, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '加载更早的对话' }).click()
  await expect(page.getByText(older.text, { exact: true })).toBeVisible()
  await expect(page.getByRole('list', { name: '消息批注' })).toContainText('发出后跟回原消息的批注')
  head = 2
  await page.clock.fastForward(20_100)
  await expect(page.getByText(successor.text, { exact: true })).toBeVisible()
  await expect(page.getByText(oldTail.text, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '加载更早的对话' }).click()
  const ordered = page.locator('article p').filter({ hasText: /线程(?:最|早|近)/ })
  await expect(ordered).toHaveText([older.text, oldTail.text, successorFirst.text, successor.text])
  expect(cursors).toEqual(['t.1.90', 't.2.90'])
  expect(new URL(page.url()).hash).toBe('#sessions/claude-code/' + session.id)
})

test('closed iTerm2 tabs can reopen and search their archive on the original link', async ({ page, isMobile }) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-terminal-archive-browser-'))
  const home = join(scratch.path, 'claude')
  const project = join(home, 'projects', 'fixture')
  mkdirSync(project, { recursive: true })
  const target = { ai: 'claude-code', id: 'local-iterm-archived-browser' } as const
  const session: Session = { ...target, name: '归档终端标题', cwd: join(scratch.path, 'fixture-project'),
    folder: 'local-claude-terminals', status: 'idle', archived: false, liveTerminal: 'iterm2', updatedAt: Date.now(),
    parent: null, queueCount: 0, memoCount: 0 }
  const db = new Repository(join(scratch.path, 'native.sqlite'))
  try {
    const history = new TerminalHistory(db.db)
    history.remember(session, 'archived-first-thread')
    history.remember(session, 'archived-successor')
  } finally { db.close() }
  const record = (text: string) => JSON.stringify({ type: 'user', message: { content: text } }) + '\n'
  writeFileSync(join(project, 'archived-first-thread.jsonl'),
    Array.from({ length: 42 }, (_, index) => record('归档旧线程 ' + (index + 1))).join(''))
  writeFileSync(join(project, 'archived-successor.jsonl'), record('归档接替线程'))
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0',
    LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_TERMINAL_CLAUDE_HOME: home,
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: resolve('tests/codex-permissions-fixture.mjs'),
    LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    const origin = await listening(server)
    const route = '#sessions/claude-code/' + target.id
    const present = await page.request.head(origin + '/api/' + route.slice(1))
    expect(present.status()).toBe(204)
    expect(await present.body()).toHaveLength(0)
    await page.goto(origin + '/' + route)
    await expect(page.getByRole('heading', { name: session.name })).toBeVisible()
    await expect(page.getByText('归档接替线程', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '终端屏幕' })).toHaveCount(0)
    await page.getByRole('button', { name: '加载更早的对话' }).click()
    await expect(page.getByText('归档旧线程 1', { exact: true })).toBeVisible()
    if (isMobile) await page.getByRole('button', { name: '会话列表' }).click()
    const search = page.getByRole('searchbox', { name: '搜索归档' })
    await search.fill('archived-first-thread')
    const group = page.getByRole('region', { name: 'Claude Code 归档' })
    await expect(group.getByRole('link', { name: session.name })).toHaveAttribute('href', route)
  } finally {
    server.kill()
    await closed
    scratch.remove()
  }
})
