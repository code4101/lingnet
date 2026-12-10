import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../src/client.ts'
import { listening } from './peer-fixture.ts'

test('real Codex interrupts before dispatching only the selected guide through a paused queue', async ({ page }) => {
  const cli = process.env.LINGNET_SMOKE_CODEX
  test.skip(!cli, 'requires the installed Codex CLI')
  test.setTimeout(50_000)
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-interrupt-guide-browser-'))
  const home = join(scratch.path, 'codex')
  mkdirSync(home)
  let originalStarted = false
  let originalClosed = false
  const observedGuides: { body: string; originalClosed: boolean }[] = []
  const unexpected: string[] = []
  const model = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer interrupt-fixture') return res.writeHead(404).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const completed = { id: 'resp_interrupt_fixture', object: 'response', model: 'gpt-5.4', status: 'completed' }
    const begin = { type: 'response.created', response: { ...completed, status: 'in_progress', output: [] } }
    const events: object[] = [begin]
    if (!body.includes('guide-selected-proof')) {
      if (!body.includes('guide-original-proof')) { unexpected.push(body); return res.writeHead(400).end('{}') }
      originalStarted = true
      res.once('close', () => { originalClosed = true })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`event: ${begin.type}\ndata: ${JSON.stringify({ ...begin, sequence_number: 0 })}\n\n`)
      return
    }
    observedGuides.push({ body, originalClosed })
    const text = '已发送选中的引导'
    const output = { id: 'msg_interrupt', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] }
    events.push({ type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: output.id, delta: text },
      { type: 'response.output_item.done', output_index: 0, item: output },
      { type: 'response.completed', response: { ...completed, output: [output] } })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    events.forEach((event, sequence_number) => res.write(`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`))
    res.end()
  }).listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  if (!address || typeof address === 'string') throw new Error('fixture model unavailable')
  writeFileSync(join(home, 'config.toml'), `model_provider = "fixture"
[features]
plugins = false
plugin_discovery_prefetch = false
[model_providers.fixture]
name = "Interrupt fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
env_key = "FIXTURE_KEY"
wire_api = "responses"
`)
  const server = spawn(process.execPath, ['server/main.ts'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env: {
    ...process.env, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '',
    LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '',
    LINGNET_MOUNT_PATH: '', LINGNET_CODEX_EXECUTABLE: cli, LINGNET_CODEX_HOME: home, LINGNET_CODEX_MODEL: 'gpt-5.4',
    LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
    LINGNET_CODEX_ENV_FIXTURE_KEY: 'interrupt-fixture', LINGNET_CLAUDE_HOME: '', LINGNET_DSH_HOME: '',
  } })
  const closed = once(server, 'close')
  try {
    const base = await listening(server)
    const api = createClient(base + '/api')
    const session = { ai: 'codex', id: 'interrupt-browser-proof' } as const
    const folder = (await api.overview()).folders.find(row => row.harness === session.ai)!
    await api.send({ id: 'original', text: 'guide-original-proof', files: [], target: { draft: { ...session, folder: folder.id, parent: null } } })
    await expect.poll(() => originalStarted).toBe(true)
    await api.pauseQueue(session, true)
    await api.addQueueControl(session, 'barrier', { kind: 'pause', resumeAt: null })
    await api.send({ id: 'earlier', text: 'earlier-ordinary-proof', files: [], target: { session } })
    await api.send({ id: 'selected', text: 'guide-selected-proof', target: { session },
      files: [new File(['selected-file-proof'], 'guide.txt', { type: 'text/plain' })] })
    await expect(api.steerQueued(session, 'selected', 'stale', true)).rejects.toThrow('暂不能接收引导')
    await page.goto(base + '/#sessions/codex/' + session.id)
    await page.locator('.queue-row').filter({ hasText: 'guide-selected-proof' }).getByRole('button', { name: '中断并引导' }).click()
    await expect(page.getByText('已发送选中的引导', { exact: true })).toBeVisible({ timeout: 20_000 })
    await expect.poll(async () => (await api.conversation(session)).turn).toBeNull()
    const done = await api.conversation(session)
    expect(done.queuePaused).toBe(true)
    expect(done.queue.map(row => row.id)).toEqual(['barrier', 'earlier'])
    expect(done.messages.map(row => row.id).filter(id => id === 'selected')).toEqual(['selected'])
    expect(done.messages.some(row => row.text.includes('本轮已中断'))).toBe(true)
    expect(observedGuides).toHaveLength(1)
    expect(observedGuides[0]!.originalClosed).toBe(true)
    expect(observedGuides[0]!.body).toContain('selected-file-proof')
    expect(unexpected).toEqual([])
  } finally {
    server.kill()
    await closed
    model.closeAllConnections()
    await new Promise<void>(resolve => model.close(() => resolve()))
  }
})
