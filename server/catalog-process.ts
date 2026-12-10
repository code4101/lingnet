import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type Json = Record<string, unknown>
export const catalogObject = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

export function waitForCliClose(child: ChildProcessWithoutNullStreams, abort?: AbortSignal) {
  let pipeGrace: ReturnType<typeof setTimeout> | undefined
  let killGrace: ReturnType<typeof setTimeout> | undefined
  const escalate = () => {
    if (child.exitCode === null && child.signalCode === null) {
      // spawn sends SIGTERM on abort. Some CLI processes intercept or ignore it.
      killGrace = setTimeout(() => child.kill('SIGKILL'), 1000)
    }
  }
  if (abort?.aborted) escalate()
  else abort?.addEventListener('abort', escalate, { once: true })
  child.once('exit', () => {
    clearTimeout(killGrace)
    // An inherited standard-stream handle can stay open after the owned CLI exits.
    pipeGrace = setTimeout(() => {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }, 1000)
  })
  return new Promise<number | null>(resolve => child.once('close', code => {
    clearTimeout(pipeGrace)
    clearTimeout(killGrace)
    abort?.removeEventListener('abort', escalate)
    resolve(code)
  }))
}

export async function withCatalogProcess<Result>(executable: string, cwd: string, env: NodeJS.ProcessEnv,
  args: string[], signal: AbortSignal, exchange: (send: (message: Json) => void, read: () => Promise<Json>) => Promise<Result>) {
  return withJsonLineProcess(executable, cwd, env, args, signal, exchange, 4 * 1024 * 1024)
}

export async function withJsonLineProcess<Result>(executable: string, cwd: string, env: NodeJS.ProcessEnv,
  args: string[], signal: AbortSignal,
  exchange: (send: (message: Json) => void, read: () => Promise<Json>, pid: number | undefined) => Promise<Result>,
  maximum?: number) {
  signal.throwIfAborted()
  const script = /\.[cm]?js$/i.test(executable)
  const child = spawn(script ? process.execPath : executable, script ? [executable, ...args] : args, {
    cwd, env, shell: false, windowsHide: true, stdio: 'pipe',
  })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const lines = output[Symbol.asyncIterator]()
  const exited = waitForCliClose(child)
  const end = () => output.close()
  child.stdout.once('close', end)
  const abort = () => { end(); child.kill() }
  child.on('error', end)
  child.stdin.on('error', end)
  child.stdout.on('error', end)
  child.stderr.resume()
  signal.addEventListener('abort', abort, { once: true })
  let bytes = 0
  if (maximum) child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > maximum) abort()
  })
  const send = (message: Json) => { child.stdin.write(JSON.stringify(message) + '\n') }
  async function read() {
    for (;;) {
      const line = await lines.next()
      signal.throwIfAborted()
      if (line.done || (maximum && bytes > maximum)) {
        throw new Error(maximum ? '运行器模型目录输出未完成' : 'harness stream disconnected')
      }
      if (line.value.length > 16 * 1024 * 1024) throw new Error('harness JSON 行过大')
      try { return catalogObject(JSON.parse(line.value)) } catch { continue }
    }
  }

  try { return await exchange(send, read, child.pid) }
  finally {
    signal.removeEventListener('abort', abort)
    end()
    child.stdin.end()
    const terminate = setTimeout(() => child.kill('SIGKILL'), 1000)
    try { await exited } finally { clearTimeout(terminate) }
  }
}
