import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionRef } from '../src/domain.ts'

const uuidFile = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i
const metadataWindow = 64 * 1024

type CatalogRecord = Record<string, unknown>
type Candidate = { id: string; project: string; path: string }
const object = (value: unknown): CatalogRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as CatalogRecord : {}
const str = (value: unknown) => typeof value === 'string' ? value.trim() : ''

async function records(file: FileHandle, position: number, size: number) {
  const previousByte = Number(position > 0)
  const buffer = Buffer.alloc(size + previousByte)
  const { bytesRead } = await file.read(buffer, 0, buffer.length, position - previousByte)
  const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
  if (previousByte) lines.shift()
  lines.pop() // The final line may still be in progress.
  return lines.flatMap(line => {
    try { return [object(JSON.parse(line))] } catch { return [] }
  })
}

function firstPrompt(rows: CatalogRecord[]) {
  for (const row of rows) {
    if (row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary) continue
    const content = object(row.message).content
    const text = Array.isArray(content) ? content.filter(part => object(part).type === 'text')
      .map(part => str(object(part).text)).filter(Boolean).join('\n') : str(content)
    if (text && !/^(?:<system-reminder>|<local-command-|<session-start-hook>|<tick>|<goal>|<ide_|\[Request interrupted by user)/.test(text)) {
      return text
    }
  }
  return ''
}

function shortTitle(text: string) {
  const role = /^\s*你是\s*(.{2,40}?)\s*(?:agent|助手)(?=[\s。．.，,；;：:]|$)/i.exec(text)?.[1]
  const lines = (role ?? text).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const first = (lines[0] ?? '').replace(/\s+/g, ' ')
  const characters = [...first]
  return lines.length > 1 || characters.length > 36 ? characters.slice(0, 35).join('').trimEnd() + '…' : first
}

async function metadata({ id, path }: Candidate, current: (updatedAt: number) => boolean) {
  if (await realpath(path).catch(() => undefined) !== path) return
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined)
  if (!file) return
  try {
    const before = await file.stat()
    const updatedAt = Math.trunc(before.mtimeMs)
    if (!before.isFile() || !before.size || !current(updatedAt)) return
    const head = await records(file, 0, Math.min(before.size, metadataWindow))
    const tail = before.size > metadataWindow ? await records(file, before.size - metadataWindow, metadataWindow) : head
    if (head[0]?.isSidechain) return
    const rows = [...head, ...tail]
    const owners = rows.filter(row => !row.isMeta && !row.isSidechain &&
      (row.type === 'user' || row.type === 'assistant') && object(row.message).role === row.type)
    if (!owners.some(row => row.sessionId === id) || owners.some(row => row.sessionId && row.sessionId !== id)) return
    const same = rows.filter(row => !row.sessionId || row.sessionId === id)
    const last = (key: string) => str(same.findLast(row => str(row[key]))?.[key])
    const title = last('customTitle') || last('aiTitle')
    const name = title || shortTitle(last('lastPrompt') || last('summary') || firstPrompt(head))
    if (!name) return
    const after = await lstat(path).catch(() => undefined)
    if (!after?.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs || !current(updatedAt)) return
    const cwd = str(head.find(row => row.sessionId === id && str(row.cwd))?.cwd)
    return { name: name.slice(0, 240), cwd: cwd || undefined, updatedAt }
  } finally { await file.close() }
}

/** Scan only Claude's top-level project recordings. Ambiguous IDs have no archive source. */
export async function* offlineClaudeArchives(root: string, current: (target: SessionRef, updatedAt?: number) => boolean,
  signal: AbortSignal) {
  const candidates = new Map<string, Candidate | null>()
  for (const project of await readdir(root, { withFileTypes: true })) {
    signal.throwIfAborted()
    if (!project.isDirectory()) continue
    const folder = join(root, project.name)
    if (await realpath(folder).catch(() => undefined) !== folder) continue
    for (const file of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const id = uuidFile.exec(file.name)?.[1]
      if (!id) continue
      const key = id.toLowerCase()
      candidates.set(key, candidates.has(key) || !file.isFile() ? null : { id, project: project.name, path: join(folder, file.name) })
    }
  }
  for (const candidate of candidates.values()) {
    signal.throwIfAborted()
    if (!candidate) continue
    const target = { ai: 'claude-code', id: candidate.id } as const
    if (!current(target)) continue
    const result = await metadata(candidate, updatedAt => !signal.aborted && current(target, updatedAt))
    if (result) yield { ...target, ...result, project: candidate.project }
  }
}
