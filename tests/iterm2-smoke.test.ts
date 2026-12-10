import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ownedTab, probeIterm2 } from '../scripts/smoke-iterm2.ts'
import { bracketedPaste } from '../server/terminal-delivery.ts'
import { TerminalImageFiles, terminalImagePlan, terminalImages } from '../server/terminal-images.ts'

const tab = '12345678-1234-1234-1234-123456789abc'
const args = ['--isolated-tab']
const env = { TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t0p0:' + tab.toUpperCase() }

test('real iTerm2 probe rejects foreign platforms, non-interactive and multiplexed terminals', () => {
  assert.equal(ownedTab(args, 'darwin', true, env), tab)
  assert.throws(() => ownedTab(args, 'win32', true, env), /空闲 iTerm2 标签/)
  assert.throws(() => ownedTab([], 'darwin', true, env), /isolated-tab/)
  assert.throws(() => ownedTab(args, 'darwin', false, env), /空闲 iTerm2 标签/)
  assert.throws(() => ownedTab(args, 'darwin', true, { ...env, TMUX: 'mux' }), /空闲 iTerm2 标签/)
  assert.throws(() => ownedTab(args, 'darwin', true, { ...env, SSH_CONNECTION: 'ssh' }), /空闲 iTerm2 标签/)
  assert.throws(() => ownedTab(args, 'darwin', true, { ...env, ITERM_SESSION_ID: 'invalid' }), /标签标识/)
})

test('probe verifies owned-tab delivery, transcript confirmation and recovery through a successor thread', async () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), 'lingnet iterm2 smoke '))
  const images = new TerminalImageFiles(workspace.path)
  const nonce = 'smoke123'
  const target = 'local-iterm-' + tab
  const path = '/api/sessions/claude-code/' + target
  let foreign = true
  let duplicate = false
  let writes = 0
  let terminalBytes = ''
  let paused = false
  let queuedModel: string | undefined
  let appliedModel: string | undefined
  let controlWrites = 0
  let queued: { id: string; text: string; state: 'pending' | 'confirming' } | undefined
  let acknowledged: string | undefined
  let recovered: string | undefined
  let recovery: 'renew' | 'handoff' | null = null
  let lostRequest = false
  const handoff = '接替隔离任务\n【原始用户请求】\nlingnet-queued-' + nonce
  let posted = 0
  let earlySettlement = false
  let imagePosts = 0
  const app = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-token')
    const json = (data: unknown) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (request.url === '/api/overview') {
      return json({ sessions: [{ id: foreign ? 'other-tab' : target, liveTerminal: 'iterm2', terminalInput: true }] })
    }
    if (request.url === path) return json({ messages: [{ text: 'lingnet-history-' + nonce },
      ...(acknowledged ? [{ role: 'user', text: acknowledged }] : []),
      ...(recovered ? [{ role: 'assistant', text: recovered }] : [])] })
    if (request.url === path + '/terminal-screen') return json({ text: 'lingnet-screen-' + nonce })
    if (request.url === path + '/terminal-delivery') return json(null)
    if (request.url === path + '/terminal-recovery') return json(recovery ? { phase: recovery, state: 'waiting' } : null)
    if (request.method === 'GET' && request.url === path + '/terminal-queue') {
      if (!paused && queued?.state === 'pending') {
        terminalBytes += bracketedPaste(queued.text) + '\r'
        queued.state = 'confirming'
        if (earlySettlement) queued = undefined
      }
      if (queued && acknowledged === queued.text) queued = undefined
      const view = { paused, items: queuedModel ? [{ id: nonce + '-model', modelControl: { model: queuedModel } }] : queued ? [queued] : [],
        settings: { model: appliedModel } }
      if (!paused && queuedModel) {
        appliedModel = queuedModel
        queuedModel = undefined
      }
      return json(view)
    }
    if (request.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      if (request.headers['content-type']?.startsWith('multipart/form-data')) {
        assert.equal(request.url, path + '/terminal-input')
        const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': request.headers['content-type'] } }).formData()
        const payload = JSON.parse(String(form.get('payload')))
        const file = form.get('files')
        assert.deepEqual(payload, { request_id: nonce + '-image',
          text: `lingnet-before-image-${nonce} [Image #1] lingnet-after-image-${nonce}`, submit: false })
        assert.ok(file instanceof File && file.type === 'image/png' && file.name === 'probe.png')
        const image = terminalImages([{ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }])
        const prepared = await images.prepare(terminalImagePlan(payload.text, image, payload.submit))
        if (++imagePosts === 1) terminalBytes += prepared.parts.join('')
        return json({ ok: true })
      }
      const data = JSON.parse(body.toString('utf8'))
      if (request.url === path + '/terminal-queue-pause') {
        assert.equal(typeof data.paused, 'boolean')
        paused = data.paused
        return json({ ok: true })
      }
      if (request.url === path + '/terminal-queue-model') {
        assert.ok(paused)
        assert.deepEqual(data, { request_id: nonce + '-model', settings: { model: 'lingnet-model-' + nonce }, edit: false })
        controlWrites++
        queuedModel = data.settings.model
        return json({ ok: true })
      }
      if (request.url === path + '/terminal-queue') {
        assert.ok(paused)
        assert.deepEqual(data, { request_id: nonce + '-submit', text: 'lingnet-queued-' + nonce })
        posted++
        queued ??= { id: data.request_id, text: data.text, state: 'pending' }
        return json({ ok: true })
      }
      if (request.url === path + '/terminal-input') {
        assert.equal(appliedModel, 'lingnet-model-' + nonce)
        assert.deepEqual(data, { request_id: nonce, text: 'lingnet-input-' + nonce, submit: false })
        if (++writes === 1 || duplicate) terminalBytes += bracketedPaste('lingnet-input-' + nonce)
        return json({ ok: true })
      }
    }
    response.writeHead(404).end()
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  try {
    const address = app.address()
    assert.ok(address && typeof address !== 'string')
    const run = () => probeIterm2('http://127.0.0.1:' + address.port, 'fixture-token', tab, nonce, () => terminalBytes, {
      acknowledge(text) {
        assert.equal(queued?.state, 'confirming')
        assert.equal(acknowledged, undefined)
        acknowledged = text
      },
      fail() {
        assert.equal(queued, undefined)
        assert.equal(recovery, null)
        recovery = 'renew'
        terminalBytes += '/clear\r'
      },
      rollover() {
        assert.equal(recovery, 'renew')
        recovery = 'handoff'
        terminalBytes += bracketedPaste(lostRequest ? '缺少原任务' : handoff) + '\r'
      },
      complete(prompt, answer) {
        assert.equal(recovery, 'handoff')
        assert.equal(prompt, handoff)
        recovered = answer
        recovery = null
      },
    }, workspace.path)
    await assert.rejects(run(), /唯一的隔离 iTerm2 标签/)
    assert.equal(writes, 0)
    assert.equal(controlWrites, 0)
    foreign = false
    assert.deepEqual(await run(), { verified: true, mode: 'iterm2-os-adapter', transcript: true, screen: true,
      modelQueue: true, pasteOnce: true, queueSubmitOnce: true, recoveryHandoff: true, imagePathOnce: true })
    assert.equal(writes, 2)
    assert.equal(posted, 2)
    assert.equal(acknowledged, 'lingnet-queued-' + nonce)
    assert.equal(recovered, 'lingnet-recovered-' + nonce)
    assert.equal(controlWrites, 1)
    assert.equal(imagePosts, 2)
    duplicate = true
    terminalBytes = ''
    appliedModel = undefined
    await assert.rejects(run(), /未精确收到一次/)
    duplicate = false
    earlySettlement = true
    writes = 0
    terminalBytes = ''
    acknowledged = undefined
    appliedModel = undefined
    await assert.rejects(run(), /转录确认前出队/)
    earlySettlement = false
    lostRequest = true
    writes = 0
    terminalBytes = ''
    appliedModel = undefined
    recovered = undefined
    await assert.rejects(run(), /换线程提示缺少原始请求/)
    assert.equal(recovery, 'handoff')
    assert.equal(recovered, undefined)
  } finally {
    app.closeAllConnections()
    await new Promise<void>(resolve => app.close(() => resolve()))
  }
})
