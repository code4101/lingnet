import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'
import { openSidebarSettings } from './context-menu.ts'

test('sidebar retry settings affect the dispatcher, keep existing deadlines, and survive reopening', async ({ page, isMobile }) => {
  const temporary = join(tmpdir(), 'codeyun')
  mkdirSync(temporary, { recursive: true })
  const scratch = mkdtempDisposableSync(join(temporary, 'lingnet-chat-retry-'))
  const root = scratch.path
  const log = join(root, 'attempts.jsonl')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0',
    LINGNET_HOST_VERIFY_URL: '', LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: root,
    LINGNET_CODEX_EXECUTABLE: resolve('tests/native-retry-fixture.mjs'),
    LINGNET_CODEX_ENV_RETRY_LOG: log, LINGNET_CODEX_ENV_RETRY_FAILURES: '2',
    LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_RETRY_DELAY_MS: '8000', LINGNET_THREAD_RETRIES: '3',
  } })
  const exited = once(server, 'close')
  try {
    const base = await listening(server)
    const api = createClient(`${base}/api`)
    await page.goto(base)
    const sidebar = page.getByRole('complementary', { name: '会话列表' })
    const open = async () => {
      await openSidebarSettings(page, isMobile, sidebar)
    }
    await open()
    const settings = page.getByRole('dialog', { name: '会话栏设置' })
    const attempts = settings.getByRole('spinbutton', { name: '自动继续次数' })
    const delay = settings.getByRole('spinbutton', { name: '重试间隔（秒）' })
    await expect(attempts).toHaveValue('3')
    await expect(delay).toHaveValue('8')
    let reject = true
    await page.route('**/api/runtime/chat-retry', route => {
      if (reject && route.request().method() === 'PUT') {
        reject = false
        return route.fulfill({ status: 503, json: { detail: '测试期间暂停保存' } })
      }
      return route.continue()
    })
    await attempts.fill('1')
    await attempts.press('Enter')
    await expect(settings.getByRole('alert')).toContainText('测试期间暂停保存')
    await expect(attempts).toHaveValue('3')
    await attempts.fill('1')
    await attempts.press('Enter')
    await expect.poll(() => api.chatRetrySettings()).toMatchObject({ limit: 1, revision: 1 })
    await expect(delay).toBeEnabled()
    await delay.fill('2')
    await delay.press('Enter')
    await expect.poll(() => api.chatRetrySettings()).toEqual({ limit: 1, delayMs: 2000, revision: 2 })

    const session = { ai: 'codex', id: 'retry-preferences-proof' } as const
    await api.send({ id: 'retry-preferences-item', target: { draft: { ...session, folder: 'default', parent: null } },
      text: 'retry settings proof', files: [] })
    const records = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { at: number; previous: string | null })
    await expect.poll(async () => (await api.conversation(session)).queue[0]?.retryAt).toBeTruthy()
    const due = (await api.conversation(session)).queue[0]!.retryAt!
    expect(due - records()[0]!.at).toBeGreaterThanOrEqual(1950)
    expect(due - records()[0]!.at).toBeLessThan(2800)
    await attempts.fill('0')
    await attempts.press('Enter')
    await expect.poll(() => api.chatRetrySettings()).toEqual({ limit: 0, delayMs: 2000, revision: 3 })
    const close = settings.getByRole('button', { name: '关闭会话栏设置' })
    await expect(close).toBeEnabled()
    await close.click()
    await page.goto(`${base}/#sessions/codex/${session.id}`)
    await expect(page.getByText('recovered proof', { exact: true })).toBeVisible({ timeout: 10_000 })
    expect(records().map(attempt => attempt.previous)).toEqual([null, 'native-generation-0', null])
    expect(records()[1]!.at).toBeGreaterThanOrEqual(due)
    expect((await api.conversation(session)).messages.map(message => message.text)).toEqual(['retry settings proof', 'recovered proof'])

    await open()
    await expect(attempts).toHaveValue('0')
    await expect(delay).toHaveValue('2')
  } finally { server.kill(); await exited; scratch.remove() }
})

test('four native handoffs and a crash after final evidence preserve the conversation and drain its queue', async ({ page }, info) => {
  test.setTimeout(60_000)
  const root = mkdtempSync(join(tmpdir(), 'lingnet-rollover-'))
  const log = join(root, 'attempts.jsonl')
  const target = { ai: 'codex', id: 'stable-conversation' } as const
  const path = `/#sessions/${target.ai}/${target.id}`
  let port = '0'
  let stop: (() => Promise<void>) | undefined
  async function start(crashAfterFinal = false) {
    const repository = pathToFileURL(resolve('server/repository.ts')).href
    // Exit the isolated server only after the production repository has committed the final receipt.
    const crash = `import { Repository } from ${JSON.stringify(repository)};
      const commit = Repository.prototype.saveNativeAttempt;
      Repository.prototype.saveNativeAttempt = function (id, attempt) {
        commit.call(this, id, attempt);
        if (id === 'rollover-proof' && attempt.final?.text === 'recovered proof') process.exit(71);
      };`
    const args = crashAfterFinal ? ['--import', 'data:text/javascript,' + encodeURIComponent(crash)] : []
    const server = spawn(process.execPath, [...args, 'server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '0', LINGNET_PORT: port,
      LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: root,
      LINGNET_CODEX_EXECUTABLE: resolve('tests/native-retry-fixture.mjs'), LINGNET_CODEX_ENV_RETRY_LOG: log,
      LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_RETRY_DELAY_MS: '450', LINGNET_THREAD_RETRIES: '3',
    } })
    const exited = once(server, 'close')
    stop = async () => { server.kill(); await exited }
    const output = createInterface({ input: server.stdout })
    let listening = false
    for await (const line of output) {
      const bound = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (bound) { port = bound; listening = true; break }
    }
    expect(listening).toBe(true)
    const base = `http://127.0.0.1:${port}`
    return { base, api: createClient(`${base}/api`), exited }
  }

  try {
    const { base, api } = await start()
    const proof = new File(['attachment proof'], 'proof.txt', { type: 'text/plain' })
    await api.send({ id: 'rollover-proof', target: { draft: { ...target, folder: 'default', parent: null } }, text: 'original proof', files: [proof] })
    await api.send({ id: 'queued-proof', target: { session: target }, text: 'next task', files: [] })
    await expect.poll(async () => (await api.conversation(target)).queue[0])
      .toMatchObject({ state: 'pending', error: '等待续接' })
    await stop?.()
    await start()
    await expect.poll(async () => {
      const attempts = readFileSync(log, 'utf8')
      const queue = (await api.conversation(target)).queue
      return attempts.includes('"previous":null,"thread":"native-generation-4"') &&
        queue[0]?.state === 'pending' && queue[0].error === '等待续接'
    }, { timeout: 12_000 }).toBe(true)
    await stop?.()
    const crashed = await start(true)
    await page.goto(`${base}${path}`)
    await expect(page.getByRole('heading', { name: 'original proof', exact: true })).toBeVisible()
    expect((await crashed.exited)[0]).toBe(71)
    const beforeRecovery = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(beforeRecovery).toHaveLength(17)
    expect(beforeRecovery.at(-1)?.thread).toBe('native-generation-16')
    await start()
    await expect(page.getByText('recovered proof', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText('recovered proof', { exact: true })).toHaveCount(1)
    await expect(page.getByText('queued proof', { exact: true })).toBeVisible()
    await expect(page.locator('article').getByText('original proof', { exact: true })).toHaveCount(1)
    await expect(page).toHaveURL(`${base}${path}`)
    const history = await api.conversation(target)
    expect(history.messages.map(message => message.text)).toEqual(['original proof', 'recovered proof', 'next task', 'queued proof'])
    expect(history.queue).toEqual([])
    expect((await api.overview()).sessions.map(session => session.id)).toEqual([target.id])
    const attempts = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(attempts.map(attempt => attempt.previous)).toEqual([
      null, 'native-generation-0', 'native-generation-0', 'native-generation-0',
      null, 'native-generation-4', 'native-generation-4', 'native-generation-4',
      null, 'native-generation-8', 'native-generation-8', 'native-generation-8',
      null, 'native-generation-12', 'native-generation-12', 'native-generation-12',
      null, 'native-generation-16',
    ])
    expect(attempts[1].prompt).not.toContain('attachment proof')
    for (const first of [4, 8, 12, 16]) {
      expect(attempts[first].prompt).toContain('original proof')
      expect(attempts[first].prompt).toContain('partial proof')
      expect(attempts[first].prompt).toContain('attachment proof')
    }
    await page.reload()
    await expect(page.getByText('recovered proof', { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('native-recovery.png'), animations: 'disabled' })
  } finally {
    await stop?.()
    for (const name of readdirSync(root)) unlinkSync(join(root, name))
    rmdirSync(root)
  }
})
