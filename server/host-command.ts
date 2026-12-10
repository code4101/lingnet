import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

/** Invoke a host-provided adapter without shell parsing or request-supplied arguments. */
export function hostCommand(command: string | undefined, label: string) {
  if (!command) return undefined
  const parts: unknown = JSON.parse(command)
  if (!Array.isArray(parts) || !parts.length || !parts.every(part => typeof part === 'string' && !part.includes('\0')) || !isAbsolute(parts[0])) {
    throw new Error(label + '配置无效')
  }
  return (input: string) => new Promise<number | null>(resolve => {
    const child = spawn(parts[0], parts.slice(1), { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], signal: AbortSignal.timeout(10_000) })
    child.once('error', () => resolve(null))
    child.once('close', resolve)
    child.stdin.on('error', () => {})
    child.stdin.end(input, 'utf8')
  })
}
