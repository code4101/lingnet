import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { NativeRunner } from '../server/harness.ts'
import { LegacySupplierFeed } from '../server/legacy-supplier-feed.ts'
import { toolConfig } from '../server/host-tools.ts'
import type { ChatMessage } from '../src/domain.ts'
import { createClient } from '../src/client.ts'
import { sendCodexFixtureReply } from './host-peer-tasks.ts'
import { listening } from './peer-fixture.ts'
import { rollbackImageFile } from './native-candidate-fixture.ts'

const shutdown = 'process.once("message", () => { process.emit("SIGTERM"); process.disconnect() })'
const codex = process.env.LINGNET_TEST_LEGACY_CODEX ?? process.env.LINGNET_SMOKE_CODEX
const dsh = process.env.LINGNET_SMOKE_DSH

test('session-scoped MCP works across a rolling host and runner update', async () => {
  const token = 'local-mcp-fixture-token-32-bytes-long'
  const native = toolConfig(tmpdir(), { nodeId: 'node-a', name: '本机' })
  const legacy = { command: process.execPath, args: ['legacy'], env: { LINGNET_TRACE: '{}' } }
  let config = native
  const server = createServer((req, res) => {
    if (req.url !== '/claude-mcp' || req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end()
    const body = JSON.stringify({ lingnet: { ...config, env: { ...config.env, UNRELATED: 'unused' } } })
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(body) }).end(body)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const feed = new LegacySupplierFeed(`http://127.0.0.1:${address.port}/supplier`, token)
    for (const version of [legacy, native]) {
      config = version
      const mcp = await feed.lingnetMcp(AbortSignal.timeout(5000), 'claude-code/test')
      assert.deepEqual(mcp.mcpServers.lingnet, { ...config, env: { ...config.env, LINGNET_LOCAL_REF: 'claude-code/test' } })
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('message estimates retain cache counters, batch history rows, and leave unknown models unpriced', async () => {
  const token = 'message-prices-fixture-token-32-bytes'
  const batches: unknown[] = []
  const cost = { usd: 0.0085465, breakdown: [{ kind: 'output', label: '输出', tokens: 16, usd: 0.0085465 }] }
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/message-prices' || request.headers.authorization !== 'Bearer ' + token) {
      return response.writeHead(403).end()
    }
    let text = ''
    for await (const chunk of request) text += chunk
    const rows = JSON.parse(text) as { model: string }[]
    batches.push(rows)
    const body = JSON.stringify(rows.map(row => row.model === 'unpriced' ? null : cost))
    response.writeHead(200, { 'Content-Length': Buffer.byteLength(body) }).end(body)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const feed = new LegacySupplierFeed(`http://127.0.0.1:${address.port}/supplier`, token)
    const turn = { id: 'reply', role: 'assistant', createdAt: 1, text: 'completed', model: 'claude-sonnet-5-5',
      usage: { input: 120, output: 16, cachedInput: 0, cacheWriteInput: 10, cacheWriteLongInput: 5, scope: 'main-loop' } } as const
    const earlier: ChatMessage[] = [{ ...turn, usage: { ...turn.usage } },
      { ...turn, model: 'unpriced', usage: { ...turn.usage } }]
    const signal = AbortSignal.timeout(5_000)
    assert.equal(await feed.priceMessages(earlier, signal), true)
    assert.deepEqual(earlier.map(item => item.usage?.estimatedCost), [cost, undefined])
    assert.deepEqual((batches[0] as object[])[0], { model: turn.model, at: 1, tokens: { input: 120, output: 16, cached_input: 0,
      cache_write_input: 10, cache_write_long_input: 5, scope: 'main-loop' } })
    // 会话读取先同步套用缓存，不再等宿主报价接口。
    const cached: ChatMessage[] = [{ ...turn, usage: { ...turn.usage } }]
    feed.applyCachedPrices(cached)
    assert.deepEqual(cached[0]?.usage?.estimatedCost, cost)
    assert.deepEqual((await feed.priceMessages(cached, signal)), false)
    const later: ChatMessage[] = [{ ...turn, usage: { ...turn.usage } }]
    assert.equal(await feed.priceMessages(later, signal), true)
    assert.deepEqual(later[0]?.usage?.estimatedCost, cost)
    assert.equal(batches.length, 1)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
})

test('shared matrix changes preserve active work and recover a newly bound provider after restart',
  { skip: !codex, timeout: 65_000 }, async t => {
    const scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-managed-combinations-'))
    t.after(async () => {
      for (let retry = 0;; retry++) {
        try { await scratch.remove(); return }
        catch (error) {
          if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '') || retry >= 20) throw error
          await delay(200)
        }
      }
    })
    const model = 'gpt-5.5'
    const token = 'shared-policy-fixture-token-at-least-32-bytes'
    let order = ['old-first', 'old-second']
    let defaultModel = model
    let matrixAvailable = true
    const suppliers: Record<string, { label: string; models: string[] }> = {
      'old-first': { label: '首选供应', models: [model] }, 'old-second': { label: '备用供应', models: [model] },
    }
    let resumeFirst!: () => void
    const firstHeld = new Promise<void>(resolve => { resumeFirst = resolve })
    const outbound: { authorization?: string; input: string; model: string }[] = []
    const server = createServer(async (req, res) => {
      const address = server.address()
      if (!address || typeof address === 'string') return res.writeHead(500).end()
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${address.port}`)
      if (url.pathname === '/policies' || url.pathname === '/supplier') {
        if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end()
        const resource = url.searchParams.get('resource')
        const requested = url.searchParams.get('model')
        if (url.pathname === '/policies' && !matrixAvailable) return res.writeHead(503).end()
        const payload = url.pathname === '/policies'
          ? { policies: { codex: { model: defaultModel, routes: { [defaultModel]: order } } }, suppliers: { codex: suppliers } } : {
          harness: 'codex', resource, model: requested, wireModel: requested, provider: 'openai', account: false,
          codexProviderId: 'lingnet_' + createHash('sha256').update(resource ?? '').digest('hex').slice(0, 16),
          baseUrl: url.origin + '/v1', key: resource,
        }
        const body = JSON.stringify(payload)
        return res.writeHead(200, { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' }).end(body)
      }
      if (url.pathname !== '/v1/responses') return res.writeHead(404).end()
      const bytes: Buffer[] = []
      for await (const chunk of req) bytes.push(chunk)
      const input = Buffer.concat(bytes).toString('utf8')
      const requested = JSON.parse(input).model as string
      outbound.push({ authorization: req.headers.authorization, input, model: requested })
      if (outbound.length === 1) await firstHeld
      sendCodexFixtureReply(res, '保留原轮次并安全执行下一轮', requested)
    }).listen(0, '127.0.0.1')
    let child: ReturnType<typeof spawn> | undefined
    let exited: Promise<unknown> | undefined
    async function stop() {
      if (!child) return
      const running = child
      if (running.connected) running.send('shutdown')
      const watchdog = setTimeout(() => running.kill(), 5000).unref()
      try { await exited } finally { clearTimeout(watchdog) }
    }
    const until = async (condition: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 150; i++) {
        if (await condition()) return
        await delay(100)
      }
      assert.fail('shared supplier condition did not settle')
    }
    try {
      await once(server, 'listening')
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const profileConfig = 'check_for_update_on_startup = false\n[features]\nplugins = false\nplugin_discovery_prefetch = false\n'
      for (const profile of ['first', 'second']) {
        await mkdir(join(scratch.path, profile))
        await writeFile(join(scratch.path, profile, 'config.toml'), profileConfig)
      }
      const supplierHome = join(scratch.path, 'supplier-home')
      const settings = { ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0',
        LINGNET_PORT: '0', LINGNET_DATA_DIR: join(scratch.path, 'workspace'), LINGNET_WORKDIR: scratch.path,
        LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
        LINGNET_LEGACY_HOSTED_TAKEOVER: '0', LINGNET_LEGACY_WRITE_REHEARSAL: '0', LINGNET_ACL_REHEARSAL_ISSUER: '',
        LINGNET_COMBINATION_FILE: '', LINGNET_MIGRATION_HOLD_FILE: '', LINGNET_MANAGED_SUPPLIERS: '1',
        LINGNET_MANAGED_SUPPLIER_HOME: supplierHome,
        LINGNET_LEGACY_SUPPLIER_URL: `http://127.0.0.1:${address.port}/supplier`, LINGNET_LEGACY_SUPPLIER_TOKEN: token,
        LINGNET_CODEX_EXECUTABLE: codex!, LINGNET_CODEX_MODEL: model, LINGNET_CODEX_HOME: join(scratch.path, 'first'),
        LINGNET_CODEX_LEGACY_RESOURCE: 'old-first', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_STEERING: '0',
        LINGNET_CODEX_COMBINATION: '{"gpt-5.5":["default","backup"]}',
        LINGNET_CODEX_SUPPLIERS: '[{"id":"backup","label":"备用"}]', LINGNET_CODEX_SUPPLIER_BACKUP_MODEL: model,
        LINGNET_CODEX_SUPPLIER_BACKUP_LEGACY_RESOURCE: 'old-second', LINGNET_CODEX_SUPPLIER_BACKUP_HOME: join(scratch.path, 'second'),
        LINGNET_CLAUDE_HOME: '', LINGNET_CLAUDE_EXECUTABLE: '', LINGNET_DSH_HOME: '', LINGNET_DSH_EXECUTABLE: '' }
      async function start() {
        child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'],
          { windowsHide: true, env: settings, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
        exited = once(child, 'close')
        return listening(child)
      }
      const origin = await start()
      let api = createClient(origin + '/api')
      const target = { ai: 'codex', id: 'managed-policy-test' } as const
      await api.send({ id: 'initial', target: { draft: { ...target, folder: 'default', parent: null } },
        text: 'accepted by the first supplier', files: [], model, supplier: '@combination' })
      await until(() => outbound.length === 1)
      assert.equal(outbound[0]?.authorization, 'Bearer old-first')
      matrixAvailable = false
      order = ['old-second']
      await api.send({ id: 'following', target: { session: target }, text: 'waiting for the new supplier', files: [] })
      resumeFirst()
      await until(async () => (await api.conversation(target)).messages.some(row => row.role === 'assistant'))
      assert.equal(outbound.length, 1)
      matrixAvailable = true
      await until(async () => !(await api.conversation(target)).queue.length)
      assert.deepEqual(outbound.map(row => row.authorization), ['Bearer old-first', 'Bearer old-second'])
      assert.match(outbound[1]!.input, /accepted by the first supplier/)
      assert.match(outbound[1]!.input, /waiting for the new supplier/)
      assert.deepEqual((await api.combinationSettings('codex')).policy.routes[model], ['backup'])
      defaultModel = 'gpt-5.5-pro'
      await until(async () => (await api.combinationSettings('codex')).policy.model === defaultModel)
      const next = { ai: 'codex', id: 'managed-new-model' } as const
      await api.send({ id: 'new-model', target: { draft: { ...next, folder: 'default', parent: null } },
        text: 'use the latest default model', files: [], supplier: '@combination' })
      await until(async () => !(await api.conversation(next)).queue.length)
      assert.equal(outbound[2]?.authorization, 'Bearer old-second')
      assert.equal(outbound[2]?.model, defaultModel)
      await api.pauseQueue(next, true)
      await api.send({ id: 'awaiting-binding', target: { session: next }, text: 'keep this queued', files: [] })
      order = ['unregistered', 'old-second']
      await until(async () => (await api.combinationSettings('codex')).policy.model === '')
      await api.pauseQueue(next, false)
      await until(async () => !!(await api.conversation(next)).queue[0]?.error)
      assert.equal(outbound.length, 3)
      order = ['old-second']
      await until(async () => !(await api.conversation(next)).queue.length)
      assert.equal(outbound[3]?.authorization, 'Bearer old-second')
      const separateWrite = await fetch(origin + '/api/combination-settings/codex', { method: 'PUT', body: '{}' })
      assert.equal(separateWrite.status, 409)

      suppliers['old-added'] = { label: '新增原供应', models: [defaultModel] }
      order = ['old-added', 'old-second']
      const supplier = 'legacy_' + createHash('sha256').update('old-added').digest('hex').slice(0, 12)
      await until(async () => (await api.combinationSettings('codex')).policy.routes[defaultModel]?.[0] === supplier)
      const addedProfile = join(supplierHome, 'codex', supplier)
      assert.ok((await stat(addedProfile)).isDirectory())
      await writeFile(join(addedProfile, 'config.toml'), profileConfig)
      const folder = await api.createFolder('固定原供应', 'codex', defaultModel, undefined, undefined, supplier)
      assert.deepEqual(folder.draftSuppliers?.codex, { supplier })
      const fixed = { ai: 'codex', id: 'new-provider-native-thread' } as const
      await api.send({ id: 'begin-new-provider', target: { draft: { ...fixed, folder: folder.id, parent: null } },
        text: 'original prompt on the new provider', files: [] })
      await until(async () => !(await api.conversation(fixed)).queue.length)
      assert.equal(outbound[4]?.authorization, 'Bearer old-added')
      order = ['old-second']
      await stop()
      api = createClient((await start()) + '/api')
      await until(async () => (await api.overview()).runtimeSuppliers?.codex?.some(item => item.id === supplier) === true)
      assert.deepEqual((await api.overview()).folders.find(item => item.id === folder.id)?.draftSuppliers?.codex, { supplier })
      await api.send({ id: 'resume-new-provider', target: { session: fixed }, text: 'continue after process restart', files: [] })
      await until(async () => !(await api.conversation(fixed)).queue.length)
      assert.equal(outbound[5]?.authorization, 'Bearer old-added')
      assert.match(outbound[5]!.input, /original prompt on the new provider/)
      assert.match(outbound[5]!.input, /continue after process restart/)
    } finally {
      resumeFirst()
      await stop()
      const closed = new Promise<void>(done => server.close(() => done()))
      server.closeAllConnections()
      await closed
    }
  })

test('Codex uses the original supplier and wire alias in exec and App Server',
  { skip: !codex, timeout: 50_000 }, async () => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-legacy-supplier-'))
    const home = join(scratch.path, 'isolated-codex')
    await mkdir(home)
    const originalHome = join(scratch.path, 'original-agent')
    await mkdir(join(originalHome, '.codex'), { recursive: true })
    const instructions = join(originalHome, '.codex', 'AGENTS.md')
    await writeFile(instructions, 'original-global-instructions-alpha\n')
    const skills = ['enabled-original-fixture', 'disabled-original-fixture'] as const
    for (const skill of skills) {
      const directory = join(originalHome, '.codex', 'skills', skill)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), `---\nname: ${skill}\ndescription: Shared test skill\n---\nTest fixture\n`)
    }
    await writeFile(join(home, 'config.toml'), [
      'check_for_update_on_startup = false', '[features]', 'plugins = false', 'plugin_discovery_prefetch = false',
    ].join('\n') + '\n')
    const resource = 'fixture-go'
    const model = 'gpt-5.5'
    const wireModel = 'gpt-5.5-wire'
    const token = 'supplier-broker-token-only-for-test'
    let brokerCalls = 0
    const outbound: { authorization: string | undefined; model: unknown; opencode: unknown; input: unknown }[] = []
    const server = createServer(async (req, res) => {
      const address = server.address()
      if (!address || typeof address === 'string') return res.writeHead(500).end()
      const url = new URL(req.url ?? '', `http://127.0.0.1:${address.port}`)
      if (url.pathname === '/agent-settings/codex') {
        if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end()
        const body = JSON.stringify({ memory: { 'features.memories': false, 'memories.use_memories': true,
          'memories.generate_memories': false }, disabledSkills: [join(originalHome, '.codex', 'skills', skills[1], 'SKILL.md')] })
        return res.writeHead(200, { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' }).end(body)
      }
      if (url.pathname === '/supplier') {
        if (req.headers.authorization !== 'Bearer ' + token || url.searchParams.get('harness') !== 'codex' ||
          url.searchParams.get('resource') !== resource || url.searchParams.get('model') !== model) {
          return res.writeHead(403).end()
        }
        const body = JSON.stringify({ harness: 'codex', resource, model, wireModel, account: false,
          provider: 'opencode-go', codexProviderId: 'lingnet_1234567890abcdef',
          baseUrl: new URL('/v1', url).href, key: `test-key-${++brokerCalls}` })
        return res.writeHead(200, { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' }).end(body)
      }
      if (url.pathname !== '/v1/responses') return res.writeHead(404).end()
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      outbound.push({ authorization: req.headers.authorization, model: data.model,
        opencode: req.headers['x-opencode-session'], input: data.input })
      sendCodexFixtureReply(res, '已使用原供应', wireModel)
    }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const args = { LINGNET_LEGACY_SUPPLIER_URL: `http://127.0.0.1:${address.port}/supplier`,
        LINGNET_LEGACY_SUPPLIER_TOKEN: token, LINGNET_CODEX_EXECUTABLE: codex!, LINGNET_CODEX_HOME: home,
        LINGNET_CODEX_MODEL: model, LINGNET_CODEX_LEGACY_RESOURCE: resource,
        LINGNET_SHARED_AGENT_HOME: originalHome }
      const exec = new NativeRunner(scratch.path, args)
      const app = new NativeRunner(scratch.path, { ...args, LINGNET_CODEX_STEERING: '1' })
      let nativeId: string | undefined
      for (const [runner, prompt] of [[exec, 'first original supplier prompt'], [app, 'follow-up after takeover']] as const) {
        if (nativeId) await writeFile(instructions, 'original-global-instructions-beta\n')
        const final: string[] = []
        const answer = await runner.run({ ai: 'codex', prompt, model, nativeId,
          signal: AbortSignal.timeout(18_000), delta() {}, final: value => final.push(value.model) })
        assert.equal(answer.model, model)
        assert.match(answer.text, /已使用原供应/)
        assert.deepEqual(final, [model])
        assert.ok(answer.nativeId)
        if (nativeId) assert.equal(answer.nativeId, nativeId)
        nativeId = answer.nativeId
      }
      assert.equal(brokerCalls, 2)
      assert.deepEqual(outbound.map(row => [row.authorization, row.model]), [
        ['Bearer test-key-1', wireModel], ['Bearer test-key-2', wireModel],
      ])
      for (const row of outbound) assert.match(String(row.opencode), /^[a-f0-9-]{36}$/)
      assert.notEqual(outbound[0]?.opencode, outbound[1]?.opencode)
      assert.match(JSON.stringify(outbound[0]?.input), /original-global-instructions-alpha/)
      assert.match(JSON.stringify(outbound[1]?.input), /original-global-instructions-beta/)
      assert.match(JSON.stringify(outbound[0]?.input), /enabled-original-fixture/)
      assert.doesNotMatch(JSON.stringify(outbound[0]?.input), /disabled-original-fixture/)
      assert.match(JSON.stringify(outbound[1]?.input), /first original supplier prompt/)
      assert.match(JSON.stringify(outbound[1]?.input), /follow-up after takeover/)
    } finally {
      const closed = new Promise<void>(done => server.close(() => done()))
      server.closeAllConnections()
      await closed
    }
  })

for (const provider of ['deepseek', 'opencode-go']) test('installed DSH selects the exact wire model for ' + provider,
  { skip: !dsh, timeout: 30_000 }, async () => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-dsh-supplier-'))
    const model = 'deepseek-v4.1-flash'
    const external = provider === 'opencode-go'
    const wireModel = external ? model : 'deepseek-flash'
    const resource = 'fixture-deepseek'
    const token = 'supplier-broker-token-only-for-test'
    let reportedProvider = provider
    const observed: unknown[] = []
    const input: string[] = []
    const server = createServer(async (req, res) => {
      const address = server.address()
      if (!address || typeof address === 'string') return res.writeHead(500).end()
      const url = new URL(req.url ?? '', `http://127.0.0.1:${address.port}`)
      if (url.pathname === '/supplier') {
        if (req.headers.authorization !== 'Bearer ' + token || url.searchParams.get('harness') !== 'dsh' ||
          url.searchParams.get('resource') !== resource || url.searchParams.get('model') !== model) return res.writeHead(403).end()
        const body = JSON.stringify({ harness: 'dsh', resource, model, wireModel, account: false,
          provider: reportedProvider, baseUrl: url.origin, key: 'original-dsh-test-key' })
        return res.writeHead(200, { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' }).end(body)
      }
      if (url.pathname !== '/chat/completions' || req.headers.authorization !== 'Bearer original-dsh-test-key') {
        return res.writeHead(403).end()
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      observed.push(payload.model)
      input.push(JSON.stringify(payload.messages))
      const frame = { id: 'dsh-supplier-answer', object: 'chat.completion.chunk', model: wireModel, created: 1 }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: 'DSH 原供应' }, finish_reason: null }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      res.end('data: [DONE]\n\n')
    }).listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const runner = new NativeRunner(scratch.path, {
        LINGNET_LEGACY_SUPPLIER_URL: `http://127.0.0.1:${address.port}/supplier`,
        LINGNET_LEGACY_SUPPLIER_TOKEN: token, LINGNET_DSH_EXECUTABLE: dsh!,
        LINGNET_DSH_HOME: join(scratch.path, 'isolated-dsh'), LINGNET_DSH_MODEL: model,
        LINGNET_DSH_LEGACY_RESOURCE: resource, LINGNET_DSH_ENV_DSH_TELEMETRY_DISABLED: '1',
        LINGNET_DSH_ENV_DEEPSEEK_SEARCH_BASE_URL: `http://127.0.0.1:${address.port}`,
      })
      const files = external ? [{ ...rollbackImageFile, name: 'local-regression-image.png' }] : []
      let nativeId: string | undefined
      if (external) {
        // Recreate a queue item that saved its native ID before ACP rejected the
        // unadvertised wire model. No provider request was sent at that point.
        reportedProvider = 'deepseek'
        await assert.rejects(runner.run({ ai: 'dsh', prompt: '测试 DSH 供应', model, files,
          signal: AbortSignal.timeout(20_000), delta() {},
          checkpoint(id, accepted) { assert.equal(accepted, false); nativeId = id },
        }), /model unavailable/)
        assert.ok(nativeId)
        assert.deepEqual(observed, [])
        reportedProvider = provider
      }
      const response = await runner.run({ ai: 'dsh', prompt: '测试 DSH 供应', model, files,
        nativeId, signal: AbortSignal.timeout(20_000), idleTimeoutMs: 15_000, delta() {} })
      assert.equal(response.text, 'DSH 原供应')
      assert.equal(response.model, model)
      assert.deepEqual(observed, [wireModel])
      if (external) {
        assert.equal(response.nativeId, nativeId)
        assert.match(input[0]!, /local-regression-image\.png/)
        assert.match(input[0]!, /本机文件/)
        assert.doesNotMatch(input[0]!, /data:image/)
      }
    } finally {
      const closed = new Promise<void>(done => server.close(() => done()))
      server.closeAllConnections()
      await closed
    }
  })
