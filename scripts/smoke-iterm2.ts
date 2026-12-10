import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { iterm2 } from '../server/iterm2.ts'
import { bracketedPaste } from '../server/terminal-delivery.ts'
import type { Conversation, Overview, TerminalQueueView, TerminalRecoveryView } from '../src/domain.ts'

const usage = '在本机新开的空闲 iTerm2 标签中运行 npm run test:iterm2 -- --isolated-tab'
const tabPattern = /^(?:\w+:)?([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBIGYfgAAAABJRU5ErkJggg==', 'base64')

export function ownedTab(args: string[], platform: NodeJS.Platform, tty: boolean, env: NodeJS.ProcessEnv) {
  if (args.length !== 1 || args[0] !== '--isolated-tab' || platform !== 'darwin' || !tty ||
      env.TERM_PROGRAM !== 'iTerm.app' || env.TMUX || env.STY || env.SSH_CONNECTION) throw new Error(usage)
  const tab = tabPattern.exec(env.ITERM_SESSION_ID ?? '')?.[1]?.toLowerCase()
  if (!tab) throw new Error('缺少当前 iTerm2 标签标识')
  return tab
}

function fixture(root: string, native: string, marker: string) {
  const home = join(root, 'runner-home')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(home, 'projects', 'probe'), { recursive: true })
  let transcript = ''
  const activate = (thread: string) => {
    transcript = join(home, 'projects', 'probe', thread + '.jsonl')
    writeFileSync(transcript, '')
    writeFileSync(join(home, 'sessions', process.pid + '.json'), JSON.stringify({
      pid: process.pid, kind: 'interactive', entrypoint: 'cli', name: 'LingNet 探针',
      sessionId: thread, cwd: root, status: 'idle', startedAt: Date.now(),
    }))
  }
  const append = (type: 'user' | 'assistant', content: string, failed = false) => {
    appendFileSync(transcript, JSON.stringify({
      type, uuid: randomUUID(), message: { content }, ...(failed ? { isApiErrorMessage: true } : {}),
    }) + '\n')
  }
  activate(native)
  append('user', marker)
  return {
    home, acknowledge: (text: string) => append('user', text),
    fail: () => append('assistant', 'Claude session not found', true),
    rollover: () => activate(native + '-successor'),
    complete: (prompt: string, answer: string) => {
      append('user', prompt)
      append('assistant', answer)
    },
  }
}

async function listening(child: ChildProcess) {
  const lines = createInterface({ input: child.stdout! })
  const watchdog = setTimeout(() => lines.close(), 10_000).unref()
  try {
    for await (const line of lines) {
      const port = /^LingNet preview listening on 127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
      if (port) return 'http://127.0.0.1:' + port
    }
    throw new Error('隔离 LingNet 未启动')
  } finally { clearTimeout(watchdog); lines.close() }
}

type ProbeTranscript = Pick<ReturnType<typeof fixture>, 'acknowledge' | 'fail' | 'rollover' | 'complete'>

export async function probeIterm2(origin: string, token: string, tab: string, nonce: string,
  terminalBytes: () => string, transcript: ProbeTranscript, workspace: string, signal?: AbortSignal) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) throw new Error('探针只允许本机隔离服务')
  const target = 'local-iterm-' + tab
  const historyMarker = 'lingnet-history-' + nonce
  const screenMarker = 'lingnet-screen-' + nonce
  const paste = 'lingnet-input-' + nonce
  const terminal = '/api/sessions/claude-code/' + target
  const call = async (path: string, body?: object) => {
    const deadline = AbortSignal.timeout(28_000)
    const multipart = body instanceof FormData
    const response = await fetch(origin + path, { redirect: 'error', signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      headers: { Authorization: 'Bearer ' + token, ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: multipart ? body : JSON.stringify(body) } : {}),
    })
    if (response.status !== 200) throw new Error(path.split('/').at(-1) + ': HTTP ' + response.status)
    return response.json()
  }
  const overview: Overview = await call('/api/overview')
  const live = overview.sessions.filter(row => row.liveTerminal)
  if (live.length !== 1 || live[0]?.id !== target || live[0]?.liveTerminal !== 'iterm2' || !live[0]?.terminalInput) {
    throw new Error('没有发现唯一的隔离 iTerm2 标签')
  }
  const conversation: Conversation = await call(terminal)
  if (!conversation.messages.some(message => message.text === historyMarker)) throw new Error('隔离转录没有读回')
  const screen = await call(terminal + '/terminal-screen')
  if (typeof screen?.text !== 'string' || !screen.text.includes(screenMarker)) throw new Error('没有读回当前标签的屏幕标记')
  const control = nonce + '-model'
  const model = 'lingnet-model-' + nonce
  const readQueue = async (): Promise<TerminalQueueView> => call(terminal + '/terminal-queue')
  const waitFor = async (done: () => boolean | Promise<boolean>, message: string) => {
    const deadline = Date.now() + 12_000
    while (!await done()) {
      if (Date.now() >= deadline) throw new Error(message)
      await delay(250, undefined, { signal })
    }
  }
  await call(terminal + '/terminal-queue-pause', { paused: true })
  await call(terminal + '/terminal-queue-model', { request_id: control, settings: { model }, edit: false })
  const held = await readQueue()
  if (!held.paused || held.items.find(item => item.id === control)?.modelControl?.model !== model ||
      held.settings?.model === model) throw new Error('暂停的模型控制没有保留在终端队列')
  await call(terminal + '/terminal-queue-pause', { paused: false })
  await waitFor(async () => {
    const queue = await readQueue()
    return !queue.paused && !queue.items.some(item => item.id === control) && queue.settings?.model === model
  }, '继续后终端模型控制没有应用到原生线程')
  if (terminalBytes()) throw new Error('模型控制意外写入了当前标签')
  const request = { request_id: nonce, text: paste, submit: false }
  await call(terminal + '/terminal-input', request)
  await call(terminal + '/terminal-input', request)
  const expected = bracketedPaste(paste)
  for (let attempts = 0; !terminalBytes().includes(expected) && attempts < 20; attempts++) await delay(50, undefined, { signal })
  await delay(200, undefined, { signal })
  if (terminalBytes() !== expected) throw new Error('当前标签未精确收到一次隔离粘贴')
  if (await call(terminal + '/terminal-delivery') !== null) throw new Error('终端投递仍待核对')
  const queued = { request_id: nonce + '-submit', text: 'lingnet-queued-' + nonce }
  await call(terminal + '/terminal-queue-pause', { paused: true })
  await call(terminal + '/terminal-queue', queued)
  await call(terminal + '/terminal-queue', queued)
  // Leave the message paused across at least one 2 s terminal poll.
  await delay(2_250, undefined, { signal })
  const beforeSubmit = await readQueue()
  if (!beforeSubmit.paused || beforeSubmit.items.length !== 1 || beforeSubmit.items[0]?.id !== queued.request_id ||
      beforeSubmit.items[0].state !== 'pending' || terminalBytes() !== expected) {
    throw new Error('暂停期间的终端消息未保留为唯一待发项')
  }
  await call(terminal + '/terminal-queue-pause', { paused: false })
  const submitted = expected + bracketedPaste(queued.text) + '\r'
  await waitFor(async () => {
    const bytes = terminalBytes()
    if (!submitted.startsWith(bytes)) throw new Error('隔离标签收到重复或额外的队列输入')
    const row = (await readQueue()).items.find(item => item.id === queued.request_id)
    if (!row) throw new Error('终端消息在收到转录确认前出队')
    return row.state === 'confirming' && bytes === submitted
  }, '隔离标签没有收到一次完整的终端提交')
  transcript.acknowledge(queued.text)
  await waitFor(async () => !(await readQueue()).items.some(item => item.id === queued.request_id),
    '转录确认后终端消息未出队')
  if (terminalBytes() !== submitted) throw new Error('转录确认后发现重复终端提交')
  const confirmed: Conversation = await call(terminal)
  if (confirmed.messages.filter(message => message.role === 'user' && message.text === queued.text).length !== 1) {
    throw new Error('已确认的终端消息未在历史中出现一次')
  }

  const readRecovery = async (): Promise<TerminalRecoveryView | null> => call(terminal + '/terminal-recovery')
  const cleared = submitted + '/clear\r'
  transcript.fail()
  await waitFor(async () => {
    const bytes = terminalBytes()
    if (!cleared.startsWith(bytes)) throw new Error('隔离标签收到意外或重复的清屏指令')
    const recovery = await readRecovery()
    return bytes === cleared && recovery?.phase === 'renew' && recovery.state === 'waiting'
  }, '恢复没有在原标签提交一次清屏指令')
  transcript.rollover()
  let handoff = ''
  await waitFor(async () => {
    const bytes = terminalBytes()
    if (!bytes.startsWith(cleared)) throw new Error('隔离标签丢失换线程前的输入')
    const prompt = /^\x1b\[200~([^\x1b\r]+)\x1b\[201~\r$/.exec(bytes.slice(cleared.length))?.[1]
    if (!prompt) return false
    if (!prompt.includes('【原始用户请求】\n' + queued.text)) throw new Error('换线程提示缺少原始请求')
    const recovery = await readRecovery()
    if (recovery?.phase !== 'handoff' || recovery.state !== 'waiting') return false
    handoff = prompt
    return true
  }, '接替线程没有在原标签收到一次完整的续流输入')
  const answer = 'lingnet-recovered-' + nonce
  transcript.complete(handoff, answer)
  await waitFor(async () => await readRecovery() === null, '转录确认后终端续流没有完成')
  if (terminalBytes() !== cleared + bracketedPaste(handoff) + '\r') throw new Error('转录确认后发现重复续流输入')
  const recovered: Conversation = await call(terminal)
  if (!recovered.messages.some(message => message.role === 'user' && message.text === queued.text) ||
      !recovered.messages.some(message => message.role === 'assistant' && message.text === answer)) {
    throw new Error('换线程前后的历史未在同一标签读回')
  }
  const attachment = new FormData()
  const prefix = `lingnet-before-image-${nonce} `
  const suffix = ` lingnet-after-image-${nonce}`
  attachment.set('payload', JSON.stringify({ request_id: nonce + '-image', text: prefix + '[Image #1]' + suffix, submit: false }))
  attachment.set('files', new Blob([new Uint8Array(pixel)], { type: 'image/png' }), 'probe.png')
  const beforeImage = terminalBytes()
  await call(terminal + '/terminal-input', attachment)
  await call(terminal + '/terminal-input', attachment)
  const image = join(realpathSync(workspace), 'terminal-images', createHash('sha256').update(pixel).digest('hex') + '.png')
  const imagePaste = beforeImage + bracketedPaste(prefix) + bracketedPaste(image.replace(/[ \\]/g, '\\$&')) + bracketedPaste(suffix)
  await waitFor(() => {
    const actual = terminalBytes()
    if (!imagePaste.startsWith(actual)) throw new Error('隔离标签收到错误顺序或重复的图片路径')
    return actual === imagePaste
  }, '隔离标签没有收到原图片路径')
  if (!readFileSync(image).equals(pixel)) throw new Error('终端图片字节与上传内容不一致')
  return { verified: true, mode: 'iterm2-os-adapter', transcript: true, screen: true, modelQueue: true,
    pasteOnce: true, queueSubmitOnce: true, recoveryHandoff: true, imagePathOnce: true }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return }
  const tab = ownedTab(args, process.platform, process.stdin.isTTY && process.stdout.isTTY, process.env)
  const foreground = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(process.pid)],
    { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  if (!foreground.includes('+')) throw new Error('隔离探针必须运行在当前标签的前台')
  const current = (await iterm2().tabs([process.pid])).get(process.pid)
  if (current?.id !== tab) throw new Error('iTerm2 没有把当前进程映射到声明的标签')
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'lingnet-iterm2-probe-'))
  const workspace = join(scratch.path, 'workspace')
  const nonce = randomUUID().slice(0, 8) + randomUUID().slice(0, 8)
  const transcript = fixture(scratch.path, 'probe-' + nonce, 'lingnet-history-' + nonce)
  const token = randomUUID() + randomUUID()
  const identity = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/identity' || request.headers.authorization !== 'Bearer ' + token) {
      return response.writeHead(401).end()
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ id: 'iterm2-smoke', name: '隔离探针', superuser: true }))
  })
  const cancellation = new AbortController()
  const cancel = () => cancellation.abort(new Error('已取消隔离探针'))
  let bytes = ''
  const decoder = new StringDecoder('utf8')
  const onData = (chunk: Buffer) => {
    if (chunk.includes(3)) cancel()
    if (bytes.length < 16_384) bytes += decoder.write(chunk)
  }
  const originalRawMode = process.stdin.isRaw
  let raw = false
  let child: ChildProcess | undefined
  let closed: Promise<unknown> | undefined
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    identity.listen(0, '127.0.0.1')
    await once(identity, 'listening')
    const address = identity.address()
    if (!address || typeof address === 'string') throw new Error('隔离身份端点未启动')
    child = spawn(process.execPath, [fileURLToPath(new URL('../server/main.ts', import.meta.url))], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: scratch.path, LINGNET_PORT: '0',
        LINGNET_DATA_DIR: workspace, LINGNET_WORKDIR: scratch.path, LINGNET_NATIVE: '1',
        LINGNET_HOST_VERIFY_URL: 'http://127.0.0.1:' + address.port + '/identity',
        LINGNET_TERMINAL_CLAUDE_HOME: transcript.home, LINGNET_TERMINAL_INPUT: '1',
        LINGNET_TERMINAL_AUTO_RECOVERY: '1', LINGNET_RETRY_DELAY_MS: '100' },
    })
    closed = new Promise(resolve => child!.once('close', resolve))
    child.once('error', () => {})
    const origin = await listening(child)
    cancellation.signal.throwIfAborted()
    process.stdin.setRawMode(true)
    raw = true
    process.stdin.on('data', onData)
    process.stdin.resume()
    console.log('lingnet-screen-' + nonce)
    console.log(JSON.stringify(await probeIterm2(origin, token, tab, nonce, () => bytes, transcript, workspace, cancellation.signal)))
  } finally {
    if (child) {
      child.kill('SIGTERM')
      const watchdog = setTimeout(() => child?.kill('SIGKILL'), 25_000).unref()
      try { await closed } finally { clearTimeout(watchdog) }
    }
    if (raw) {
      process.stdin.off('data', onData)
      process.stdin.setRawMode(originalRawMode)
      process.stdin.pause()
    }
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    identity.closeAllConnections()
    await new Promise<void>(resolve => identity.close(() => resolve()))
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
