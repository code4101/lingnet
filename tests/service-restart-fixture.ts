import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { fixtureInboxHeaders, fixtureToken, listening } from './peer-fixture.ts'

export async function startRestartFixture(data: string, options: { settings?: NodeJS.ProcessEnv; preload?: string } = {}) {
  let child: ChildProcess | undefined
  let closed: Promise<unknown[]> | undefined
  let stopped = false
  let replacement: Promise<string> | undefined
  const shutdown = "process.once('message', () => { process.emit('SIGTERM'); process.disconnect() }); process.channel?.unref()"
  const preload = 'data:text/javascript,' + encodeURIComponent(shutdown + '\n' + (options.preload ?? ''))
  async function launch(port: string): Promise<string> {
    const next = spawn(process.execPath, ['--import', preload, 'server/main.ts'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: {
        ...process.env, LINGNET_NATIVE: '0', LINGNET_IN_MEMORY: '0', LINGNET_LEGACY_URL: '', LINGNET_RECOVERY: '0',
        LINGNET_LEGACY_WRITE_REHEARSAL: '0', LINGNET_HOST_VERIFY_URL: '', LINGNET_HOST_ORIGIN: '', LINGNET_MOUNT_PATH: '',
        LINGNET_MANAGED_RESTART: '1', LINGNET_NODE_ID: 'restart-fixture', LINGNET_NODE_TOKEN: fixtureToken,
        LINGNET_PEER_DIRECTORY: '1', LINGNET_PEER_INBOX_ADMIN_TOKEN: fixtureInboxHeaders.Authorization.slice(7),
        ...options.settings, LINGNET_DATA_DIR: data, LINGNET_PORT: port,
      },
    })
    child = next
    const exited = once(next, 'close')
    closed = exited
    const origin = await listening(next)
    void exited.then(([code]) => {
      if (!stopped && code === 86) {
        replacement = launch(new URL(origin).port)
        void replacement.catch(() => {})
      }
    })
    return origin
  }
  const origin = await launch('0')
  return { origin, async stop() {
    stopped = true
    if (child?.connected) child.send('stop')
    const watchdog = setTimeout(() => child?.kill(), 3000).unref()
    try { await closed; await replacement?.catch(() => {}) }
    finally { clearTimeout(watchdog) }
  } }
}
