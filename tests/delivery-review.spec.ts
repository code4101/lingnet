import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'
import { Repository } from '../server/repository.ts'
import { backupWorkspace, databaseName, restoreWorkspace } from '../server/storage-snapshot.ts'

test('activated restore reconciles a saved answer and resends only what the reviewer confirms was not delivered', async ({ page }, info) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-review-'))
  const source = join(root, 'source')
  const snapshot = join(root, 'snapshot')
  const candidate = join(root, 'candidate')
  const target = { ai: 'codex', id: 'delivery-review' } as const
  let child: ReturnType<typeof spawn> | undefined
  let exited: Promise<unknown> | undefined
  try {
    mkdirSync(source)
    const repo = new Repository(join(source, databaseName('demo')), false, false, true)
    try {
      repo.submit('completed-on-wire', { draft: { ...target, folder: 'default', parent: null } }, '已有答复原文', [])
      const job = repo.claim()!
      repo.saveNativeAttempt(job.item.id, { ...job.attempt!, nativeId: 'restored-thread', accepted: true,
        final: { text: '已保存但尚未展示的答复', model: 'fixture', nativeId: 'restored-thread' } })
      repo.submit('not-on-wire', { session: target }, '确认未送达的下一条', [])
    } finally { repo.close() }
    await backupWorkspace('demo', source, snapshot)
    expect((await restoreWorkspace(snapshot, candidate)).quarantined).toBe(2)
    child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
      ...process.env, LINGNET_RECOVERY: '0', LINGNET_NATIVE: '0', LINGNET_IN_MEMORY: '0', LINGNET_PORT: '0',
      LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_DATA_DIR: candidate,
    } })
    exited = once(child, 'close')
    let port: string | undefined
    for await (const line of createInterface({ input: child.stdout! })) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(`${base}/api`)
    const reviewPath = `${base}/api/sessions/codex/${target.id}/queue`
    expect((await page.request.post(`${reviewPath}/completed-on-wire/reconcile`, { data: { decision: 'save-final', revision: 0 } })).status()).toBe(400)
    await page.goto(`${base}/#sessions/codex/${target.id}`)
    await expect(page.getByText('待确认', { exact: true })).toHaveCount(2)
    await expect(page.getByRole('button', { name: '核对投递' })).toHaveCount(1)
    await page.getByRole('button', { name: '核对投递' }).click()
    const dialog = page.getByRole('dialog', { name: '核对投递' })
    await expect(dialog.getByText('已有落盘的最终答复', { exact: false })).toBeVisible()
    await expect(dialog.getByRole('radio', { name: '未送达，重新排队' })).toHaveCount(0)
    await dialog.getByRole('radio', { name: '保存已记录的答复' }).check()
    await expect(dialog.getByRole('button', { name: '确认处理' })).toBeDisabled()
    await dialog.getByRole('checkbox', { name: '我已核对记录，确认按所选方式处理' }).check()
    await page.screenshot({ path: info.outputPath('delivery-review.png'), animations: 'disabled' })
    await dialog.getByRole('button', { name: '确认处理' }).click()
    await expect(page.getByText('已保存但尚未展示的答复')).toBeVisible()
    const checked = await api.conversation(target)
    expect(checked.messages.map(message => message.text)).toEqual(['已有答复原文', '已保存但尚未展示的答复'])
    expect(checked.queue.map(item => item.state)).toEqual(['uncertain'])

    await page.getByRole('button', { name: '核对投递' }).click()
    await dialog.getByRole('radio', { name: '未送达，重新排队' }).check()
    await dialog.getByRole('textbox', { name: '核对备注（可选）' }).fill('演练：已检查源实例投递记录')
    await dialog.getByRole('checkbox', { name: '我已核对原实例，并确认它不会继续执行这条消息' }).check()
    await dialog.getByRole('button', { name: '确认处理' }).click()
    await expect.poll(async () => (await api.conversation(target)).queue).toEqual([])
    const done = await api.conversation(target)
    expect(done.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['已有答复原文', '确认未送达的下一条'])
    expect(done.messages.filter(message => message.role === 'assistant')).toHaveLength(2)
    const audit = await page.request.get(`${reviewPath}/reconciliations`)
    expect((await audit.json()).decisions).toMatchObject([
      { item: 'not-on-wire', decision: 'retry-undelivered', note: '演练：已检查源实例投递记录' },
      { item: 'completed-on-wire', decision: 'save-final' },
    ])
    expect((await backupWorkspace('demo', candidate, join(root, 'after-review'))).counts.queue_reconciliations).toBe(2)
  } finally {
    if (child) { child.kill(); await exited }
    for (const folder of readdirSync(root)) {
      const current = join(root, folder)
      for (const name of readdirSync(current)) unlinkSync(join(current, name))
      rmdirSync(current)
    }
    rmdirSync(root)
  }
})
