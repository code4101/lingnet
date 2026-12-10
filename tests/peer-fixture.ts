import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

export const fixtureToken = 'isolated-node-fixture-' + 'f'.repeat(32)
export const fixtureInboxHeaders = { Authorization: 'Bearer isolated-manager-fixture-' + 'f'.repeat(32) }

type TakeoverReply = { result_report?: { final_message?: string } }

export function notificationRecorder(path: string) {
  const command = [process.execPath, '-e', `const fs = require('node:fs'); fs.appendFileSync(process.argv[1], fs.readFileSync(0, 'utf8') + '\\n')`, path]
  const read = (): { title: string; body: string }[] => {
    try { return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return [] }
  }
  return { command, read, async wait(count: number) {
    for (let step = 0; step < 120; step++) {
      const rows = read()
      if (rows.length >= count) return rows
      await delay(25)
    }
    throw new Error('隔离通知未收到')
  } }
}

export async function withTakeoverCandidate(data: string, settings: NodeJS.ProcessEnv, nodeId: string, runtime: string,
  verify: (base: string, get: (id: string) => Promise<TakeoverReply>, held: Promise<unknown> | undefined) => Promise<void>,
  holdReceipt?: string) {
  const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() })"
  const hold = holdReceipt ? `import { Repository } from ${JSON.stringify(new URL('../server/repository.ts', import.meta.url).href)}
    const settle = Repository.prototype.settle
    Repository.prototype.settle = function (target, id, result) {
      if ('text' in result && this.peerTask(id)?.context.request_id === ${JSON.stringify(holdReceipt)}) {
        process.send?.({ held: id })
        return
      }
      return settle.call(this, target, id, result)
    }
  ` : ''
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(shutdown + '\n' + hold), 'server/main.ts'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
      ...process.env, ...settings, LINGNET_PORT: '0', LINGNET_NATIVE: '1', LINGNET_IN_MEMORY: '0', LINGNET_RECOVERY: '0',
      LINGNET_LEGACY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_HOST_VERIFY_URL: '', LINGNET_MOUNT_PATH: '', LINGNET_DATA_DIR: data,
      LINGNET_NODE_ID: nodeId, LINGNET_NODE_TOKEN: fixtureToken, LINGNET_PEER_TASKS: '1', LINGNET_PEER_TASK_RUNTIMES: runtime,
      LINGNET_PEER_TASK_ARCHIVE_DIR: '', LINGNET_PEER_TASK_ARCHIVE_V1: '0', LINGNET_CODEX_STEERING: '0', LINGNET_CODEX_APPROVALS: '0',
    },
  })
  const exited = once(child, 'close')
  const held = holdReceipt ? once(child, 'message').then(([message]) => message) : undefined
  try {
    const base = await listening(child)
    const get = async (id: string): Promise<TakeoverReply> => (await fetch(base + '/api/lingnet/turns/' + id + '?wait=15', {
      headers: { Authorization: 'Bearer ' + fixtureToken }, signal: AbortSignal.timeout(18_000),
    })).json()
    await verify(base, get, held)
  } finally {
    if (child.connected) child.send('shutdown')
    const watchdog = setTimeout(() => child.kill(), 5000).unref()
    try { await exited } finally { clearTimeout(watchdog) }
  }
}

export async function startPeerFixture(nodeId?: string, inbox = false, hostVerifier = '', files = false, share?: string,
  directory?: { data?: string; publicUrl?: string; graceful?: boolean; trash?: string; legacyTrash?: string;
    taskArchive?: string; taskArchiveV1?: boolean; deviceAuth?: { url: string; token: string }; documentRoots?: string[]; inboxDir?: string;
    desktopReveal?: string[]; notify?: string[]; splitTransport?: boolean; configuredRuntime?: string }) {
  const preload = directory?.graceful ? ['--import', 'data:text/javascript,' + encodeURIComponent(
    "process.once('message', () => { process.emit('SIGTERM'); process.send('closing', () => process.disconnect()) })",
  )] : []
  const server = spawn(process.execPath, [...preload, 'server/main.ts'], {
    windowsHide: true, stdio: directory?.graceful ? ['ignore', 'pipe', 'inherit', 'ipc'] : ['ignore', 'pipe', 'inherit'], env: { ...process.env,
      LINGNET_IN_MEMORY: directory?.data ? '0' : '1', LINGNET_DATA_DIR: directory?.data ?? '', LINGNET_PORT: '0', LINGNET_NATIVE: '0',
      LINGNET_RECOVERY: '0', LINGNET_LEGACY_URL: '', LINGNET_HOST_VERIFY_URL: hostVerifier,
      LINGNET_HOST_PEER_VERIFY_URL: directory?.deviceAuth?.url ?? '', LINGNET_HOST_PEER_VERIFY_TOKEN: directory?.deviceAuth?.token ?? '',
      LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '', LINGNET_NODE_ID: nodeId ?? '',
      LINGNET_NODE_TOKEN: nodeId ? fixtureToken : '', LINGNET_NODE_NAME: nodeId ? '隔离节点' : '',
      LINGNET_PEER_INBOX: inbox ? '1' : '0', LINGNET_PEER_FILES: files ? '1' : '0',
      LINGNET_PEER_INBOX_DIR: directory?.inboxDir ?? '',
      LINGNET_DESKTOP_REVEAL_COMMAND: directory?.desktopReveal ? JSON.stringify(directory.desktopReveal) : '',
      LINGNET_PEER_NOTIFY_COMMAND: directory?.notify ? JSON.stringify(directory.notify) : '', LINGNET_PEER_NOTIFY: '1',
      LINGNET_PEER_SHARE_PATHS: share ? JSON.stringify([share]) : '',
      LINGNET_PEER_SPLIT_TRANSPORT: directory?.splitTransport ? '1' : '0',
      LINGNET_DOCUMENT_ROOTS: directory?.documentRoots ? JSON.stringify(directory.documentRoots) : '',
      LINGNET_PEER_TRASH_PATHS: directory?.trash ? JSON.stringify([directory.trash]) : '',
      LINGNET_PEER_LEGACY_TRASH_DIR: directory?.legacyTrash ?? '',
      LINGNET_PEER_DIRECTORY: directory ? '1' : '0', LINGNET_PEER_PUBLIC_URL: directory?.publicUrl ?? '',
      LINGNET_PEER_DEFAULT_RUNTIME: directory?.configuredRuntime ?? '',
      LINGNET_PEER_TASK_ARCHIVE_DIR: directory?.taskArchive ?? '',
      LINGNET_PEER_TASK_ARCHIVE_V1: directory?.taskArchiveV1 ? '1' : '0',
      LINGNET_PEER_INBOX_ADMIN_TOKEN: inbox || files || directory ? fixtureInboxHeaders.Authorization.slice(7) : '' },
  })
  const exited = once(server, 'close')
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) server.kill()
    await exited
  }
  async function beginShutdown() {
    const began = once(server, 'message')
    server.send('shutdown')
    await began
    return { exited }
  }
  try { return { origin: await listening(server), stop, beginShutdown } }
  catch (error) { await stop(); throw error }
}

export async function listening(server: ChildProcess) {
  for await (const line of createInterface({ input: server.stdout! })) {
    const port = /127\.0\.0\.1:(\d+)$/.exec(line)?.[1]
    if (port) return `http://127.0.0.1:${port}`
  }
  throw new Error('隔离节点未启动')
}
