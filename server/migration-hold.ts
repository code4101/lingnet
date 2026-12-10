import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'

export type BackupHold = { url: string; id: string; token?: string }

export function backupWorkspaceScope(file: string) {
  const path = realpathSync.native(file)
  const { dev, ino } = statSync(path, { bigint: true })
  return createHash('sha256').update(path + '\0' + dev + ':' + ino).digest('hex')
}

export function migrationInstance(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export async function heldBackupInstance(hold: BackupHold, workspace: string) {
  const url = new URL(hold.url)
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
      url.search || url.hash || !/^(?:\/[a-zA-Z0-9_-]+)*\/api\/runtime\/migration-hold$/.test(url.pathname) ||
      !migrationInstance(hold.id)) throw new Error('停写核验须使用回环状态地址和有效停写编号')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: hold.token ? { Authorization: 'Bearer ' + hold.token } : undefined })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('无法核对二代停写状态：HTTP ' + response.status)
  }
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) throw new Error('二代停写状态响应超出大小限制')
      parts.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  const status = JSON.parse(Buffer.concat(parts, size).toString('utf8'))
  if (status?.state !== 'held' || status.holdId !== hold.id || status.writes !== 0 ||
      status.workspace !== workspace || !migrationInstance(status.instance)) {
    throw new Error('二代尚未停写，或工作区、停写编号不匹配')
  }
  return status.instance
}

/** This marker is owned by the local host operator, outside the HTTP API. */
export class MigrationHold {
  readonly instance = randomUUID().replaceAll('-', '')
  readonly marker?: string
  writes = 0

  constructor(marker?: string) { this.marker = marker }

  // undefined is absent, null is present but invalid or not readable.
  requested(): string | null | undefined {
    if (!this.marker) return
    let handle: number
    try { handle = openSync(this.marker, 'r') }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null }
    try {
      const bytes = Buffer.alloc(65)
      const size = readSync(handle, bytes, 0, bytes.length, 0)
      const token = bytes.subarray(0, size).toString('utf8').trim()
      return size < bytes.length && /^[a-f0-9]{32}$/.test(token) ? token : null
    } catch { return null }
    finally { closeSync(handle) }
  }

  holding() { return this.requested() !== undefined }

  status(work: Record<string, number | boolean>) {
    const token = this.requested()
    const state = token === undefined ? 'open' : token === null ? 'invalid'
      : this.writes || Object.values(work).some(Boolean) ? 'draining' : 'held'
    return { instance: this.instance, holdId: token ?? null, state, writes: this.writes, work }
  }
}
