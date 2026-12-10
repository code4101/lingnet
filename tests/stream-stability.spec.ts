import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '../src/client.ts'

// 正文后面紧跟工具调用时，正在输出的答复必须留在原处，不能在“底部回复气泡”和
// “过程记录”之间来回换位置；第二段正文到达也不能把第一段再重复一遍。
test('streamed reply stays put when tool work starts and resumes', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'lingnet-stream-'))
  const gate = join(root, 'release')
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_NATIVE: '1', LINGNET_LEGACY_URL: '', LINGNET_IN_MEMORY: '1', LINGNET_PORT: '0',
    LINGNET_DATA_DIR: root, LINGNET_WORKDIR: root, LINGNET_CODEX_HOME: root,
    LINGNET_CODEX_EXECUTABLE: resolve('tests/stream-fixture.mjs'),
    LINGNET_CODEX_ENV_STREAM_GATE: gate,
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
    await api.send({ id: 'stream-request', text: '验证', files: [],
      target: { draft: { id: 'stream-proof', ai: 'codex', folder: 'default', parent: null } } })
    await page.goto(`${base}/#sessions/codex/stream-proof`)
    const process = page.getByRole('group', { name: '执行记录' })
    const first = page.getByText('初步回答内容', { exact: true })
    await expect(first).toBeVisible()
    await expect(first).toHaveCount(1)
    await expect(process).toContainText('初步回答内容')

    writeFileSync(gate + '.tool', '')
    await expect(process.getByText('运行完成', { exact: true })).toBeVisible()
    // 工具调用开始后，正文仍留在同一个过程记录里，且只出现一次。
    await expect(first).toBeVisible()
    await expect(first).toHaveCount(1)
    await expect(process).toContainText('初步回答内容')

    writeFileSync(gate + '.more', '')
    const second = page.getByText('继续回答内容', { exact: true })
    await expect(second).toBeVisible()
    await expect(first).toBeVisible()
    await expect(first).toHaveCount(1)
    await expect(second).toHaveCount(1)

    writeFileSync(gate, '')
    const reply = page.locator('article.message.assistant')
    await expect(reply).toContainText('继续回答内容')
    await expect(first).toHaveCount(1)
    await expect(process.getByRole('button', { name: /^(用时 .+|处理过程)$/ })).toBeVisible()
  } finally {
    server.kill()
    await exited
    rmSync(gate, { force: true })
    rmSync(gate + '.tool', { force: true })
    rmSync(gate + '.more', { force: true })
    rmdirSync(root)
  }
})
