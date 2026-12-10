import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionOutput } from '../src/domain.ts'

const oneMinute = 60_000
const sampleInterval = 1_000
const maxRead = 4 * 1024 * 1024
const agentStale = 600_000
export const roundRate = (value: number) => Math.round(value * 10) / 10

class OutputWindow {
  private points: { at: number; total: number }[] = []

  sample(at: number, total: number) {
    const latest = this.points.at(-1)
    if (!latest || at < latest.at || total < latest.total) this.points = [{ at, total }]
    else if (at >= latest.at + sampleInterval) this.points.push({ at, total })
    while (this.points.length > 2 && this.points[1]!.at <= at - oneMinute) this.points.shift()
    const first = this.points[0]!
    const elapsed = at - first.at
    return elapsed < 5_000 || this.points.length < 2 ? 0 : roundRate(1_000 * (total - first.total) / elapsed)
  }
}

/** Use observed output between billing snapshots and calibrate the estimate as snapshots arrive. */
export class TurnOutputRate {
  private window = new OutputWindow()
  private actual = 0
  private characters = 0
  private charsPerToken = 4
  private progress = 0
  private readonly now: () => number

  constructor(now = Date.now) { this.now = now; this.rate() }

  append(text: string) {
    for (const _ of text) this.characters++
    this.rate()
  }

  reconcile(total: number) {
    if (!Number.isSafeInteger(total) || total < 0) return
    const added = total - this.actual
    if (added >= 20 && this.characters >= 80) this.charsPerToken = Math.min(8, Math.max(1, this.characters / added))
    if (added !== 0) this.characters = 0
    if (added < 0) { this.progress = 0; this.window = new OutputWindow() }
    this.actual = total
    this.rate()
  }

  rate() {
    this.progress = Math.max(this.progress, this.actual + this.characters / this.charsPerToken)
    return this.window.sample(this.now(), Math.floor(this.progress))
  }
}

type TranscriptOutput = { inode: number; offset: number; seen: Map<string, number>; total: number; window: OutputWindow; usedAt: number }

/** Claude's transcripts repeat cumulative usage on blocks belonging to the same API message. */
export class ClaudeTranscriptOutput {
  private files = new Map<string, TranscriptOutput>()
  private inFlight = new Map<string, Promise<number>>()
  private readonly now: () => number
  constructor(now = Date.now) { this.now = now }

  private async update(path: string): Promise<number> {
    const now = this.now()
    const info = await lstat(path).catch(() => undefined)
    if (!info?.isFile()) return 0
    let state = this.files.get(path)
    if (!state || state.inode !== info.ino || info.size < state.offset) {
      // Activity before this live observation must not inflate the first minute.
      this.files.set(path, state = { inode: info.ino, offset: info.size, seen: new Map(), total: 0, window: new OutputWindow(), usedAt: now })
      return state.window.sample(now, 0)
    }
    state.usedAt = now
    if (info.size > state.offset) {
      const file = await open(path, 'r').catch(() => undefined)
      if (file) try {
        const start = Math.max(state.offset, info.size - maxRead)
        const bytes = Buffer.alloc(info.size - start)
        const { bytesRead } = await file.read(bytes, 0, bytes.length, start)
        const data = bytes.subarray(0, bytesRead)
        const end = data.lastIndexOf(10)
        if (end >= 0) {
          let position = start > state.offset ? data.indexOf(10) + 1 : 0
          for (let line = data.indexOf(10, position); line >= 0; line = data.indexOf(10, position)) {
            this.count(state, data.subarray(position, line))
            position = line + 1
          }
          state.offset = start + end + 1
        }
      } finally { await file.close() }
    }
    return state.window.sample(now, state.total)
  }

  private count(state: TranscriptOutput, line: Buffer) {
    if (!line.includes('output_tokens')) return
    let row: any
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (row?.type !== 'assistant' || row.isSidechain) return
    const total = row.message?.usage?.output_tokens
    const id = row.message?.id ?? row.uuid
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(total) || total <= 0) return
    const added = total - (state.seen.get(id) ?? 0)
    if (added <= 0) return
    state.total += added
    state.seen.set(id, total)
    if (state.seen.size > 500) state.seen.delete(state.seen.keys().next().value!)
  }

  private rate(path: string) {
    let pending = this.inFlight.get(path)
    if (!pending) {
      pending = this.update(path).catch(() => 0).finally(() => this.inFlight.delete(path))
      this.inFlight.set(path, pending)
    }
    return pending
  }

  async session(path: string, mainRate?: number): Promise<SessionOutput> {
    const now = this.now()
    for (const [file, state] of this.files) if (now - state.usedAt > agentStale && !this.inFlight.has(file)) this.files.delete(file)
    const thread = path.slice(0, -'.jsonl'.length)
    const folder = join(thread, 'subagents')
    const subagents = (await lstat(thread).catch(() => undefined))?.isDirectory() && (await lstat(folder).catch(() => undefined))?.isDirectory()
      ? await readdir(folder, { withFileTypes: true }).catch(() => []) : []
    const rates: number[] = []
    for (const entry of subagents) {
      if (!entry.isFile() || !/^agent-[\w-]+\.jsonl$/.test(entry.name)) continue
      const file = join(folder, entry.name)
      const info = await lstat(file).catch(() => undefined)
      if (!info?.isFile() || now - info.mtimeMs > agentStale) continue
      const metaPath = file.slice(0, -'.jsonl'.length) + '.meta.json'
      const meta = (await lstat(metaPath).catch(() => undefined))?.isFile() ? await open(metaPath, 'r').catch(() => undefined) : undefined
      let finished = false
      if (meta) try {
        const data = Buffer.alloc(16_384)
        const { bytesRead } = await meta.read(data)
        if (bytesRead < data.length) finished = !!JSON.parse(data.subarray(0, bytesRead).toString('utf8'))?.finished
      } catch { /* Existing agents may have no complete status record yet. */ }
      finally { await meta.close() }
      if (!finished) rates.push(await this.rate(file))
    }
    const agents = 1 + rates.length
    return { agents, outputRate: roundRate(((mainRate ?? await this.rate(path)) + rates.reduce((sum, rate) => sum + rate, 0)) / agents) }
  }
}
