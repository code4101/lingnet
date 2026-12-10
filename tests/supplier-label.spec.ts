import { expect, test } from '@playwright/test'
import { openComposerOptions } from './composer-options.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'

test('primary channel keeps the first-generation label and is listed once', async ({ page }) => {
  const root = mkdtempDisposableSync(join(tmpdir(), 'lingnet-supplier-label-'))
  const child = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '',
    LINGNET_HOST_ORIGIN: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0', LINGNET_DATA_DIR: root.path,
    LINGNET_WORKDIR: root.path, LINGNET_CODEX_HOME: join(root.path, 'primary'),
    LINGNET_CODEX_EXECUTABLE: resolve('tests/native-model-fixture.mjs'), LINGNET_CODEX_MODEL: 'fixture-fast',
    LINGNET_CODEX_MODELS: '', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_MODEL_EFFORTS: '', LINGNET_CODEX_EFFORTS: '',
    LINGNET_CODEX_ENV_MODEL_TEST_LOG: join(root.path, 'attempts.jsonl'),
    LINGNET_CODEX_LABEL: 'ChatGPT 账号', LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用供应"}]',
    LINGNET_CODEX_COMBINATION: '', LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(root.path, 'backup'),
    LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: 'fixture-fast', LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '',
    LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '',
  } })
  const exited = once(child, 'close')
  try {
    let port: string | undefined
    for await (const line of createInterface({ input: child.stdout })) {
      port = /listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) break
    }
    expect(port).toBeTruthy()
    const base = `http://127.0.0.1:${port}`
    const api = createClient(base + '/api')
    const target = { ai: 'codex', id: 'label-session' } as const
    await api.send({ id: 'seed', target: { draft: { ...target, folder: 'default', parent: null } },
      text: '主供应标签验收', files: [] })
    await expect.poll(async () => (await api.conversation(target)).messages.length).toBe(2)
    const suppliers = (await api.overview()).runtimeSuppliers?.codex ?? []
    expect(suppliers.filter(item => item.id === null).map(item => item.label)).toEqual(['ChatGPT 账号'])
    await page.goto(base + '/#sessions/codex/label-session')
    // 未单独固定供应时，触发按钮显示实际生效的主供应名称，而不是占位词「供应」。
    const trigger = page.locator('.composer-options > summary').and(page.getByLabel(/^供应与额度：/))
    await expect(trigger).toHaveText('ChatGPT 账号')
    await openComposerOptions(page, /^供应与额度/)
    // 弹层贴在触发按钮上方并右对齐，不能跑到输入栏右上角。
    const popover = page.locator('.composer-options[open] > .composer-popover')
    const [triggerBox, popoverBox] = await Promise.all([trigger.boundingBox(), popover.boundingBox()])
    expect(triggerBox && popoverBox).toBeTruthy()
    expect(popoverBox!.y + popoverBox!.height).toBeLessThanOrEqual(triggerBox!.y)
    expect(Math.abs(popoverBox!.x + popoverBox!.width - triggerBox!.x - triggerBox!.width)).toBeLessThanOrEqual(2)
    const supplier = page.getByRole('group', { name: '会话供应', exact: true })
    await expect(supplier.getByRole('menuitemradio', { name: 'ChatGPT 账号', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(supplier.getByRole('menuitemradio', { name: '运行器默认供应', exact: true })).toHaveCount(0)
    await expect(supplier.getByRole('menuitemradio')).toHaveCount(2)
  } finally {
    child.kill()
    await exited
  }
})
