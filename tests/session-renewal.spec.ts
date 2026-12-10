import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'

test('a web user renews Codex and Claude Code from the existing session menu', async ({ page, isMobile }) => {
  const root = join(tmpdir(), 'codeyun')
  mkdirSync(root, { recursive: true })
  using scratch = mkdtempDisposableSync(join(root, 'lingnet-web-renew-'))
  const fixture = resolve('tests/session-renewal-fixture.mjs')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_IN_MEMORY: '0',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_LEGACY_URL: '', LINGNET_MOUNT_PATH: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_CODEX_HOME: join(scratch.path, 'codex'), LINGNET_CODEX_EXECUTABLE: fixture,
    LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_STEERING: '1', LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CLAUDE_HOME: join(scratch.path, 'claude'), LINGNET_CLAUDE_EXECUTABLE: fixture,
    LINGNET_CLAUDE_MODEL: 'sonnet', LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_STEERING: '0', LINGNET_CLAUDE_APPROVALS: '0',
    LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const closed = once(server, 'close')
  try {
    const base = await listening(server)
    const api = createClient(base + '/api')
    async function openMenu(name: string) {
      if (isMobile) await page.getByRole('button', { name: '会话操作' }).click()
      else await page.getByRole('link', { name: new RegExp(name) }).click({ button: 'right' })
      return page.getByRole('menuitem', { name: '换新', exact: true })
    }
    for (const ai of ['codex', 'claude-code'] as const) {
      const folder = await api.createFolder('交接组 ' + ai, ai)
      const original = { ai, id: 'original-' + ai }
      const name = '首条上下文 ' + ai
      await api.send({ id: original.id, target: { draft: { ...original, folder: folder.id, parent: null } }, text: name, files: [] })
      await expect.poll(async () => (await api.conversation(original)).messages.at(-1)?.text).toBe('原任务进展')
      const originalUrl = base + '/#sessions/' + ai + '/' + original.id
      await page.goto(originalUrl)
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
      await (await openMenu(name)).click()
      await expect(page.getByText('已读取新会话的交接记录', { exact: true })).toBeVisible()
      await expect(page).not.toHaveURL(originalUrl)
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
      const renewedId = new URL(page.url()).hash.split('/').at(-1)!
      const renewed = await api.conversation({ ai, id: renewedId })
      expect(renewed.session.folder).toBe(folder.id)
      const handoff = renewed.messages[0]?.attachments?.[0]
      expect(handoff?.name).toBe('会话交接.md')
      const body = await page.request.get(api.attachmentUrl(handoff!))
      expect(await body.text()).toContain(name)
      await page.goto(originalUrl)
      await expect(page.getByText('原任务进展', { exact: true })).toBeVisible()
      expect((await api.conversation(original)).session.archived).toBe(true)
    }

    const folder = await api.createFolder('换新失败', 'claude-code')
    const original = { ai: 'claude-code', id: 'failure' } as const
    const name = '首条上下文 失败验收'
    await api.send({ id: 'failure', target: { draft: { ...original, folder: folder.id, parent: null } }, text: name, files: [] })
    await expect.poll(async () => (await api.conversation(original)).messages.at(-1)?.text).toBe('原任务进展')
    const originalUrl = base + '/#sessions/claude-code/failure'
    await page.goto(originalUrl)
    await (await openMenu(name)).click()
    await expect(page.locator('.action-feedback')).toContainText('换新未完成')
    await expect(page).toHaveURL(originalUrl)
    expect((await api.conversation(original)).session.archived).toBe(false)
    expect((await api.overview()).sessions.filter(item => item.folder === folder.id).map(item => item.id)).toEqual([original.id])
  } finally {
    server.kill()
    await closed
  }
})
