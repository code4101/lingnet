import { randomUUID } from 'node:crypto'
import type { Writable } from 'node:stream'
import { nativeAttachmentBatches, type AttachmentBytes } from '../src/attachments.ts'
import type { RunInput, SteerResult, SteerTurn } from './harness.ts'

type Event = Record<string, unknown>

export function claudeInput(text: string, files?: readonly AttachmentBytes[], sessionId?: string, uuid: string = randomUUID(),
  previous?: readonly (readonly AttachmentBytes[])[]) {
  const attachments = nativeAttachmentBatches('claude-code', files ?? [], previous)
  const content = attachments.map(file => file.kind === 'text'
    ? { type: 'text', text: `文本附件 ${JSON.stringify(file.name)} 的内容（JSON 字符串）：\n${JSON.stringify(file.text)}` }
    : { type: file.kind, source: { type: 'base64', media_type: file.mime, data: Buffer.from(file.bytes).toString('base64') } })
  return JSON.stringify({ type: 'user', uuid, session_id: sessionId ?? '', parent_tool_use_id: null,
    message: { role: 'user', content: [...content, { type: 'text', text: text || '请查看我附上的文件。' }] } }) + '\n'
}

/** A replay acknowledges input on the same native thread. Each streamed prompt can have its own result. */
export class ClaudeSteering {
  private session?: string
  private closed = false
  private remaining = 1
  private acknowledged = new Set<string>()
  private pending?: { uuid: string; resolve: (result: SteerResult) => void }
  private results: Event[] = []
  private receiptLost = false
  private stdin: Writable
  private input: RunInput

  constructor(stdin: Writable, input: RunInput) { this.stdin = stdin; this.input = input }

  private send: SteerTurn = async (text, files) => {
    if (!this.session || this.closed || this.pending || !this.stdin.writable || this.input.signal.aborted) return 'rejected'
    const uuid = randomUUID()
    let line: string
    try { line = claudeInput(text, files, this.session, uuid) } catch { return 'rejected' }
    return new Promise<SteerResult>(resolve => {
      this.pending = { uuid, resolve }
      this.remaining++
      try { this.stdin.write(line, error => { if (error) this.close() }) }
      catch { this.close() }
    })
  }

  read(event: Event): boolean {
    if (!this.closed && event.type === 'system' && event.subtype === 'init' && !event.parent_tool_use_id && typeof event.session_id === 'string'
      && /^[a-z0-9][\w-]{1,99}$/i.test(event.session_id)) {
      const expected = this.session ?? this.input.nativeId
      if (expected && event.session_id !== expected) throw new Error('Claude CLI 返回的会话与引导目标不一致')
      if (!this.session) {
        this.session = event.session_id
        this.input.steerReady?.(this.send)
      }
    }
    const pending = this.pending
    if (pending && event.type === 'user' && event.isReplay === true && event.session_id === this.session && pending.uuid === event.uuid) {
      this.acknowledged.add(pending.uuid)
      pending.resolve('accepted')
      this.pending = undefined
    }
    if (event.type !== 'result') return true
    if (this.remaining === 0) return false
    if (typeof event.uuid === 'string' && this.results.some(result => result.uuid === event.uuid)) return false
    if (event.is_error || event.subtype !== 'success') {
      this.remaining = 0
      this.close()
      return true
    }
    // A prompt delivered during tool use can finish inside its parent's single result.
    // The CLI lists the primary prompt first and every merged prompt in user_message_uuids.
    const primary = event.user_message_uuid
    if (event.session_id === this.session && typeof primary === 'string' &&
      Array.isArray(event.user_message_uuids) && event.user_message_uuids.includes(primary)) {
      for (const uuid of event.user_message_uuids) {
        if (this.acknowledged.delete(uuid) && uuid !== primary) this.remaining--
      }
    }
    this.remaining--
    this.results.push({ ...event })
    if (this.remaining > 0) return false
    Object.assign(event, this.combinedResult())
    this.close()
    return true
  }

  completedBeforeDisconnect() {
    // Earlier results are complete when the only missing result is for an unacknowledged prompt.
    return this.remaining === 1 && (this.pending || this.receiptLost) && this.results.length ? this.combinedResult() : undefined
  }

  close() {
    if (this.closed) return
    this.receiptLost = !!this.pending
    this.closed = true
    this.input.steerReady?.()
    this.pending?.resolve('unknown')
    this.pending = undefined
  }

  private combinedResult() {
    const last = this.results.at(-1)!
    if (this.results.length === 1) return last
    const usage: Record<string, number> = {}
    for (const result of this.results) for (const [key, value] of Object.entries((result.usage ?? {}) as Event)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[key] = (usage[key] ?? 0) + value
    }
    const text = this.results.map(result => typeof result.result === 'string' ? result.result.trim() : '').filter(Boolean).join('\n\n')
    return { ...last, result: text, usage, incompleteUsage: this.results.some(result => result.incompleteUsage === true) }
  }
}
