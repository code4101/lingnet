import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { createZstdDecompress } from 'node:zlib'
import type { ActivityKind, ActivitySpan } from '../src/domain.ts'

const gap = 3 * 60_000
const refreshInterval = 60_000
const maxLineBytes = 24 * 1024 * 1024
const spanLimit = { turn: 400, model: 1500 }

function add(spans: ActivitySpan[], start: number, end: number) {
  if (end < start) return
  let first = spans.length
  while (first && spans[first - 1]![1] >= start) first--
  let last = first
  while (last < spans.length && spans[last]![0] <= end) {
    start = Math.min(start, spans[last]![0])
    end = Math.max(end, spans[last]![1])
    last++
  }
  spans.splice(first, last - first, [start, end])
}

function trim(spans: ActivitySpan[], maximum: number) {
  const count = spans.length - maximum + 1
  if (count > 1) spans.splice(0, count, [spans[0]![0], spans[count - 1]![1]])
}

const codexCalls = new Set(['function_call', 'custom_tool_call', 'local_shell_call'])
const codexResults = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'])
const codexOutput = new Set(['reasoning', 'message', 'web_search_call', ...codexCalls])

class ActivityLog {
  private turns: ActivitySpan[] = []
  private model: ActivitySpan[] = []
  private beginning?: number
  private pending?: ActivitySpan
  private request?: number

  private close() {
    if (this.pending) add(this.turns, ...this.pending)
    this.pending = undefined
    this.beginning = undefined
  }

  private start(time: number) {
    this.close()
    this.beginning = time
    this.pending = [time, time]
  }

  private detail(row: any, time: number, userPrompt: boolean, toolResult: boolean, main: boolean) {
    if (row.type === 'event_msg') {
      if (row.payload?.type === 'task_started') this.request = time
      if (row.payload?.type === 'task_complete' || row.payload?.type === 'turn_aborted') this.request = undefined
      return
    }
    if (row.type === 'response_item') {
      const item = row.payload
      if (!item) return
      if (codexResults.has(item.type) || (item.type === 'message' && item.role === 'user')) this.request = time
      else if (this.request && codexOutput.has(item.type)) add(this.model, this.request, time)
      return
    }
    if (!main) return
    if (userPrompt || toolResult) this.request = time
    else if (row.type === 'assistant' && this.request) add(this.model, this.request, time)
    else if (row.type === 'system' && row.subtype === 'turn_duration') this.request = undefined
  }

  consume(line: Buffer) {
    let row: any
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (typeof row?.timestamp !== 'string') return
    const time = Date.parse(row.timestamp)
    if (!Number.isFinite(time) || time <= 0) return
    const main = !row.isSidechain && !row.isMeta
    const content = row.message?.content
    const toolResult = main && row.type === 'user' && Array.isArray(content) && content.some(block => block?.type === 'tool_result')
    const interrupted = main && row.type === 'user' && (typeof content === 'string' ? [content] :
      Array.isArray(content) ? content.map(block => block?.text) : []).some(text => typeof text === 'string' && text.startsWith('[Request interrupted by user'))
    const userPrompt = main && row.type === 'user' && !toolResult && !interrupted
    this.detail(row, time, userPrompt, toolResult, main)
    const event = row.type === 'event_msg' ? row.payload?.type : undefined
    const duration = row.type === 'system' && row.subtype === 'turn_duration' ? row.durationMs : undefined
    if (Number.isFinite(duration) && duration >= 0) {
      const start = Math.min(this.beginning ?? time, Math.max(1, time - duration))
      this.pending = undefined
      this.close()
      add(this.turns, start, time)
    } else if (event === 'task_started') {
      this.start(time)
    } else if (this.beginning && (event === 'task_complete' || event === 'turn_aborted')) {
      const start = this.beginning
      this.pending = undefined
      this.close()
      add(this.turns, start, time)
    } else if (userPrompt) {
      if (this.beginning && this.pending && time - this.pending[1] <= gap) this.pending[1] = Math.max(this.pending[1], time)
      else this.start(time)
    } else if (interrupted || (main && row.type === 'assistant' && row.isApiErrorMessage)) {
      if (this.pending) this.pending[1] = Math.max(this.pending[1], time)
      this.close()
      this.request = undefined
    } else if (this.pending && (this.beginning || time - this.pending[1] <= gap)) {
      this.pending[1] = Math.max(this.pending[1], time)
    } else {
      this.close()
      this.pending = [time, time]
    }
  }

  bound() { trim(this.turns, spanLimit.turn); trim(this.model, spanLimit.model) }

  fork() {
    const copy = new ActivityLog()
    copy.turns = this.turns.map(([a, b]) => [a, b])
    copy.model = this.model.map(([a, b]) => [a, b])
    copy.pending = this.pending && [...this.pending]
    copy.beginning = this.beginning
    copy.request = this.request
    return copy
  }

  spans(kind: ActivityKind) {
    const spans = kind === 'turn' ? this.turns : this.model
    const view: ActivitySpan[] = spans.map(([a, b]) => [a, b])
    if (kind === 'turn' && this.pending) add(view, ...this.pending)
    return view
  }
}

type FileActivity = { checked: number; size: number; modified: number; inode: number; offset: number; log: ActivityLog }

/** Read complete native records once and append newly written records on later checks. */
export class SidebarActivityFiles {
  private files = new Map<string, FileActivity>()
  private running = new Map<string, Promise<FileActivity | undefined>>()

  private async scan(path: string, cached?: FileActivity): Promise<FileActivity | undefined> {
    const info = await lstat(path).catch(() => undefined)
    if (!info?.isFile()) return
    const checked = Date.now()
    if (cached && info.ino === cached.inode && info.size === cached.size && info.mtimeMs === cached.modified) {
      return { ...cached, checked }
    }
    const compressed = path.endsWith('.zst')
    const resume = !compressed && cached && info.ino === cached.inode && (info.size > cached.size ||
      info.size === cached.size && cached.offset < cached.size)
    const log = resume ? cached.log.fork() : new ActivityLog()
    let offset = resume ? cached.offset : 0
    if (offset < info.size) {
      const file = createReadStream(path, { start: offset, end: info.size - 1 })
      const stream = compressed ? file.pipe(createZstdDecompress()) : file
      if (compressed) file.on('error', error => stream.destroy(error))
      let chunks: Buffer[] = []
      let length = 0
      for await (const bytes of stream) {
        const chunk = Buffer.from(bytes)
        let position = 0
        for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, position)) {
          const part = chunk.subarray(position, end)
          if (length + part.length <= maxLineBytes) log.consume(chunks.length ? Buffer.concat([...chunks, part]) : part)
          offset += length + part.length + 1
          chunks = []
          length = 0
          position = end + 1
        }
        const tail = chunk.subarray(position)
        if (tail.length && length + tail.length <= maxLineBytes) chunks.push(tail)
        length += tail.length
      }
      log.bound()
    }
    return { checked, size: info.size, modified: info.mtimeMs, inode: info.ino, offset, log }
  }

  async spans(path: string, kind: ActivityKind): Promise<ActivitySpan[]> {
    const cached = this.files.get(path)
    if (cached && Date.now() - cached.checked < refreshInterval) return cached.log.spans(kind)
    let pending = this.running.get(path)
    if (!pending) {
      pending = this.scan(path, cached).catch(() => undefined).then(result => {
        this.files.delete(path)
        if (result) this.files.set(path, result)
        if (this.files.size > 256) this.files.delete(this.files.keys().next().value!)
        return result
      }).finally(() => this.running.delete(path))
      this.running.set(path, pending)
    }
    return (await pending)?.log.spans(kind) ?? cached?.log.spans(kind) ?? []
  }
}

export function combineActivity(series: readonly ActivitySpan[][], kind: ActivityKind) {
  const result: ActivitySpan[] = []
  for (const span of series.flat().sort((a, b) => a[0] - b[0])) add(result, ...span)
  trim(result, spanLimit[kind])
  return result
}
