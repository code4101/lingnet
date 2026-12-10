import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { CodexSideBranches, sidePrompt } from '../server/side-questions.ts'
import { createClient } from '../src/client.ts'
import { sendCodexFixtureReply } from './host-peer-tasks.ts'
import { rollbackImageFile } from './native-candidate-fixture.ts'
import { streamClaude } from './legacy-claude-takeover-fixture.ts'
import { listening } from './peer-fixture.ts'

const png = rollbackImageFile.bytes.toString('base64')

test('side inputs validate image bytes and branches isolate viewers, sessions, and pending requests', async () => {
  const prompt = sidePrompt({ question: '  查看原对话 ', images: [png] })
  assert.equal(prompt.question, '查看原对话')
  assert.equal(prompt.images[0]?.name, 'image-1.png')
  assert.throws(() => sidePrompt({ question: '', images: [] }), { status: 422 })
  assert.throws(() => sidePrompt({ question: '', images: ['a'.repeat(6_999_999) + '!'] }), { status: 422 })
  assert.throws(() => sidePrompt({ question: '', images: ['text'] }), { status: 422 })
  const branches = new CodexSideBranches()
  const signal = AbortSignal.timeout(3000)
  const start = async (next: () => Promise<unknown>, report: (result: { answer: string; durationMs: number }) => void) => {
    while (await next()) {
      await delay(15)
      report({ answer: 'answer', durationMs: 15 })
    }
  }
  try {
    const first = await branches.ask('codex/main', 'owner', undefined, prompt, start, signal)
    assert.ok(first.sideId)
    await assert.rejects(branches.ask('codex/main', 'other', first.sideId, prompt, start, signal), { status: 409 })
    await assert.rejects(branches.ask('codex/other', 'owner', first.sideId, prompt, start, signal), { status: 409 })
    branches.close('codex/main', 'other', first.sideId)
    const next = branches.ask('codex/main', 'owner', first.sideId, prompt, start, signal)
    assert.equal(branches.busy, 1)
    await assert.rejects(branches.ask('codex/main', 'owner', first.sideId, prompt, start, signal), { status: 409 })
    assert.equal((await next).sideId, first.sideId)
    assert.equal(branches.busy, 0)
    branches.close('codex/main', 'owner', first.sideId)
    await assert.rejects(branches.ask('codex/main', 'owner', first.sideId, prompt, start, signal), { status: 409 })
    const stop = new AbortController()
    const cancelled = branches.ask('codex/main', 'owner', undefined, prompt, start, stop.signal)
    stop.abort()
    await assert.rejects(cancelled, { status: 409 })
    assert.equal(branches.busy, 0)
  } finally { branches.closeAll() }
})

const runners = [
  ['codex', process.env.LINGNET_TEST_LEGACY_CODEX, 'gpt-5.5'],
  ['claude-code', process.env.LINGNET_SMOKE_CLAUDE, 'claude-sonnet-4-6'],
] as const
for (const [ai, executable, model] of runners) {
  test(ai + ' native side questions inherit context without changing the original thread or outbox',
    { skip: !executable, timeout: 65_000 }, async () => {
      await using scratch = await mkdtempDisposable(join(tmpdir(), 'lingnet-native-side-'))
      const home = join(scratch.path, 'runner')
      await mkdir(home)
      const prompts: string[] = []
      const original = '旁问验收主会话的原始问题'
      const follow = '主会话继续的独立问题'
      const firstSide = '用原始上下文回答这个旁问'
      const secondSide = '基于上一条旁问继续解释'
      const reply = '隔离模型答复'
      let delayedAnswered = false
      await using remote = createServer(async (req, res) => {
        if (!(ai === 'codex' ? req.url === '/v1/responses' : req.url?.startsWith('/v1/messages')) ||
            (req.headers.authorization !== 'Bearer side-fixture' && req.headers['x-api-key'] !== 'side-fixture')) {
          return res.writeHead(404).end()
        }
        let body = ''
        for await (const chunk of req) body += chunk
        if (ai === 'codex' && body.includes(firstSide) && !delayedAnswered) {
          await delay(16_500)
          delayedAnswered = true
        }
        prompts.push(body)
        if (ai === 'codex') sendCodexFixtureReply(res, reply, model)
        else streamClaude(res, reply)
      }).listen(0, '127.0.0.1')
      await once(remote, 'listening')
      const address = remote.address()
      assert.ok(address && typeof address !== 'string')
      const origin = 'http://127.0.0.1:' + address.port
      if (ai === 'codex') await writeFile(join(home, 'config.toml'), [
        'model_provider = "fixture"', 'check_for_update_on_startup = false',
        '[features]', 'plugins = false', 'plugin_discovery_prefetch = false',
        '[model_providers.fixture]', 'name = "Side question fixture"', 'base_url = "' + origin + '/v1"',
        'env_key = "TEST_SIDE_KEY"', 'wire_api = "responses"',
      ].join('\n'))
      const runnerEnv = ai === 'codex' ? {
        LINGNET_CODEX_HOME: home, LINGNET_CODEX_EXECUTABLE: executable, LINGNET_CODEX_MODEL: model,
        LINGNET_CODEX_ENV_TEST_SIDE_KEY: 'side-fixture',
      } : {
        LINGNET_CLAUDE_HOME: home, LINGNET_CLAUDE_EXECUTABLE: executable, LINGNET_CLAUDE_MODEL: model,
        LINGNET_CLAUDE_ENV_ANTHROPIC_BASE_URL: origin, LINGNET_CLAUDE_ENV_ANTHROPIC_API_KEY: 'side-fixture',
        LINGNET_CLAUDE_ENV_HOME: scratch.path, LINGNET_CLAUDE_ENV_USERPROFILE: scratch.path,
        LINGNET_CLAUDE_ENV_CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      }
      const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
      const server = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown), 'server/main.ts'], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
          ...process.env, LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '1', LINGNET_RECOVERY: '0', LINGNET_PORT: '0',
          LINGNET_DATA_DIR: scratch.path, LINGNET_WORKDIR: scratch.path, LINGNET_LEGACY_URL: '', LINGNET_HOST_ORIGIN: '',
          LINGNET_HOST_VERIFY_URL: '', LINGNET_CODEX_HOME: '', LINGNET_CLAUDE_HOME: '', LINGNET_DSH_HOME: '',
          LINGNET_CODEX_APPROVALS: '0', LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_DISCOVER: '0', LINGNET_CODEX_SUPPLIERS: '[]',
          LINGNET_CLAUDE_APPROVALS: '0', LINGNET_CLAUDE_STEERING: '0', LINGNET_CLAUDE_DISCOVER: '0', LINGNET_CLAUDE_SUPPLIERS: '[]',
          ...runnerEnv,
        },
      })
      const exited = once(server, 'close')
      try {
        const base = (await listening(server)) + '/api'
        const api = createClient(base)
        const target = { ai, id: 'test-side-native' }
        await api.send({ id: 'start-side-main', target: { draft: { ...target, parent: null, folder: 'default' } }, text: original, files: [] })
        async function waitForIdle() {
          for (let i = 0; i < 150; i++) {
            const current = await api.conversation(target)
            if (!current.queue.length && !current.turn) return current
            await delay(100)
          }
          throw new Error('主会话未在期限内完成')
        }
        assert.equal((await waitForIdle()).sideAvailable, true)
        await api.pauseQueue(target, true)
        await api.send({ id: 'follow-side-main', target: { session: target }, text: follow, files: [] })
        const before = await api.conversation(target)
        assert.equal(before.queue.length, 1)
        const input = { question: firstSide, images: [png] }
        const first = await (async () => {
          if (ai !== 'codex') return api.askSide(target, input, AbortSignal.timeout(15_000))
          const response = await fetch(base + '/sessions/codex/' + target.id + '/side-questions', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/vnd.lingnet.side+json' },
            body: JSON.stringify(input), signal: AbortSignal.timeout(35_000),
          })
          assert.equal(response.status, 200)
          assert.equal(response.headers.get('x-accel-buffering'), 'no')
          assert.equal(delayedAnswered, false, 'proxy heartbeat should reach the browser before the provider answers')
          return response.json() as Promise<{ answer: string; sideId?: string }>
        })()
        assert.equal(first.answer, reply)
        assert.ok(prompts.at(-1)?.includes(original))
        assert.ok(prompts.at(-1)?.includes(firstSide))
        assert.ok((ai === 'codex' ? /"type":"input_image"/ : /"type":"image".*"media_type":"image\/png"/).test(prompts.at(-1) ?? ''), 'side image should reach the provider')
        if (ai === 'codex') assert.ok(first.sideId)
        else assert.equal(first.sideId, undefined)
        const next = await api.askSide(target, { question: secondSide, images: [], sideId: first.sideId }, AbortSignal.timeout(15_000))
        assert.equal(next.answer, reply)
        assert.equal(next.sideId, first.sideId)
        assert.equal(prompts.at(-1)?.includes(firstSide), ai === 'codex')
        assert.equal(prompts.at(-1)?.includes(original), true)
        if (first.sideId) {
          await api.closeSide(target, first.sideId, AbortSignal.timeout(5000))
          await assert.rejects(api.askSide(target, { question: '旧分支', images: [], sideId: first.sideId },
            AbortSignal.timeout(5000)), { status: 409 })
        }
        const after = await api.conversation(target)
        assert.deepEqual(after.messages, before.messages)
        assert.deepEqual(after.queue, before.queue)
        await api.pauseQueue(target, false)
        assert.equal((await waitForIdle()).messages.filter(row => row.role === 'user').at(-1)?.text, follow)
        assert.ok(prompts.at(-1)?.includes(original))
        assert.ok(prompts.at(-1)?.includes(follow))
        assert.ok(!prompts.at(-1)?.includes(firstSide) && !prompts.at(-1)?.includes(secondSide))
      } finally {
        if (server.connected) server.send('shutdown')
        const guard = setTimeout(() => server.kill(), 6000).unref()
        remote.closeAllConnections()
        try { await exited } finally { clearTimeout(guard) }
      }
    })
}

